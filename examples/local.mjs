// Test-only. A fresh schema and dedicated sessions on an explicitly selected local server.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { assertStandalone, migration } from "../dist/index.js";

export async function local(task) {
  const connectionString = process.env.FJELL_OPTIMIZER_PG;
  if (
    !connectionString ||
    !["127.0.0.1", "localhost", "[::1]"].includes(new URL(connectionString).hostname) ||
    new URL(connectionString).search
  )
    throw new Error(
      "Set FJELL_OPTIMIZER_PG to a disposable, loopback-only PostgreSQL URL without options",
    );
  const pool = new Pool({
    connectionString,
    max: 8,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
  });
  const schema = `fjell_trial_${randomUUID().replaceAll("-", "")}`;
  const connect = async () => {
    const client = await pool.connect();
    return { client, release: () => client.release() };
  };
  try {
    await assertStandalone(pool);
    await pool.query(`CREATE SCHEMA ${schema}`);
    try {
      await pool.query(migration(schema));
      return await task({ pool, schema, connect });
    } finally {
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  } finally {
    await pool.end();
  }
}
