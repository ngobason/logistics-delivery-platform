import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { ConfirmChannel } from "amqplib";
import { publishHandoff, retrySignalSchema } from "../src/notification-handoff-publisher";
import { validateRetryDelays } from "../src/notification-topology";
import type { Handoff } from "../src/notification-handoff-store";
const h: Handoff = { id: "550e8400-e29b-41d4-a716-446655440001", delivery_id: null, attempt_id: null,
  generation: 1, destination: "DEAD", status: "PENDING", claim_token: null, publish_attempts: 1, rejection_code: "INVALID_EVENT" };
for (const mode of ["success","return","nack","timeout","close","throw"] as const) {
  test(`handoff confirm ${mode} with safe reference-only payload`, async () => {
    const ch = new EventEmitter() as EventEmitter & { publish: (...args: unknown[]) => boolean };
    ch.publish = (...args) => {
      const body = JSON.parse((args[2] as Buffer).toString());
      assert.ok(retrySignalSchema.safeParse(body).success);
      assert.deepEqual(Object.keys(body).sort(), ["deliveryId","generation","handoffId","schemaVersion"].sort());
      assert.deepEqual(args[3], { persistent: true, mandatory: true, contentType: "application/json", messageId: h.id });
      const callback = args[4] as (error: Error | null) => void;
      if (mode === "throw") throw new Error("synthetic-private-error");
      queueMicrotask(() => {
        if (mode === "return") ch.emit("return", { properties: { messageId: h.id } });
        if (mode === "close") ch.emit("close");
        if (mode !== "timeout") callback(mode === "nack" ? new Error("private") : null);
      }); return true;
    };
    const operation = publishHandoff(ch as unknown as ConfirmChannel, h, "dead", 10);
    if (mode === "success") await operation; else await assert.rejects(operation, { message: "HANDOFF_PUBLISH_FAILED" });
    for (const name of ["return","error","close"]) assert.equal(ch.listenerCount(name), 0);
  });
}
test("retry delays are exactly three finite configurable positive durations", () => {
  validateRetryDelays([100,200,300]);
  for (const values of [[], [1,2], [0,2,3], [1,Infinity,3], [1,2,1.5]]) assert.throws(() => validateRetryDelays(values), /INVALID_RETRY_DELAYS/);
});
