import assert from "node:assert/strict";
import { test } from "node:test";
import { hashPassword, isProvisioningPassword, verifyPassword } from "../src/password";

test("hashes with the approved Argon2id settings and a fresh salt", async () => {
  const password = "test credential only";
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  for (const encoded of [first, second]) {
    assert.match(encoded, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    assert.equal(await verifyPassword(password, encoded), true);
  }
  assert.notEqual(first.split("$")[4], second.split("$")[4]);
  assert.equal(await verifyPassword("incorrect password", first), false);
});

test("preserves whitespace, case and Unicode without normalization", async () => {
  const password = "\uFEFF  Passphrase e\u0301 🧪\r\n";
  const encoded = await hashPassword(password);
  assert.equal(await verifyPassword(password, encoded), true);
  for (const changed of [password.trim(), password.toLowerCase(), password.normalize("NFC")]) {
    assert.equal(await verifyPassword(changed, encoded), false);
  }
});

test("enforces provisioning and verification bounds in Unicode code points", async () => {
  assert.equal(isProvisioningPassword("x".repeat(12)), true);
  const longest = "🧪".repeat(128);
  const encoded = await hashPassword(longest);
  assert.equal(await verifyPassword(longest, encoded), true);
  assert.equal(await verifyPassword(`${longest}x`, encoded), false);
  assert.equal(await verifyPassword("", encoded), false);
  for (const password of ["x".repeat(11), "x".repeat(129), "x".repeat(12) + "\ud800"]) {
    await assert.rejects(hashPassword(password), RangeError);
  }
});

test("rejects absent, malformed and unsupported stored hashes", async () => {
  const password = "test credential only";
  const encoded = await hashPassword(password);
  for (const invalid of [null, "", "invalid", `${encoded}\n`, encoded.slice(0, -1),
    encoded.replace("argon2id", "argon2i"), encoded.replace("v=19", "v=16"),
    encoded.replace("19456", "999999999"), encoded.replace(/\$[^$]+$/, "$invalid=")]) {
    assert.equal(await verifyPassword(password, invalid), false);
  }
});
