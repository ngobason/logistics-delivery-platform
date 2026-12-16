import type { Pool } from "pg";
import { z } from "zod";
import { hashPassword, isProvisioningPassword } from "./password";

const emailSchema = z.email().max(255);
const roleSchema = z.enum(["CUSTOMER", "DRIVER", "DISPATCHER", "ADMIN"]);
// Use the same whitespace set as String.trim() for legacy rows in PostgreSQL.
const EMAIL_WHITESPACE = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

type AccountOperation =
  | { operation: "create"; email: string; fullName: string; role: string }
  | { operation: "set-password" | "replace-password"; email: string };

export class ProvisioningError extends Error {}

export async function provisionAccount(pool: Pool, input: AccountOperation, password: string): Promise<void> {
  const email = input.email.trim();
  if (!emailSchema.safeParse(email).success) throw new ProvisioningError("Provide a valid email address.");
  if (!isProvisioningPassword(password)) throw new ProvisioningError("Password must contain 12 to 128 Unicode characters.");

  let account: { fullName: string; role: z.infer<typeof roleSchema> } | undefined;
  if (input.operation === "create") {
    const fullName = input.fullName.trim();
    const role = roleSchema.safeParse(input.role);
    if (!role.success) throw new ProvisioningError("Role must be CUSTOMER, DRIVER, DISPATCHER, or ADMIN.");
    if (!fullName || [...fullName].length > 150 || fullName.includes("\0")) {
      throw new ProvisioningError("Full name must contain 1 to 150 Unicode characters.");
    }
    account = { fullName, role: role.data };
  }

  const encoded = await hashPassword(password);
  const client = await pool.connect();
  let discardClient = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    // The unique index only covers LOWER(email). Serialize writes during the legacy collision check.
    await client.query("LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE");
    const matches = await client.query<{ id: string; has_password: boolean; padded: boolean }>(
      `SELECT id, password_hash IS NOT NULL AS has_password, email <> btrim(email, $2) AS padded
       FROM users WHERE lower(btrim(email, $2)) = lower($1) LIMIT 2`,
      [email, EMAIL_WHITESPACE],
    );
    const existing = matches.rows[0];
    if (matches.rows.length > 1 || existing?.padded) {
      throw new ProvisioningError("Email matches legacy whitespace or conflicting accounts. Review the account data first.");
    }

    if (account) {
      if (existing) throw new ProvisioningError("An account already exists for that email.");
      const created = await client.query<{ id: string }>(
        "INSERT INTO users (email, full_name, role, password_hash) VALUES ($1, $2, $3, $4) RETURNING id",
        [email, account.fullName, account.role, encoded],
      );
      if (account.role === "DRIVER") {
        await client.query("INSERT INTO drivers (user_id) VALUES ($1)", [created.rows[0].id]);
      }
    } else {
      if (!existing) throw new ProvisioningError("No account matches that email.");
      if (existing.has_password && input.operation === "set-password") {
        throw new ProvisioningError("Credentials already exist. Use replace-password to replace them.");
      }
      if (!existing.has_password && input.operation === "replace-password") {
        throw new ProvisioningError("No credentials are set. Use set-password to set them.");
      }
      await client.query("UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2", [encoded, existing.id]);
    }
    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discardClient = true;
      throw new Error("Provisioning transaction cleanup failed.");
    }
    throw error;
  } finally {
    client.release(discardClient);
  }
}
