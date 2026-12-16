import { randomBytes } from "node:crypto";
import { Algorithm, Version, hash, verify } from "@node-rs/argon2";

export const MAX_PASSWORD_LENGTH = 128;
export const MIN_PROVISIONED_PASSWORD_LENGTH = 12;

const SALT_LENGTH = 16;
const HASH_LENGTH = 32;
const COST = { memoryCost: 19456, timeCost: 2, parallelism: 1 };
const PARAMETERS = `m=${COST.memoryCost},t=${COST.timeCost},p=${COST.parallelism}`;

function passwordLength(password: string): number {
  if (password.length > MAX_PASSWORD_LENGTH * 2 || /\p{Surrogate}/u.test(password)) return 0;
  return [...password].length;
}

export function isProvisioningPassword(password: string): boolean {
  const length = passwordLength(password);
  return length >= MIN_PROVISIONED_PASSWORD_LENGTH && length <= MAX_PASSWORD_LENGTH;
}

export async function hashPassword(password: string): Promise<string> {
  if (!isProvisioningPassword(password)) {
    throw new RangeError("Password must contain 12 to 128 Unicode characters.");
  }

  return hash(password, {
    algorithm: Algorithm.Argon2id,
    version: Version.V0x13,
    ...COST,
    outputLen: HASH_LENGTH,
    salt: randomBytes(SALT_LENGTH),
  });
}

function isEncodedField(field: string, bytes: number): boolean {
  if (!/^[A-Za-z0-9+/]+$/.test(field)) return false;
  const decoded = Buffer.from(field, "base64");
  return decoded.length === bytes && decoded.toString("base64").replace(/=+$/, "") === field;
}

export function isLoginPassword(password: string): boolean {
  const length = passwordLength(password);
  return length > 0 && length <= MAX_PASSWORD_LENGTH;
}

export function isSupportedPasswordHash(encoded: string | null): encoded is string {
  if (!encoded || encoded.length > 128) return false;

  const fields = encoded.split("$");
  // Admit only hashes this milestone issues so stored data cannot select unbounded costs.
  return fields.length === 6 && fields[0] === "" && fields[1] === "argon2id" &&
      fields[2] === "v=19" && fields[3] === PARAMETERS &&
      isEncodedField(fields[4], SALT_LENGTH) && isEncodedField(fields[5], HASH_LENGTH);
}

export async function verifyPassword(password: string, encoded: string | null): Promise<boolean> {
  if (!isLoginPassword(password) || !isSupportedPasswordHash(encoded)) return false;

  // A normal mismatch returns false. Unexpected native errors reach the caller.
  return verify(encoded, password);
}
