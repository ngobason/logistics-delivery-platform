import { parseArgs, TextDecoder } from "node:util";
import { provisionAccount, ProvisioningError } from "../src/account-provisioning";
import { MAX_PASSWORD_LENGTH } from "../src/password";

const usage = `Usage:
  account:provision create --email <email> --full-name <name> --role <role>
  account:provision set-password --email <email>
  account:provision replace-password --email <email>
Supply the exact UTF-8 password bytes on redirected stdin. See the Deployment Guide.`;

function readOperation() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        email: { type: "string" },
        "full-name": { type: "string" },
        role: { type: "string" },
      },
    });
    const operation = positionals[0];
    const { email, "full-name": fullName, role } = values;
    if (positionals.length === 1 && email !== undefined) {
      if (operation === "create" && fullName !== undefined && role !== undefined) {
        return { operation, email, fullName, role } as const;
      }
      if ((operation === "set-password" || operation === "replace-password") && fullName === undefined && role === undefined) {
        return { operation, email } as const;
      }
    }
  } catch {
    // Parser errors can contain the original argument values.
  }
  throw new ProvisioningError(usage);
}

async function readPassword(): Promise<string> {
  if (process.stdin.isTTY) throw new ProvisioningError("Redirect password input from a secure source. Interactive stdin is disabled.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_PASSWORD_LENGTH * 4) throw new ProvisioningError("Password input exceeds the byte limit.");
    chunks.push(chunk);
  }
  try {
    // Preserve every character, including a leading U+FEFF or trailing newline.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new ProvisioningError("Password input must be valid UTF-8.");
  }
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--help") {
    console.log(usage);
    return;
  }
  const operation = readOperation();
  const password = await readPassword();
  // Keep the CLI output sanitized while the shared loader reads the usual .env file.
  process.env.DOTENV_QUIET = "true";
  process.env.DOTENV_DEBUG = "false";
  const { pool } = await import("../src/db.js");
  try {
    await provisionAccount(pool, operation, password);
  } finally {
    await pool.end();
  }
  console.log("Account operation completed.");
}

void main().catch((error: unknown) => {
  console.error(error instanceof ProvisioningError ? error.message : "Account operation failed.");
  process.exitCode = 1;
});
