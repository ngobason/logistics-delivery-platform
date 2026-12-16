import assert from "node:assert/strict";
import test from "node:test";
import { testPostgresPort } from "./helpers/test-postgres-port";

test("test PostgreSQL port defaults only when unset and rejects invalid overrides", () => {
  assert.equal(testPostgresPort(undefined), 55433);
  for (const raw of ["1", "25433", "65535"]) assert.equal(testPostgresPort(raw), Number(raw));
  for (const raw of ["", " ", "0", "-1", "65536", "1.5", "1e3", "abc"]) {
    assert.throws(() => testPostgresPort(raw), /CORE_TEST_POSTGRES_PORT/);
  }
});
