// Run from /app via stdin in the isolated release-candidate Core container.
const { randomBytes } = require("node:crypto");
const { createLoginAuthPool } = require("./dist/db");
const { hashPassword } = require("./dist/password");

const pool = createLoginAuthPool();
const api = "http://frontend/api/v1";
const request = (path, options) => fetch(`${api}${path}`, {
  ...options, redirect: "error", signal: AbortSignal.timeout(5000),
});

async function smoke() {
  if (process.env.POSTGRES_DB !== "release_test" || process.env.POSTGRES_USER !== "release_test") {
    throw new Error("Unexpected release fixture");
  }
  const email = "customer@example.invalid";
  const password = randomBytes(24).toString("base64url");
  const { rows: [customer] } = await pool.query(
    "INSERT INTO users (email, full_name, role, password_hash) VALUES ($1, $2, 'CUSTOMER', $3) RETURNING id",
    [email, "Release Customer", await hashPassword(password)],
  );

  const login = await request("/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }),
  });
  if (login.status !== 200) throw new Error("Login failed");
  const session = await login.json();
  if (session.user?.id !== customer.id || session.user?.role !== "CUSTOMER" ||
      typeof session.accessToken !== "string" || !session.accessToken) {
    throw new Error("Unexpected login response");
  }
  const inbox = await request("/notifications", { headers: { Authorization: `Bearer ${session.accessToken}` } });
  if (inbox.status !== 200) throw new Error("Inbox unavailable");
  const { data, unreadCount } = await inbox.json();
  if (!Array.isArray(data) || data.length !== 0 || unreadCount !== 0) throw new Error("Unexpected fixture inbox");
}

smoke().finally(() => pool.end()).catch(() => {
  // Keep passwords, bearer tokens, response bodies and database diagnostics out of CI output.
  process.stderr.write("Authenticated Customer Inbox smoke failed.\n");
  process.exitCode = 1;
});
