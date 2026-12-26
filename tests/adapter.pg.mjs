import assert from "node:assert/strict";
import { test } from "node:test";
import { indexSql, migration, native, Optimizer, postgresCanary } from "../dist/index.js";
import { local } from "../examples/local.mjs";

const scope = Symbol();
const policy = {
  minReads: 3,
  minHoldout: 4,
  minBenefit: 0.2,
  hysteresis: 0.1,
  cooldown: 2,
  retireAfter: 2,
  maxTailRatio: 100,
  maxTailMs: 1000,
  maxLockMs: 3000,
  maxLagMs: 20,
  maxBytes: 1000000,
  maxTrials: 4,
  horizon: 1000,
  storageMsPerMiB: 1,
  egressMsPerMiB: 4,
};
const narrow = { kind: "narrow", keys: [{ field: "id", direction: "ASC" }], include: [] };
const covering = { ...narrow, kind: "covering", include: ["rev"] };
const change = (expected = native(), next = narrow, overrides = {}) => ({
  expected,
  next,
  epoch:
    expected.attemptEpoch === undefined
      ? expected.epoch + (expected.generation ? policy.cooldown : 1)
      : expected.attemptEpoch + policy.cooldown,
  policy,
  active: () => true,
  ...overrides,
});

async function fixture(task) {
  return local(async ({ pool, schema, connect }) => {
    const target = { schema, table: "items", fields: { id: "id", rev: "revision" } };
    const table = `${schema}.items`;
    await pool.query(`CREATE TABLE ${table} (id integer, revision integer, visible boolean)`);
    await pool.query(`INSERT INTO ${table} VALUES (0,1,true),(1,2,true),(2,2,false)`);
    await pool.query(`CREATE INDEX customer_owned ON ${table}(visible)`);
    const probe = async (client, i) => {
      const { rows } = await client.query(
        `SELECT id,revision FROM ${table} WHERE visible ORDER BY id LIMIT 2 OFFSET $1`,
        [i % 2],
      );
      return { scope, binding: "read-v1", revision: [1, 2], records: rows, cursor: null };
    };
    const records = [
      { id: 0, revision: 1 },
      { id: 1, revision: 2 },
    ];
    const reference = async (_db, i) => ({
      scope,
      binding: "read-v1",
      revision: [1, 2],
      records: records.slice(i % 2),
      cursor: null,
    });
    const opts = {
      ...target,
      scope,
      authorize: "single-tenant-index-canary",
      verifiedOrder: true,
      connect,
      probe,
      reference,
    };
    await task({ pool, schema, table, opts, probe, canary: postgresCanary(opts) });
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM pg_indexes WHERE schemaname=$1 AND indexname='customer_owned'",
          [schema],
        )
      ).rows[0].count,
      1,
    );
  });
}
test("canary commits, survives restart, replaces, and retires only the owned index", () =>
  fixture(async ({ pool, schema, canary, opts }) => {
    assert.deepEqual(await canary.read(), native());
    assert.equal((await canary.change(change())).status, "committed");
    const reopened = postgresCanary(opts);
    const one = await reopened.read();
    assert.deepEqual(one, { generation: 1, epoch: 1, plan: narrow, previous: null });
    await assert.rejects(() => reopened.change(change()), /conflict/);
    assert.equal((await reopened.change(change(one, covering))).status, "committed");
    const two = await reopened.read();
    assert.deepEqual(two, { generation: 2, epoch: 3, plan: covering, previous: narrow });
    assert.equal((await reopened.change(change(two, null))).status, "committed");
    assert.deepEqual(await reopened.read(), {
      generation: 3,
      epoch: 5,
      plan: null,
      previous: covering,
    });
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM pg_indexes WHERE schemaname=$1 AND tablename='items'",
          [schema],
        )
      ).rows[0].count,
      1,
    );
    await assert.rejects(() => pool.query(migration(schema)), /already exists/);
  }));

test("post-DDL parity failure undoes the replacement and verifies the old answers", () =>
  fixture(async ({ canary, probe, opts }) => {
    assert.equal((await canary.change(change())).status, "committed");
    const before = await canary.read();
    let calls = 0;
    const faulty = postgresCanary({
      ...opts,
      probe: async (db, i) => {
        const answer = await probe(db, i);
        if (++calls === policy.minHoldout + 1) answer.revision = [1, 3];
        return answer;
      },
    });
    assert.equal((await faulty.change(change(before, covering))).reason, "parity");
    assert.equal(calls, 2 * policy.minHoldout + 1);
    assert.deepEqual(await canary.read(), {
      ...before,
      attemptEpoch: before.epoch + policy.cooldown,
    });
  }));

test("latency, lock, storage and cancellation gates are transactional", () =>
  fixture(async ({ canary }) => {
    for (const patch of [{ maxTailMs: 0.0000001 }, { maxLockMs: 0 }, { maxBytes: 0 }]) {
      const request = change(await canary.read(), narrow, { policy: { ...policy, ...patch } });
      const receipt = await canary.change(request);
      assert.equal(receipt.reason, patch.maxTailMs ? "regression" : "limit");
      assert.deepEqual(await canary.read(), { ...native(), attemptEpoch: request.epoch });
    }
    for (const cancelAt of [1, 2, 3]) {
      let calls = 0;
      const before = await canary.read();
      const request = change(before, narrow, { active: () => ++calls !== cancelAt });
      const receipt = await canary.change(request);
      assert.equal(receipt.reason, "cancelled");
      assert.deepEqual(
        await canary.read(),
        cancelAt === 1 ? before : { ...native(), attemptEpoch: request.epoch },
      );
    }
  }));

test("a concurrent correction wins over the nonblocking canary lock", () =>
  fixture(async ({ pool, table, canary }) => {
    const writer = await pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query(`UPDATE ${table} SET revision=revision+1 WHERE id=0`);
      assert.equal((await canary.change(change())).reason, "conflict");
      await writer.query("COMMIT");
    } finally {
      writer.release();
    }
    assert.deepEqual(await canary.read(), { ...native(), attemptEpoch: 1 });
    assert.equal(
      (await pool.query(`SELECT revision FROM ${table} WHERE id=0`)).rows[0].revision,
      2,
    );
  }));

test("concurrent controllers never create two owned objects", () =>
  fixture(async ({ opts, canary }) => {
    const results = await Promise.allSettled([
      canary.change(change()),
      postgresCanary(opts).change(change()),
    ]);
    assert.equal(results.filter((r) => r.value?.status === "committed").length, 1);
    assert.equal((await canary.read()).generation, 1);
  }));

test("durable ownership includes OID, definition, table identity and a creation stamp", () =>
  fixture(async ({ pool, schema, canary }) => {
    await canary.change(change());
    const before = await canary.read();
    const name = (await pool.query(`SELECT index_name FROM ${schema}.fjell_plan_owners`)).rows[0]
      .index_name;
    await pool.query(`COMMENT ON INDEX ${schema}.${name} IS 'reclaimed by operator'`);
    await assert.rejects(() => canary.read(), /ownership/);
    await assert.rejects(() => canary.change(change(before, null)), /ownership/);
    assert.equal(
      (
        await pool.query("SELECT 1 FROM pg_indexes WHERE schemaname=$1 AND indexname=$2", [
          schema,
          name,
        ])
      ).rows.length,
      1,
    );
  }));

test("rejects unsafe DDL and stale generations before a statement", () =>
  fixture(async ({ opts, canary }) => {
    assert.throws(() => postgresCanary({ ...opts, authorize: false }), /authorization/);
    assert.throws(() => postgresCanary({ ...opts, fields: { id: "id", dup: "id" } }), /target/);
    assert.throws(() => migration("public"), /dedicated schema/);
    assert.throws(() => indexSql(opts, "bad-name", narrow), /identifier/);
    for (const invalid of [
      { kind: "batch" },
      { ...narrow, keys: [] },
      { ...covering, include: ["id"] },
      { ...covering, include: ["other"] },
      { ...narrow, keys: [{ field: "id", direction: "ANY" }] },
    ]) {
      await assert.rejects(() => canary.change(change(native(), invalid)));
    }
    await assert.rejects(() => canary.change(change(native(), narrow, { epoch: 0 })), /stale/);
  }));

test("an interrupted commit acknowledgment is resolved on a fresh session", () =>
  fixture(async ({ opts, canary }) => {
    let commits = 0;
    const injected = postgresCanary({
      ...opts,
      connect: async () => {
        const { client, release } = await opts.connect();
        return {
          release,
          client: {
            async query(sql, args) {
              const result = await client.query(sql, args);
              if (sql === "COMMIT" && ++commits === 2) {
                throw new Error("connection ended after commit");
              }
              return result;
            },
          },
        };
      },
    });
    assert.equal((await injected.change(change())).status, "committed");
    assert.equal((await canary.read()).generation, 1);
    await assert.rejects(() => injected.change(change()), /conflict/);
  }));
test("a lost response during staging rolls back and failed rechecks stop the controller", () =>
  fixture(async ({ opts, canary }) => {
    let calls = 0;
    const faulty = postgresCanary({
      ...opts,
      probe: async (db, i) => {
        const answer = await opts.probe(db, i);
        if (++calls === policy.minHoldout + 1) throw new Error("lost response");
        if (calls > policy.minHoldout + 1) answer.cursor = "changed";
        return answer;
      },
    });
    await assert.rejects(() => faulty.change(change()), /recovery unverified/);
    assert.deepEqual(await canary.read(), { ...native(), attemptEpoch: 1 });
  }));
test("recovery verifies the safe reference even when the incumbent is wrong and faster", () =>
  fixture(async ({ opts, probe, canary }) => {
    await canary.change(change());
    const before = await canary.read();
    let actualReads = 0,
      verified = 0;
    const adapter = postgresCanary({
      ...opts,
      reference: async (db, i) => {
        verified++;
        return opts.reference(db, i);
      },
      probe: async (db, i) => {
        actualReads++;
        const answer = await probe(db, i);
        const active = (await db.query(`SELECT plan FROM ${opts.schema}.fjell_plan_owners`)).rows[0]
          .plan;
        if (active) answer.records = [];
        return answer;
      },
    });
    await assert.rejects(() => adapter.recover(change(before, covering)), /recovery target/);
    const receipt = await adapter.recover(
      change(before, null, { policy: { ...policy, maxTailRatio: 1 } }),
    );
    assert.equal(receipt.status, "committed");
    assert.equal(actualReads, policy.minHoldout);
    assert.equal(verified, policy.minHoldout);
    assert.equal((await canary.read()).plan, null);
  }));
test("an unverifiable fallback cannot be reported as recovered", () =>
  fixture(async ({ opts, canary }) => {
    await canary.change(change());
    const before = await canary.read();
    const bad = postgresCanary({
      ...opts,
      reference: async (db, i) => ({ ...(await opts.reference(db, i)), revision: [2, 3] }),
    });
    await assert.rejects(() => bad.recover(change(before, null)), /recovery unverified/);
    assert.deepEqual(await canary.read(), before);
    assert.throws(() => postgresCanary({ ...opts, reference: opts.probe }), /authorization/);
  }));
test("an unresponsive callback cannot retain a lock or use the released connection", () =>
  fixture(async ({ opts, pool, table }) => {
    let late;
    const stalled = postgresCanary({
      ...opts,
      probe: async (db) => {
        late = db;
        return new Promise(() => {});
      },
    });
    const start = performance.now();
    const receipt = await stalled.change(
      change(native(), narrow, { policy: { ...policy, maxLockMs: 200 } }),
    );
    assert.equal(receipt.reason, "limit");
    assert.ok(performance.now() - start < 2000);
    await assert.rejects(() => late.query("SELECT 1"), /probe closed/);
    await pool.query(`UPDATE ${table} SET revision=revision+1 WHERE id=0`);
  }));
test("a failed retirement holds the verified head through cooldown before a later idle window", () =>
  fixture(async ({ canary, opts, schema }) => {
    assert.equal((await canary.change(change())).status, "committed");
    const before = await canary.read();
    let injected = false;
    const adapter = postgresCanary({
      ...opts,
      probe: async (db, i) => {
        if (
          !injected &&
          i === 0 &&
          (await db.query(`SELECT plan FROM ${schema}.fjell_plan_owners`)).rows[0].plan === null
        ) {
          injected = true;
          await db.query("SELECT pg_sleep(0.15)");
        }
        return opts.probe(db, i);
      },
    });
    const optimizer = new Optimizer({
      scope,
      mode: "canary",
      canary: adapter,
      policy: { ...policy, maxTailMs: 100 },
      catalog: { model: "item", fields: ["id", "rev"], unique: ["id"] },
    });
    const lab = {
      scope,
      isolated: true,
      readOnly: true,
      supports: [],
      run() {
        throw new Error("no active reads");
      },
    };
    const events = [];
    for (const epoch of [2, 3, 4, 5]) {
      const trace = await optimizer.step(scope, epoch, [], lab);
      events.push([trace.action, trace.reason]);
      if (epoch <= 4)
        assert.deepEqual(
          await adapter.read(),
          epoch === 2 ? before : { ...before, attemptEpoch: 3 },
        );
    }
    assert.deepEqual(events, [
      ["retain", "cooldown"],
      ["abort", "regression"],
      ["retain", "cooldown"],
      ["retire", "verified"],
    ]);
    assert.equal((await adapter.read()).plan, null);
  }));
test("a rejected change fences retries across restart and reserves before DDL", () =>
  fixture(async ({ opts, canary }) => {
    await canary.change(change());
    const one = await canary.read();
    const slow = { ...policy, cooldown: 5, maxTailMs: 0.000001 };
    assert.equal(
      (await canary.change(change(one, null, { epoch: 8, policy: slow }))).reason,
      "regression",
    );
    const reopened = postgresCanary(opts);
    const reserved = await reopened.read();
    assert.deepEqual(reserved, { ...one, attemptEpoch: 8 });
    await assert.rejects(
      () => reopened.change(change(reserved, null, { epoch: 11, policy: slow })),
      /cooldown/,
    );
    const opt = new Optimizer({
      scope,
      catalog: { model: "items", unique: ["id"], fields: ["id", "rev"] },
      policy: { ...policy, cooldown: 5 },
      mode: "canary",
      canary: reopened,
    });
    const lab = {
      scope,
      isolated: true,
      readOnly: true,
      supports: [],
      async run() {
        throw new Error("no reads");
      },
    };
    for (const epoch of [9, 10, 11, 12]) {
      assert.equal((await opt.step(scope, epoch, [], lab)).reason, "cooldown");
      assert.deepEqual(await reopened.read(), reserved);
    }
    assert.equal((await opt.step(scope, 13, [], lab)).action, "retire");
    assert.deepEqual(await reopened.read(), {
      generation: 2,
      epoch: 13,
      plan: null,
      previous: narrow,
    });
  }));
test("lost reservation acknowledgement preserves the fence without creating an index", () =>
  fixture(async ({ opts, canary }) => {
    let pending = true;
    const interrupted = postgresCanary({
      ...opts,
      connect: async () => {
        const { client, release } = await opts.connect();
        return {
          release,
          client: {
            async query(sql, values) {
              const result = await client.query(sql, values);
              if (pending && sql === "COMMIT") {
                pending = false;
                throw new Error("interrupted before DDL");
              }
              return result;
            },
          },
        };
      },
    });
    await assert.rejects(() => interrupted.change(change()), /interrupted/);
    const held = await canary.read();
    assert.deepEqual(held, { ...native(), attemptEpoch: 1 });
    await assert.rejects(() => canary.change(change(held, narrow, { epoch: 2 })), /cooldown/);
    assert.equal((await canary.change(change(held))).status, "committed");
  }));
test("ordinary changes cannot use a wrong incumbent as their own oracle", () =>
  fixture(async ({ opts, canary }) => {
    await canary.change(change());
    const head = await canary.read();
    const bad = postgresCanary({
      ...opts,
      probe: async (db, i) => ({ ...(await opts.probe(db, i)), records: [] }),
    });
    assert.equal(await canary.verify(head, policy), true);
    assert.equal(await bad.verify(head, policy), false);
    await assert.rejects(() => bad.change(change(head, covering)), /recovery unverified/);
    assert.deepEqual(await canary.read(), { ...head, attemptEpoch: 3 });
  }));
test("a shifted holdout mismatch repairs the active PostgreSQL plan using an independent reference", () =>
  fixture(async ({ opts, canary, schema }) => {
    await canary.change(change());
    const broken = postgresCanary({
      ...opts,
      probe: async (db, i) => {
        const answer = await opts.probe(db, i);
        const {
          rows: [row],
        } = await db.query(`SELECT plan FROM ${schema}.fjell_plan_owners`);
        return row.plan ? { ...answer, records: [] } : answer;
      },
    });
    const opt = new Optimizer({
      scope,
      mode: "canary",
      policy,
      canary: broken,
      catalog: { model: "item", fields: ["id", "rev"], unique: ["id"] },
    });
    const events = [1, 2, 3].map((request) => ({
      model: "item",
      operation: "all",
      request,
      sequence: 1,
      predicates: [],
      projection: ["id", "rev"],
      order: [
        { field: "rev", direction: "DESC" },
        { field: "id", direction: "ASC" },
      ],
      pagination: { limited: true, offset: false },
      parents: [],
      latencyMs: 10,
      bytes: 50,
      cardinality: 1,
      total: 1,
    }));
    const trace = await opt.step(scope, 3, events, {
      scope,
      isolated: true,
      readOnly: true,
      supports: ["narrow"],
      async run(_plan, compare) {
        const answer = await opts.reference(null, 0);
        compare({
          request: 4,
          original: { answer: { ...answer, records: [] }, ms: 5 },
          candidate: { answer, ms: 2 },
        });
        throw new Error("failure should have stopped the trial");
      },
    });
    assert.equal(trace.trials[0].status, "parity");
    assert.equal(trace.incumbentVerified, false);
    assert.equal(trace.action, "rollback");
    assert.equal((await canary.read()).plan, null);
    await assert.rejects(() => canary.verify(native(), policy), /conflict/);
    const awaited = await canary.read();
    await assert.rejects(
      () => canary.verify(awaited, { ...policy, maxLockMs: 0 }),
      /probe timeout/,
    );
  }));

test("zero-probe lock rejection replays every incumbent holdout before returning a conflict", () =>
  fixture(async ({ pool, table, canary, opts }) => {
    await canary.change(change());
    const before = await canary.read();
    const writer = await pool.connect();
    const refs = [],
      probes = [];
    const adapter = postgresCanary({
      ...opts,
      reference: async (db, i) => {
        refs.push(i);
        return opts.reference(db, i);
      },
      probe: async (db, i) => {
        probes.push(i);
        return opts.probe(db, i);
      },
    });
    try {
      await writer.query("BEGIN");
      await writer.query(`UPDATE ${table} SET revision=revision+1 WHERE id=0`);
      const receipt = await adapter.change(change(before, covering));
      assert.equal(receipt.reason, "conflict");
      assert.deepEqual(refs, [0, 1, 2, 3]);
      assert.deepEqual(probes, refs);
      assert.deepEqual(await adapter.read(), { ...before, attemptEpoch: 3 });
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
  }));
test("a failed second reference must recheck the entire holdout or require quarantine", () =>
  fixture(async ({ canary, opts }) => {
    await canary.change(change());
    const probes = [],
      refs = [];
    const retry = postgresCanary({
      ...opts,
      reference: async (db, i) => {
        refs.push(i);
        if (refs.length === 2) throw new Error("transient second reference outage");
        return opts.reference(db, i);
      },
      probe: async (db, i) => {
        probes.push(i);
        return opts.probe(db, i);
      },
    });
    const original = await canary.read();
    assert.equal((await retry.change(change(original, covering))).status, "reverted");
    assert.deepEqual(refs, [0, 1, 0, 1, 2, 3]);
    assert.deepEqual(probes, [0, 0, 1, 2, 3]);
    const held = await retry.read();
    const outage = postgresCanary({
      ...opts,
      reference: async (db, i) => {
        if (i === 1) throw new Error("persistent reference outage");
        return opts.reference(db, i);
      },
    });
    await assert.rejects(() => outage.change(change(held, covering)), /recovery unverified/);
    assert.deepEqual(await canary.read(), { ...original, attemptEpoch: 5 });
  }));
test("recovery cannot erase a later durable attempt, but same-epoch emergency reversal is allowed", () =>
  fixture(async ({ canary }) => {
    await canary.change(change());
    const head = await canary.read();
    await canary.change(
      change(head, null, { epoch: 8, policy: { ...policy, maxTailMs: 0.000001 } }),
    );
    const rejected = await canary.read();
    assert.equal(rejected.attemptEpoch, 8);
    await assert.rejects(() => canary.recover(change(rejected, null, { epoch: 2 })), /stale/);
    assert.deepEqual(await canary.read(), rejected);
    assert.equal((await canary.recover(change(rejected, null, { epoch: 8 }))).status, "committed");
    const nativeHead = await canary.read();
    assert.equal(nativeHead.epoch, 8);
    await assert.rejects(() => canary.change(change(nativeHead, narrow, { epoch: 9 })), /cooldown/);
  }));
