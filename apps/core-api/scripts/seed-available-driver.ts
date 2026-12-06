
import { randomUUID } from "node:crypto";
import { pool } from "../src/db";

async function main() {
  const host = process.env.DB_HOST ?? "127.0.0.1";

  if (
    !process.argv.includes("--local") ||
    !["localhost", "127.0.0.1"].includes(host)
  ) {
    throw new Error(
      "Demo seed requires --local and a localhost database"
    );
  }

  const userId = randomUUID();
  const driverId = randomUUID();
  const email = `${userId}@driver-demo.invalid`;

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

        await client.query(
      `INSERT INTO users
        (id, full_name, email, phone, role, is_active)
       VALUES ($1, $2, $3, $4, 'DRIVER', TRUE)`,
      [userId, "Test Available Driver", email, "0900000001"]
    );

    await client.query(
      `INSERT INTO drivers
        (id, user_id, vehicle_type, license_plate, availability_status)
       VALUES ($1, $2, $3, $4, 'AVAILABLE')`,
      [driverId, userId, "MOTORBIKE", "TEST-DRIVER-01"]
    );

    await client.query("COMMIT");

    console.log("Created available test driver:");
    console.log(
      JSON.stringify(
        {
          userId,
          driverId,
          name: "Test Available Driver",
          email,
          availabilityStatus: "AVAILABLE",
        },
        null,
        2
      )
    );
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

void main()
  .catch((error) => {
    console.error("Create test driver failed:", error.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
