import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { gpsTestEnv } from "../gps-test-env";

const migrations = [
  ["users", "001_initial_schema.sql"],
  ["gps_processed_events", "002_gps_tracking.sql"],
  ["notification_deliveries", "003_notification_delivery.sql"],
  ["uq_handoff_rejection", "004_notification_handoff.sql"],
  ["uq_outbox_notification_trigger", "005_notification_triggers.sql"],
  ["customer_notification_inbox", "006_customer_notification_inbox.sql"],
] as const;

export async function prepareGpsSchema(db: Pick<Pool, "query">) {
  for (const [marker, file] of migrations) {
    const { rows: [state] } = await db.query("SELECT to_regclass($1) AS name", [`public.${marker}`]);
    if (!state.name) await db.query(await readFile(resolve(__dirname, "../../../../database/migrations", file), "utf8"));
  }
}

if (require.main === module) {
  const db = new Pool({
    host: gpsTestEnv.DB_HOST, port: Number(gpsTestEnv.DB_PORT), user: gpsTestEnv.POSTGRES_USER,
    password: gpsTestEnv.POSTGRES_PASSWORD, database: gpsTestEnv.POSTGRES_DB,
  });
  void prepareGpsSchema(db).finally(() => db.end()).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
