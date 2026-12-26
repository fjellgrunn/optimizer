// Confirm actual rejection on a separate, replication-capable server. This checks
// system settings only. It never installs a ledger, probes a row or changes DDL.
import assert from "node:assert/strict";
import { Client } from "pg";
import { assertStandalone, native, postgresCanary } from "../dist/index.js";

const url = new URL(process.env.FJELL_OPTIMIZER_REPLICATION_PG);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.search, "");
const client = new Client({ connectionString: url.href });
await client.connect();
try {
  const {
    rows: [settings],
  } = await client.query(
    "SELECT current_setting('wal_level') AS wal, current_setting('max_wal_senders')::int AS senders",
  );
  assert.ok(settings.senders > 0);
  await assert.rejects(() => assertStandalone(client), /standalone PostgreSQL required/);
  const commands = [];
  const canary = postgresCanary({
    scope: Symbol(),
    schema: "synthetic",
    table: "items",
    fields: { id: "id" },
    verifiedOrder: true,
    authorize: "single-tenant-index-canary",
    connect: async () => ({
      client: {
        async query(sql, values) {
          commands.push(sql.split(" ")[0]);
          return client.query(sql, values);
        },
      },
      release() {},
    }),
    async reference() {
      throw new Error("unexpected reference");
    },
    async probe() {
      throw new Error("unexpected read");
    },
  });
  const policy = {
    minReads: 2,
    minHoldout: 2,
    minBenefit: 0.1,
    hysteresis: 0.1,
    cooldown: 2,
    retireAfter: 2,
    maxTailRatio: 2,
    maxTailMs: 10,
    maxLockMs: 500,
    maxLagMs: 5000,
    maxBytes: 100000,
    maxTrials: 1,
    horizon: 100,
    storageMsPerMiB: 1,
    egressMsPerMiB: 1,
  };
  const next = { kind: "narrow", keys: [{ field: "id", direction: "ASC" }], include: [] };
  await assert.rejects(
    () => canary.change({ epoch: 1, expected: native(), next, active: () => true, policy }),
    /standalone PostgreSQL required/,
  );
  assert.ok(commands.every((command) => ["SELECT", "ROLLBACK"].includes(command)));
  console.log(JSON.stringify({ settings, commands, status: "refused-before-DDL" }));
} finally {
  await client.end();
}
