import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createCoreHarness } from "./helpers/core-integration";
import { NotificationStore } from "../src/notification-store";
import { NotificationHandoffStore } from "../src/notification-handoff-store";
import { NotificationHandoffPublisher } from "../src/notification-handoff-publisher";
import { NotificationConsumer, processNotification, type ConsumerDependencies } from "../src/notification-worker";
import { MockNotificationProvider } from "../src/notification-provider";
import { assertNotificationTopology, READY_QUEUE, DEAD_QUEUE } from "../src/notification-topology";

const url="amqp://notification_test:notification_test_local@127.0.0.1:55673/notification_retry_fix_test";
const retryVhost = process.env.C456_RETRY_TEST_VHOST;
if (retryVhost !== undefined) {
  if (!/^c456-retry-[a-f0-9]{32}$/.test(retryVhost)) {
    throw new Error("Invalid C456_RETRY_TEST_VHOST");
  }
}
const selectedUrl = new URL(url);
if (retryVhost !== undefined) selectedUrl.pathname = "/" + retryVhost;
const delays=[100,150,200];
async function until(fn:()=>boolean|Promise<boolean>) {
  const deadline=Date.now()+10000;
  while(!await fn()){assert.ok(Date.now()<deadline,"retry recovery test deadline");await delay(10);}
}
test("retry pre-call recovery and terminal recipient rejection: real PostgreSQL/RabbitMQ",{timeout:90000},async t=>{
  const h=await createCoreHarness(t);
  for(const name of ["003_notification_delivery.sql","004_notification_handoff.sql"])
    await h.db.query(await readFile(resolve(__dirname,"../../../database/migrations",name),"utf8"));
  const {Broker}=require("../src/outbox-publisher") as typeof import("../src/outbox-publisher");
  const broker=new Broker(undefined,()=>selectedUrl.href);t.after(()=>broker.close());
  const channel=await broker.connect();await assertNotificationTopology(channel,delays);
  const customer=await h.actor("CUSTOMER"), other=await h.actor("CUSTOMER"), shipment=await h.createShipment(customer);
  const store=new NotificationStore(h.db,Buffer.alloc(32,21)), hs=new NotificationHandoffStore(h.db,Buffer.alloc(32,22));
  const publisher=new NotificationHandoffPublisher(hs,async()=>channel,1000,50);
  const deps=(provider:MockNotificationProvider)=>({store,db:h.db,provider,handoff:publisher,retryDelays:delays,findDelivery:(id:string)=>store.findDelivery(id)});
  const worker=(provider:MockNotificationProvider, db: ConsumerDependencies["db"] = h.db)=>
    new NotificationConsumer({...deps(provider),db},{enabled:true,environment:"test",prefetch:1,reconnectMs:100,queue:READY_QUEUE},()=>new Broker(undefined,()=>selectedUrl.href));
  async function setup(){
    for(const q of [READY_QUEUE,DEAD_QUEUE,...[1,2,3].map(i=>`logistics.notifications.retry.${i}`)])await channel.purgeQueue(q);
    const input={eventId:randomUUID(),eventType:"DRIVER_ASSIGNED",schemaVersion:1,shipmentId:shipment.id,shipmentVersion:1,
      occurredAt:"2026-10-22T10:00:00Z",data:{driverId:randomUUID(),previousStatus:"CREATED",newStatus:"ASSIGNED"}};
    const d=await store.createOrFind(input), c=await store.claim(d.id);assert.ok(c);
    await store.markCallStarted(d.id,c.token);await store.saveOutcome(d.id,c.token,"TRANSIENT_FAILURE",100);
    const intent=(await hs.forDelivery(d.id))!;assert.equal(await publisher.runOnce(intent.id),true);
    const signal=(await hs.find(intent.id))!;
    await until(async()=>(await channel.checkQueue(READY_QUEUE)).messageCount===1);
    return {d,signal};
  }
  async function expire(id:string){await h.db.query("UPDATE notification_deliveries SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[id]);}

  await t.test("pre-CALL_STARTED crash: expired CLAIMED becomes ABANDONED and the same retry redelivery succeeds",async()=>{
    const {d,signal}=await setup();const crashed=new Broker(undefined,()=>selectedUrl.href), crashedChannel=await crashed.connect();
    const msg=await crashedChannel.get(READY_QUEUE,{noAck:false});assert.ok(msg);
    const retry={handoffId:signal.id,generation:signal.generation};
    const claimed=await store.claim(d.id,retry);assert.ok(claimed);
    assert.equal((await store.findDelivery(d.id))!.attempt_count,1);
    await expire(d.id);await crashed.close();await store.recoverExpired();
    assert.equal((await store.findDelivery(d.id))!.status,"PENDING");
    await assert.rejects(store.markCallStarted(d.id,claimed.token),{message:"STALE_CLAIM"});
    assert.equal(await store.claim(d.id,{...retry,generation:retry.generation+1}),null);
    assert.equal(await store.claim(d.id,{...retry,handoffId:randomUUID()}),null);
    const redelivered=await channel.get(READY_QUEUE,{noAck:false});assert.ok(redelivered);assert.equal(redelivered.fields.redelivered,true);
    channel.nack(redelivered,false,true); // one test-only redelivery, not a Consumer requeue loop
    const provider=new MockNotificationProvider(), w=worker(provider);
    try{await w.start();await until(async()=>(await store.findDelivery(d.id))!.status==="SENT");await w.stop();}
    finally{await w.stop();}
    assert.equal(provider.calls.length,1);assert.equal((await store.findDelivery(d.id))!.attempt_count,2);
    assert.deepEqual((await h.db.query("SELECT phase FROM notification_attempts WHERE delivery_id=$1 ORDER BY attempt_no",[d.id])).rows,
      [{phase:"FINISHED"},{phase:"ABANDONED"},{phase:"FINISHED"}]);
    assert.equal((await channel.checkQueue(READY_QUEUE)).messageCount,0);
  });

  await t.test("post-CALL_STARTED crash still becomes UNKNOWN and cannot invoke Provider again",async()=>{
    const {d,signal}=await setup(), c=await store.claim(d.id,{handoffId:signal.id,generation:signal.generation});assert.ok(c);
    await store.markCallStarted(d.id,c.token);await expire(d.id);
    const provider=new MockNotificationProvider(), w=worker(provider);
    try{await w.start();await until(async()=>(await hs.forDelivery(d.id))?.destination==="REVIEW" && (await hs.forDelivery(d.id))?.status==="CONFIRMED");await w.stop();}
    finally{await w.stop();}
    assert.equal((await store.findDelivery(d.id))!.status,"UNKNOWN");assert.equal(provider.calls.length,0);
    assert.equal((await store.findDelivery(d.id))!.attempt_count,2);assert.equal((await channel.checkQueue(READY_QUEUE)).messageCount,0);
  });

  for(const kind of ["inactive","wrong-role","invalid-email","changed-customer"] as const){
    await t.test(`retry recipient ${kind}: terminal delivery + confirmed linked handoff + DLQ + ACK, no Provider budget`,async()=>{
      const {d}=await setup();
      if(kind==="inactive")await h.db.query("UPDATE users SET is_active=FALSE WHERE id=$1",[customer.id]);
      if(kind==="wrong-role")await h.db.query("UPDATE users SET role='DRIVER' WHERE id=$1",[customer.id]);
      if(kind==="invalid-email")await h.db.query("UPDATE users SET email='synthetic-private-contact' WHERE id=$1",[customer.id]);
      if(kind==="changed-customer")await h.db.query("UPDATE shipments SET customer_id=$2 WHERE id=$1",[shipment.id,other.id]);
      const provider=new MockNotificationProvider(), w=worker(provider);
      try{
        await w.start();await until(async()=>{const latest=await hs.forDelivery(d.id);return latest?.destination===(kind==="changed-customer"?"REVIEW":"DEAD") && latest.status==="CONFIRMED";});
        await w.stop();const final=await store.findDelivery(d.id), latest=(await hs.forDelivery(d.id))!;
        assert.equal(final!.status,kind==="changed-customer"?"UNKNOWN":"DEAD");assert.equal(final!.attempt_count,1);
        assert.equal(provider.calls.length,0);assert.equal(latest.delivery_id,d.id);assert.ok(latest.attempt_id);
        assert.equal(latest.rejection_code,kind==="changed-customer"?"RECIPIENT_CHANGED":"RECIPIENT_ERROR");
        assert.equal((await channel.checkQueue(READY_QUEUE)).messageCount,0);
        const dlq=await channel.get(DEAD_QUEUE,{noAck:true});assert.ok(dlq);
        assert.equal(JSON.parse(dlq.content.toString()).handoffId,latest.id);
        assert.ok(!dlq.content.toString().includes("synthetic-private-contact"));
        assert.ok(!JSON.stringify((await h.db.query("SELECT * FROM notification_handoffs WHERE delivery_id=$1",[d.id])).rows).includes("synthetic-private-contact"));
      }finally{
        await w.stop();await h.db.query("UPDATE users SET is_active=TRUE,role='CUSTOMER',email=$2 WHERE id=$1",[customer.id,`${customer.id}@core.test.invalid`]);
        await h.db.query("UPDATE shipments SET customer_id=$2 WHERE id=$1",[shipment.id,customer.id]);
      }
    });
  }

  await t.test("lookup outage defers retry, retains message, and recovers without DEAD",async()=>{
    const {d}=await setup();let lookups=0;
    const provider=new MockNotificationProvider(), failing=worker(provider,{query:async()=>{lookups++;throw new Error("synthetic-private-db-error");}});
    try{await failing.start();await until(()=>lookups>0);await failing.stop();}finally{await failing.stop();}
    assert.equal((await store.findDelivery(d.id))!.status,"RETRY_WAIT");assert.equal((await store.findDelivery(d.id))!.attempt_count,1);
    assert.equal(provider.calls.length,0);assert.equal((await channel.checkQueue(READY_QUEUE)).messageCount,1);
    assert.equal((await channel.checkQueue(DEAD_QUEUE)).messageCount,0);
    const healthy=worker(provider);try{await healthy.start();await until(async()=>(await store.findDelivery(d.id))!.status==="SENT");await healthy.stop();}finally{await healthy.stop();}
    assert.equal(provider.calls.length,1);
  });

  await t.test("terminal rejection handoff failure rolls delivery back and never ACKs",async()=>{
    const {d}=await setup();const message=await channel.get(READY_QUEUE,{noAck:false});assert.ok(message);
    await h.db.query("UPDATE users SET is_active=FALSE WHERE id=$1",[customer.id]);
    await h.db.query(`CREATE FUNCTION retry_rejection_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture-only';END $$;
      CREATE TRIGGER retry_rejection_fail BEFORE INSERT ON notification_handoffs FOR EACH ROW WHEN(NEW.rejection_digest IS NOT NULL) EXECUTE FUNCTION retry_rejection_fail()`);
    const provider=new MockNotificationProvider();
    try{
      const result=await processNotification(message.content.toString(),deps(provider),()=>true,"retry-rejection",true);
      assert.equal(result.action,"DEFER");assert.equal((await store.findDelivery(d.id))!.status,"RETRY_WAIT");
      assert.equal((await store.findDelivery(d.id))!.attempt_count,1);assert.equal((await hs.forDelivery(d.id))!.destination,"RETRY");
    }finally{await h.db.query("DROP TRIGGER retry_rejection_fail ON notification_handoffs;DROP FUNCTION retry_rejection_fail()");}
    try{
      const result=await processNotification(message.content.toString(),deps(provider),()=>true,"retry-rejection",true);
      assert.equal(result.action,"ACK");channel.ack(message);
      assert.equal((await store.findDelivery(d.id))!.status,"DEAD");assert.equal(provider.calls.length,0);
      assert.equal((await channel.checkQueue(READY_QUEUE)).messageCount,0);
    }finally{await h.db.query("UPDATE users SET is_active=TRUE WHERE id=$1",[customer.id]);}
  });
});
