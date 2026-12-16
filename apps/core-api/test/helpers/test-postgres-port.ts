export function testPostgresPort(raw: string | undefined): number {
  if (raw === undefined) return 55433;
  if (!/^[0-9]+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
    throw new Error("CORE_TEST_POSTGRES_PORT must be an integer between 1 and 65535");
  }
  return Number(raw);
}
