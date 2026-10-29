import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { pool } from "../src/db";

async function main() {
  if (!process.argv.includes("--local") || !["localhost", "127.0.0.1"].includes(process.env.DB_HOST ?? "127.0.0.1")) {
    throw new Error("Demo seed requires --local and a localhost database");
  }
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.startsWith("replace-")) throw new Error("Configure JWT_SECRET in root .env first");
  const customerId = randomUUID(), userId = randomUUID(), dispatcherId = randomUUID();
  const driverId = randomUUID(), shipmentId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const [id, role, name] of [[customerId, "CUSTOMER", "Demo Customer"], [userId, "DRIVER", "Demo Driver"], [dispatcherId, "DISPATCHER", "Demo Dispatcher"]]) {
      await client.query("INSERT INTO users (id, full_name, email, role) VALUES ($1, $2, $3, $4)", [id, name, `${id}@tracking-demo.invalid`, role]);
    }
    await client.query("INSERT INTO drivers (id, user_id, availability_status, vehicle_type) VALUES ($1, $2, 'BUSY', 'MOTORBIKE')", [driverId, userId]);
    await client.query(
      `INSERT INTO shipments (id, tracking_code, customer_id, driver_id, recipient_name, recipient_phone,
        pickup_address, dropoff_address, pickup_geom, dropoff_geom, weight_kg, current_status, version)
       VALUES ($1, $2, $3, $4, 'Demo Recipient', '0900000000', 'Hoan Kiem, Ha Noi', 'Ba Dinh, Ha Noi',
         ST_SetSRID(ST_MakePoint(105.8542,21.0285),4326)::geography,
         ST_SetSRID(ST_MakePoint(105.8142,21.0338),4326)::geography, 1, 'IN_TRANSIT', 3)`,
      [shipmentId, `GPS-${shipmentId.slice(0, 8)}`, customerId, driverId]);
    // This is a prepared local fixture; business transitions still go through UC01–03.
    for (const [i, status] of ["CREATED", "ASSIGNED", "PICKED_UP", "IN_TRANSIT"].entries()) {
      await client.query(
        `INSERT INTO shipment_events (shipment_id, idempotency_key, event_type, from_status, to_status, occurred_at)
         VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)`,
        [shipmentId, randomUUID(), i === 0 ? "SHIPMENT_CREATED" : i === 1 ? "DRIVER_ASSIGNED" : "SHIPMENT_STATUS_CHANGED",
          i ? ["CREATED", "ASSIGNED", "PICKED_UP"][i - 1] : null, status]);
    }
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
  const token = (id: string) => jwt.sign({}, secret, { subject: id, expiresIn: "2h", algorithm: "HS256" });
  console.log(JSON.stringify({ shipmentId, driverId, customerToken: token(customerId),
    dispatcherToken: token(dispatcherId), driverToken: token(userId) }, null, 2));
}
void main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => pool.end());
