import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { Broker as BrokerType } from "../src/outbox-publisher";
import { createCoreHarness } from "./helpers/core-integration";
import { NotificationStore } from "../src/notification-store";
import { NotificationHandoffStore } from "../src/notification-handoff-store";
import { NotificationHandoffPublisher, publishHandoff } from "../src/notification-handoff-publisher";
import { assertNotificationTopology, INTERNAL_EXCHANGE, READY_QUEUE, DEAD_QUEUE } from "../src/notification-topology";
import { MockNotificationProvider, type MockOutcome } from "../src/notification-provider";
import { NotificationConsumer, processNotification } from "../src/notification-worker";

const url = "amqp://notification_test:notification_test_local@127.0.0.1:55673/notification_handoff_test";
const delays = [100,150,200];
async function until(fn: () => boolean | Promise<boolean>, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (!await fn()) { assert.ok(Date.now() < deadline, "handoff integration deadline"); await delay(20); }
}
test("C2.1f PostgreSQL + RabbitMQ quorum handoff/retry/DLQ", { timeout: 300000 }, async t => {
  const h = await createCoreHarness(t);
  for (const name of ["003_notification_delivery.sql","004_notification_handoff.sql"]) await h.db.query(await readFile(resolve(__dirname,"../../../database/migrations",name),"utf8"));
  const { Broker, NOTIFICATION_QUEUE } = require("../src/outbox-publisher") as typeof import("../src/outbox-publisher");
  const broker = new Broker(undefined, () => url); t.after(() => broker.close());
  const channel = await broker.connect(); await assertNotificationTopology(channel, delays);
  const customer = await h.actor("CUSTOMER"), shipment = await h.createShipment(customer);
  const store = new NotificationStore(h.db, Buffer.alloc(32, 11));
  const hs = new NotificationHandoffStore(h.db, Buffer.alloc(32, 12));
  const publisher = new NotificationHandoffPublisher(hs, async () => channel, 1000, 50); t.after(() => publisher.stop());
  function event() { return { eventId: randomUUID(),eventType:"DRIVER_ASSIGNED",schemaVersion:1,shipmentId:shipment.id,
    shipmentVersion:1,occurredAt:"2026-10-22T10:00:00Z",data:{driverId:randomUUID(),previousStatus:"CREATED",newStatus:"ASSIGNED"} }; }
  const deps = (provider: MockNotificationProvider) => ({store,db:h.db,provider,handoff:publisher,retryDelays:delays,findDelivery:(id:string)=>store.findDelivery(id)});
  const workers = (provider: MockNotificationProvider) => {
    const instances = [undefined,READY_QUEUE].map(queue => new NotificationConsumer(deps(provider),
      { enabled:true,environment:"test",prefetch:1,reconnectMs:100,queue:queue as typeof READY_QUEUE | undefined },
      () => new Broker(undefined, () => url)));
    return { start:()=>Promise.all(instances.map(w=>w.start())), stop:()=>Promise.all(instances.map(w=>w.stop())), instances };
  };
  async function publishInput(input:unknown, messageId=randomUUID()) {
    await new Promise<void>((resolve,reject)=>channel.sendToQueue(NOTIFICATION_QUEUE,Buffer.from(typeof input==="string"?input:JSON.stringify(input)),
      {persistent:true,messageId},err=>err?reject(err):resolve()));
  }
  async function clearQueues() {
    for (const q of [NOTIFICATION_QUEUE,READY_QUEUE,DEAD_QUEUE,...[1,2,3].map(i=>`logistics.notifications.retry.${i}`)]) await channel.purgeQueue(q);
  }
  async function newIntent() {
    const d=await store.createOrFind(event()), c=await store.claim(d.id); assert.ok(c);
    await store.markCallStarted(d.id,c.token); await store.saveOutcome(d.id,c.token,"PERMANENT_FAILURE");
    return (await hs.forDelivery(d.id))!;
  }

  for (const [name,script,expected,calls] of [
    ["transient then success",["TRANSIENT_FAILURE","SUCCESS"],"SENT",2],
    ["four transient failures",["TRANSIENT_FAILURE"],"DEAD",4],
    ["permanent failure",["PERMANENT_FAILURE"],"DEAD",1],
    ["unknown timeout",["TIMEOUT"],"UNKNOWN",1],
  ] as const) {
    await t.test(name,async()=>{
      await clearQueues(); const provider=new MockNotificationProvider(script as readonly MockOutcome[]), w=workers(provider);
      const input=event();
      try {
        await w.start(); await publishInput(input);
        await until(async()=> (await h.db.query("SELECT status FROM notification_deliveries WHERE event_id=$1",[input.eventId])).rows[0]?.status===expected);
        await w.stop(); assert.equal(provider.calls.length,calls);
        assert.equal((await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount,0);
        const d=await store.createOrFind(input); assert.equal(await store.claim(d.id),null);
        if (expected!=="SENT") {
          const latest=await hs.forDelivery(d.id); assert.equal(latest!.status,"CONFIRMED");
          assert.equal((await channel.checkQueue(DEAD_QUEUE)).messageCount,1);
          assert.equal(latest!.destination,expected==="UNKNOWN"?"REVIEW":"DEAD");
        }
        await publishInput(input); await w.start(); await delay(150); await w.stop(); assert.equal(provider.calls.length,calls);
      } finally { await w.stop(); }
    });
  }

  await t.test("two publishers, stale token, and no DB lock during broker wait",async()=>{
    await clearQueues(); const intent=await newIntent();
    const p2=new NotificationHandoffPublisher(hs,async()=>channel,1000,50);
    const results=await Promise.all([publisher.runOnce(intent.id),p2.runOnce(intent.id)]);
    assert.equal(results.filter(Boolean).length,1); assert.equal((await channel.checkQueue(DEAD_QUEUE)).messageCount,1);
    assert.equal((await hs.find(intent.id))!.publish_attempts,1);
    const next=await newIntent();
    const checking=new NotificationHandoffPublisher(hs,async()=>{
      const c=await h.db.connect(); try { await c.query("BEGIN");await c.query("SELECT id FROM notification_handoffs WHERE id=$1 FOR UPDATE NOWAIT",[next.id]);await c.query("ROLLBACK");}finally{c.release();}return channel;
    });
    assert.equal(await checking.runOnce(next.id),true);
  });

  await t.test("mandatory return and channel close preserve pending intent",async()=>{
    await clearQueues(); const intent=await newIntent(); const c=await hs.claim(intent.id); assert.ok(c);
    await assert.rejects(publishHandoff(channel,c,"unbound-route",1000),/HANDOFF_PUBLISH_FAILED/);
    assert.equal((await hs.find(intent.id))!.status,"PENDING");
    await hs.release(intent.id,c.claim_token!,1); await delay(5);
    const disposable=new Broker(undefined,()=>url), other=await disposable.connect();
    const pending=publishHandoff(other,c,"dead",1000); const rejected=assert.rejects(pending,/HANDOFF_PUBLISH_FAILED/);
    await disposable.close(); await rejected;
  });

  await t.test("broker confirm then DB failure republishes same identity; rejection dedupes",async()=>{
    await clearQueues(); const intent=await newIntent();
    await h.db.query(`CREATE FUNCTION confirm_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture-only'; END $$;
      CREATE TRIGGER confirm_failure BEFORE UPDATE ON notification_handoffs FOR EACH ROW WHEN(NEW.status='CONFIRMED') EXECUTE FUNCTION confirm_failure()`);
    try { assert.equal(await publisher.runOnce(intent.id),false); } finally { await h.db.query("DROP TRIGGER confirm_failure ON notification_handoffs; DROP FUNCTION confirm_failure()"); }
    assert.equal((await hs.find(intent.id))!.status,"PENDING");
    await delay(60); assert.equal(await publisher.runOnce(intent.id),true);
    const first=await channel.get(DEAD_QUEUE,{noAck:true}),second=await channel.get(DEAD_QUEUE,{noAck:true}); assert.ok(first&&second);
    assert.equal(first.properties.messageId,second.properties.messageId);
    const invalid=await processNotification("{",deps(new MockNotificationProvider()),()=>true,"bad-input");
    assert.equal(invalid.action,"ACK"); const body=await channel.get(DEAD_QUEUE,{noAck:true}); assert.ok(body);
    assert.ok(!body.content.toString().includes("bad-input"));
  });

  await t.test("expired publisher lease and pending scanner recover after restart",async()=>{
    await clearQueues(); const intent=await newIntent(), owner=await hs.claim(intent.id);assert.ok(owner);
    await h.db.query("UPDATE notification_handoffs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[intent.id]);
    await assert.rejects(hs.confirm(intent.id,owner.claim_token!),{message:"STALE_CLAIM"});
    publisher.start(); await until(async()=>(await hs.find(intent.id))!.status==="CONFIRMED");await publisher.stop();
    assert.equal((await hs.find(intent.id))!.publish_attempts,2);
  });

  await t.test("duplicate, early and stale retry signals consult DB without extra provider calls",async()=>{
    await clearQueues(); const input=event(), d=await store.createOrFind(input), c=await store.claim(d.id);assert.ok(c);
    await store.markCallStarted(d.id,c.token);await store.saveOutcome(d.id,c.token,"TRANSIENT_FAILURE",10000);
    const intent=(await hs.forDelivery(d.id))!;assert.equal(await publisher.runOnce(intent.id),true);
    await until(async()=>(await channel.checkQueue(READY_QUEUE)).messageCount>0);
    const msg=await channel.get(READY_QUEUE,{noAck:true});assert.ok(msg);const raw=msg.content.toString();
    const provider=new MockNotificationProvider();
    assert.equal((await processNotification(raw,deps(provider),()=>true,"early",true)).action,"DEFER");assert.equal(provider.calls.length,0);
    await h.db.query("UPDATE notification_deliveries SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE id=$1",[d.id]);
    assert.equal((await processNotification(raw,deps(provider),()=>true,"due",true)).action,"ACK");
    assert.equal((await processNotification(raw,deps(provider),()=>true,"duplicate",true)).action,"ACK");
    assert.equal(provider.calls.length,1);assert.equal((await store.findDelivery(d.id))!.attempt_count,2);
    const wrong={...JSON.parse(raw),generation:999};
    assert.equal((await processNotification(JSON.stringify(wrong),deps(provider),()=>true,"stale-generation",true)).action,"ACK");
    assert.equal(provider.calls.length,1); // invalid generation went to confirmed rejection DLQ
  });

  await t.test("confirm callback timeout leaves pending; same intent is retried safely",async()=>{
    await clearQueues();const intent=await newIntent();
    // Real publish reaches RabbitMQ; fault injection drops only its confirm callback.
    const masked=Object.create(channel) as typeof channel;
    masked.publish=(exchange,key,body,options)=>channel.publish(exchange,key,body,options,()=>undefined);
    const timeoutPublisher=new NotificationHandoffPublisher(hs,async()=>masked,20,50);
    assert.equal(await timeoutPublisher.runOnce(intent.id),false);assert.equal((await hs.find(intent.id))!.status,"PENDING");
    await delay(60);assert.equal(await publisher.runOnce(intent.id),true);
    const a=await channel.get(DEAD_QUEUE,{noAck:true}),b=await channel.get(DEAD_QUEUE,{noAck:true});assert.ok(a&&b);
    assert.equal(a.properties.messageId,b.properties.messageId);
  });

  await t.test("disconnect after handoff confirm before source ACK redelivers safely",async()=>{
    await clearQueues();const provider=new MockNotificationProvider(["TRANSIENT_FAILURE","SUCCESS"]);
    const sourceBrokers:BrokerType[]=[];
    let sourceAcks=0;
    const source=new NotificationConsumer(deps(provider),{enabled:true,environment:"test",prefetch:1,reconnectMs:100},()=>{
      const b=new Broker(undefined,()=>url), connect=b.connect.bind(b);
      b.connect=async()=>{const ch=await connect(), ack=ch.ack.bind(ch);ch.ack=(msg,all)=>{ack(msg,all);sourceAcks++;};return ch;};
      sourceBrokers.push(b);return b;
    });
    const ready=new NotificationConsumer(deps(provider),{enabled:true,environment:"test",prefetch:1,reconnectMs:100,queue:READY_QUEUE},()=>new Broker(undefined,()=>url));
    const original=hs.confirm.bind(hs);let disconnected=false;
    hs.confirm=async(id,token)=>{await original(id,token);if(!disconnected){disconnected=true;await sourceBrokers[0].disconnect();}};
    const input=event();
    try {
      await source.start();await ready.start();await publishInput(input);
      await until(async()=>(await store.createOrFind(input)).status==="SENT");
      // SENT may be committed by the ready consumer before the source's
      // reconnect/defer interval has drained the original redelivery.
      await until(()=>sourceAcks>0);
      await source.stop();await ready.stop();assert.equal(disconnected,true);assert.equal(provider.calls.length,2);
      assert.equal((await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount,0);
    }finally{hs.confirm=original;await source.stop();await ready.stop();}
  });

  await t.test("unconfirmed handoff retains source message until publisher recovers",async()=>{
    await clearQueues();let down=true;
    const p=new NotificationHandoffPublisher(hs,async()=>{if(down)throw new Error("fixture-broker-down");return channel;},1000,50);
    const provider=new MockNotificationProvider(["TRANSIENT_FAILURE","SUCCESS"]), input=event();
    const source=new NotificationConsumer({...deps(provider),handoff:p},{enabled:true,environment:"test",prefetch:1,reconnectMs:100},()=>new Broker(undefined,()=>url));
    try {
      await source.start();await publishInput(input);
      await until(async()=>(await store.createOrFind(input)).status==="RETRY_WAIT");
      await source.stop();assert.equal(provider.calls.length,1);
      assert.equal((await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount,1);
      const d=await store.createOrFind(input);assert.equal((await hs.forDelivery(d.id))!.status,"PENDING");
      down=false;await source.start();await delay(1200);await source.stop();
      assert.equal((await hs.forDelivery(d.id))!.status,"CONFIRMED");
      assert.equal((await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount,0);assert.equal(provider.calls.length,1);
    }finally{await source.stop();await p.stop();}
  });

  await t.test("recipient/conflict rejection is durable; lookup outage is never DEAD",async()=>{
    await clearQueues();const provider=new MockNotificationProvider(), input=event();await store.createOrFind(input);
    const conflict={...input,data:{...input.data,driverId:randomUUID()}};
    assert.equal((await processNotification(conflict,deps(provider),()=>true,"conflict-id")).action,"ACK");
    const rejected=await h.db.query("SELECT event_id,rejection_code,status FROM notification_handoffs WHERE rejection_code='EVENT_ID_CONFLICT' ORDER BY created_at DESC LIMIT 1");
    assert.deepEqual(rejected.rows,[{event_id:input.eventId,rejection_code:"EVENT_ID_CONFLICT",status:"CONFIRMED"}]);
    await h.db.query("UPDATE users SET is_active=FALSE WHERE id=$1",[customer.id]);
    try { assert.equal((await processNotification(event(),deps(provider),()=>true,"recipient-id")).action,"ACK"); }
    finally {await h.db.query("UPDATE users SET is_active=TRUE WHERE id=$1",[customer.id]);}
    const broken={...deps(provider),db:{query:async()=>{throw new Error("synthetic-private-lookup");}}};
    const result=await processNotification(input,broken,()=>true,"lookup-id");assert.equal(result.action,"DEFER");
    assert.equal(result.reason,"LOOKUP_ERROR");assert.equal(provider.calls.length,0);
    assert.equal((await store.createOrFind(input)).status,"PENDING");
  });

  await t.test("atomic retry claim rejects an old generation after another attempt progressed",async()=>{
    await clearQueues();const d=await store.createOrFind(event()), c=await store.claim(d.id);assert.ok(c);
    await store.markCallStarted(d.id,c.token);await store.saveOutcome(d.id,c.token,"TRANSIENT_FAILURE",100);
    const old=(await hs.forDelivery(d.id))!;assert.equal(await publisher.runOnce(old.id),true);
    const first=(await hs.find(old.id))!;
    await h.db.query("UPDATE notification_deliveries SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE id=$1",[d.id]);
    const next=await store.claim(d.id,{handoffId:first.id,generation:first.generation});assert.ok(next);
    await store.markCallStarted(d.id,next.token);await store.saveOutcome(d.id,next.token,"TRANSIENT_FAILURE",100);
    await h.db.query("UPDATE notification_deliveries SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE id=$1",[d.id]);
    assert.equal(await store.claim(d.id,{handoffId:first.id,generation:first.generation}),null);
    assert.equal((await store.findDelivery(d.id))!.attempt_count,2);
  });

  await t.test("quorum TTL at-least-once DLX retains messages while ready binding is absent",async()=>{
    await clearQueues();
    await channel.unbindQueue(READY_QUEUE,INTERNAL_EXCHANGE,"ready");
    try {
      const d=await store.createOrFind(event()), c=await store.claim(d.id);assert.ok(c);await store.markCallStarted(d.id,c.token);
      await store.saveOutcome(d.id,c.token,"TRANSIENT_FAILURE",100);const intent=(await hs.forDelivery(d.id))!;
      assert.equal(await publisher.runOnce(intent.id),true);await delay(400);
      assert.equal((await channel.checkQueue(READY_QUEUE)).messageCount,0);
      await channel.bindQueue(READY_QUEUE,INTERNAL_EXCHANGE,"ready");
      // RabbitMQ's internal DLX consumer retries on its own interval.
      await until(async()=>{
        const message=await channel.get(READY_QUEUE,{noAck:true});
        return !!message && JSON.parse(message.content.toString()).handoffId===intent.id;
      },220000);
    } finally { await channel.bindQueue(READY_QUEUE,INTERNAL_EXCHANGE,"ready"); }
  });
});
