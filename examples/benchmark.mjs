/**
 * Synthetic PostgreSQL workload. The application calls the same query builder
 * in all four arms. No optimizer hints, literals or hand plans enter discovery.
 */
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { indexSql, latency, Optimizer, postgresCanary } from "../dist/index.js";
import { local } from "./local.mjs";

// Pre-register thresholds. Clock measurements are reported even on negative runs.
const criteria = Object.freeze({
  minReads: 12,
  minHoldout: 24,
  minBenefit: 0.2,
  hysteresis: 0.08,
  cooldown: 2,
  retireAfter: 2,
  maxTailRatio: 5,
  maxTailMs: 25,
  maxLockMs: 500,
  maxLagMs: 10,
  maxBytes: 2 * 1024 * 1024,
  maxTrials: 4,

  storageMsPerMiB: 2,
  egressMsPerMiB: 4,
});
const now = () => performance.now();
const arms = ["application", "native", "hand", "adaptive"];
const order = (field, direction = "ASC") => ({ field, direction });
const eq = (field) => ({ field, operator: "eq" });
const options = {
  slow: {
    predicates: [eq("platform"), eq("suite")],
    projection: ["row_id", "build_id", "platform", "test_id", "duration", "revision"],
    order: [order("duration", "DESC"), order("build_id", "DESC"), order("test_id")],
    where: "platform=$1 AND suite=$2",
    values: (n, training) => [n % 3, Math.floor(n / 3) % (training ? 5 : 6)],
  },
  failures: {
    predicates: [eq("test_id"), eq("failed"), { field: "build_id", operator: "gte" }],
    projection: ["row_id", "build_id", "platform", "test_id", "duration", "revision"],
    order: [order("build_id", "DESC"), order("platform")],
    where: "test_id=$1 AND failed=$2 AND build_id >= $3",
    values: (n, training) => [n % (training ? 12 : 16), true, 15 + (n % 8)],
  },
  eligibility: {
    predicates: [eq("team_id"), eq("eligible"), eq("visible")],
    projection: ["row_id", "team_id", "member_id", "score", "revision"],
    order: [order("score", "DESC"), order("member_id")],
    where: "team_id=$1 AND eligible=$2 AND visible=$3",
    values: (n, training) => [training ? n % 32 : (n + 32) % 64, true, true],
  },
};

function application(kind, table, n, training = false) {
  const config = options[kind];
  const text =
    "SELECT " +
    config.projection.join(",") +
    " FROM " +
    table +
    " WHERE " +
    config.where +
    " ORDER BY " +
    config.order.map((c) => `${c.field} ${c.direction}`).join(",") +
    " LIMIT 10 OFFSET $" +
    (config.predicates.length + 1);
  return { text, values: [...config.values(n, training), n % 3] };
}
const compositePoint = (team, table, n) =>
  team
    ? {
        text: `SELECT revision FROM ${table} WHERE team_id=$1 AND member_id=$2 AND visible`,
        values: [n % 64, n % 64],
      }
    : {
        text: `SELECT revision FROM ${table} WHERE build_id=$1 AND platform=0 AND test_id=0`,
        values: [(n % 96) + 1],
      };
function observation(kind, request, elapsed, rows) {
  const { predicates, projection, order } = options[kind];
  return {
    model: "entry",
    operation: "all",
    predicates,
    projection,
    order,
    parents: [],
    pagination: { limited: true, offset: true },
    request,
    sequence: 1,
    latencyMs: elapsed,
    bytes: Buffer.byteLength(JSON.stringify(rows)),
    cardinality: rows.length,
    total: rows.length,
  };
}

const history = (skew) => `SELECT b*100+p*16+n AS row_id,b AS build_id,p AS platform,n AS test_id,
  20 + (b*977+p*137+n*531)%3000 AS duration,
  ${skew ? "CASE WHEN (b+n)%5<>0 THEN 0 ELSE 1+(n+p+b)%5 END" : "(n*5+b*3+p)%6"} AS suite,
  ((n*31+b*13+p*7)%17 < 3) AS failed,
  1 AS revision, repeat(md5((b*100+p*16+n)::text),48) AS logs
  FROM generate_series(1,96) b CROSS JOIN generate_series(0,2) p
  CROSS JOIN generate_series(0,15) n`;
const roster = `SELECT t*200+n AS row_id,t AS team_id,n AS member_id,(t*811+n*911)%1000 AS score,
  ((t*3+n*11)%7<4) AS eligible, n%11<>2 AS visible,1 AS revision,
  repeat(md5((t*200+n)::text),48) AS notes
  FROM generate_series(0,63) t CROSS JOIN generate_series(0,95) n`;
const textKeys = (team) => (team ? "team_id,member_id" : "build_id,platform,test_id");
const handIndexes = (team) =>
  team
    ? ["(team_id,eligible,visible,score DESC,member_id) INCLUDE (row_id,revision)"]
    : [
        "(platform,suite,duration DESC,build_id DESC,test_id) INCLUDE (row_id,revision)",
        "(test_id,failed,build_id DESC,platform) INCLUDE (row_id,duration,revision)",
      ];

async function run(distribution, layout, horizon) {
  const policy = { ...criteria, horizon };
  return local(async ({ pool, schema, connect }) => {
    const team = distribution === "teams",
      scope = Symbol();
    const result = {
      distribution,
      layout,
      horizon,
      rows: team ? 6144 : 4608,
      events: [],
      comparison: {},
      negative: [],
    };
    const db = await pool.connect();
    try {
      const primary = layout === "composite" ? textKeys(team) : "row_id";
      const point = (isTeam, relation, n) =>
        layout === "composite"
          ? compositePoint(isTeam, relation, n)
          : {
              text: `SELECT row_id,revision FROM ${relation} WHERE row_id=$1${isTeam ? " AND visible" : ""}`,
              values: [isTeam ? (n % 64) * 200 + (n % 64) : (1 + (n % 96)) * 100],
            };
      const table = (name) => `${schema}.${name}`;
      const catalog = {
        unique: textKeys(team).split(","),
        model: "entry",
        fields: team
          ? ["row_id", "team_id", "member_id", "eligible", "visible", "score", "revision", "notes"]
          : [
              "row_id",
              "build_id",
              "platform",
              "test_id",
              "suite",
              "duration",
              "failed",
              "revision",
              "logs",
            ],
      };
      const target = {
        schema,
        table: "adaptive",
        fields: Object.fromEntries(catalog.fields.map((f) => [f, f])),
      };
      const totals = {};
      for (const arm of arms) {
        totals[arm] = { reads: [], writes: [], tuningMs: 0, storageBytes: 0 };
        await db.query(
          "CREATE TABLE " +
            table(arm) +
            " AS " +
            (team ? roster : history(distribution === "skew")),
        );
        await db.query(`ALTER TABLE ${table(arm)} ADD PRIMARY KEY (${primary})`);
        await db.query(`VACUUM ANALYZE ${table(arm)}`);
        assert.equal(
          (await db.query(`SELECT count(*)::int AS count FROM ${table(arm)}`)).rows[0].count,
          result.rows,
        );
      }
      const storage = async (arm) =>
        Number(
          (
            await db.query(
              `SELECT coalesce(sum(pg_relation_size(indexrelid)),0) AS bytes
        FROM pg_index WHERE indrelid=$1::regclass AND NOT indisprimary`,
              [table(arm)],
            )
          ).rows[0].bytes,
        );
      const start = now();
      for (const ddl of handIndexes(team))
        await db.query(`CREATE INDEX ON ${table("hand")} ${ddl}`);
      totals.hand.tuningMs = now() - start;
      totals.hand.storageBytes = await storage("hand");
      const {
        rows: [{ version }],
      } = await db.query("SELECT current_setting('server_version') AS version");
      result.version = version;
      let epoch = 0,
        serial = 0,
        current = team ? "eligibility" : "slow",
        checkingPoint = false;
      const bind = (kind, values, records) => ({
        scope,
        binding: JSON.stringify(["host", kind, "policy1", "view1", values]),
        revision: records.map((r) => r.revision),
        records,
        cursor: null,
      });
      const canary = postgresCanary({
        ...target,
        scope,
        authorize: "single-tenant-index-canary",
        verifiedOrder: true,
        connect,
        async reference(client, i) {
          const query = checkingPoint
            ? point(team, table("application"), i)
            : application(current, table("application"), i);
          return bind(
            checkingPoint ? "point" : current,
            query.values,
            (await client.query(query.text, query.values)).rows,
          );
        },
        async probe(client, i) {
          const query = checkingPoint
            ? point(team, table("adaptive"), i)
            : application(current, table("adaptive"), i);
          return bind(
            checkingPoint ? "point" : current,
            query.values,
            (await client.query(query.text, query.values)).rows,
          );
        },
      });
      const optimizer = new Optimizer({ scope, catalog, policy, mode: "canary", canary });
      async function write(client, arm, n) {
        const where = team
          ? "team_id=$1 AND member_id=$2"
          : "build_id=$1 AND platform=0 AND test_id=$2";
        const tick = now();
        await client.query(`UPDATE ${table(arm)} SET revision=revision+1 WHERE ${where}`, [
          team ? n % 64 : 1 + (n % 96),
          n % 16,
        ]);
        return now() - tick;
      }
      const lab = {
        scope,
        readOnly: true,
        isolated: true,
        supports: ["narrow", "covering", "projection"],
        async run(plan, compare, baseline) {
          // All temporary writes, including maintenance samples, are rolled back together.
          await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
          try {
            const trial = { ...target, table: "shadow" },
              shadow = table("shadow");
            const source = table(baseline ? "adaptive" : "application");
            const fields = plan.kind === "projection" ? plan.fields.join(",") : "*";
            const copyStart = now();
            await db.query(`CREATE TABLE ${shadow} AS SELECT ${fields} FROM ${source}`);
            const copyMs = now() - copyStart;
            await db.query(`ALTER TABLE ${shadow} ADD PRIMARY KEY (${primary})`);
            const maintenance = async () => {
              await db.query("SAVEPOINT cost");
              let ms = 0;
              for (let i = 0; i < 6; i++) ms += await write(db, "shadow", i);
              await db.query("ROLLBACK TO cost");
              return ms / 6;
            };
            const withoutIndex = await maintenance();
            const lock = now();
            await db.query(`LOCK TABLE ${shadow} IN SHARE MODE NOWAIT`);
            const lockMs = now() - lock;
            const build = now();
            if (plan.kind !== "projection") await db.query(indexSql(trial, "experiment", plan));
            const buildMs = plan.kind === "projection" ? copyMs : now() - build;
            const storageBytes =
              plan.kind === "projection"
                ? Number(
                    (
                      await db.query("SELECT pg_total_relation_size($1::regclass) AS bytes", [
                        shadow,
                      ])
                    ).rows[0].bytes,
                  )
                : await storage("shadow");
            const withIndex = await maintenance();
            await db.query(`ANALYZE ${shadow}`);
            async function estimate(name) {
              const { text, values } = application(current, name, 0, true);
              const explanation = await db.query(`EXPLAIN (FORMAT JSON) ${text}`, values);
              return explanation.rows[0]["QUERY PLAN"][0].Plan["Total Cost"];
            }
            const estimateMs = ((await estimate(shadow)) / (await estimate(source))) * trainingMean;
            const measure = async (name, i) => {
              const { text, values } = application(current, name, i);
              const t = now();
              const { rows } = await db.query(text, values);
              return { ms: now() - t, answer: bind(current, values, rows) };
            };
            for (let i = 0; i < policy.minHoldout; i++) {
              const first = await measure(i % 2 ? source : shadow, i),
                second = await measure(i % 2 ? shadow : source, i);
              compare({
                request: serial + i + 1,
                original: i % 2 ? first : second,
                candidate: i % 2 ? second : first,
              });
            }
            return {
              estimateMs,
              buildMs,
              storageBytes,
              lockMs,
              lagMs: 0,
              writeMs: Math.max(0, withIndex - withoutIndex),
              invalidationMs: plan.kind === "projection" ? withIndex : 0,
              egressBytes: 0,
            };
          } finally {
            await db.query("ROLLBACK");
          }
        },
      };
      let trainingMean = 0;
      async function step(events) {
        const tick = now();
        const trace = await optimizer.step(scope, ++epoch, events, lab);
        totals.adaptive.tuningMs += now() - tick;
        totals.adaptive.storageBytes = Math.max(
          totals.adaptive.storageBytes,
          await storage("adaptive"),
        );
        serial += policy.minHoldout;
        result.events.push(trace);
      }
      async function read(i, training = false, isPoint = false) {
        const outputs = {};
        let event;
        serial++;
        for (let index = 0; index < arms.length; index++) {
          const arm = arms[(index + i) % arms.length];
          const request = isPoint
            ? point(team, table(arm), i)
            : application(current, table(arm), i, training);
          if (arm === "native") request.name = isPoint ? "point" : current;
          const tick = now();
          const { rows } = await db.query(request);
          const ms = now() - tick;
          totals[arm].reads.push(ms);
          outputs[arm] = rows;
          if (arm === "adaptive" && training) {
            const observed = now();
            event = observation(current, serial, ms, rows);
            totals.adaptive.tuningMs += now() - observed;
          }
        }
        for (const rows of Object.values(outputs)) assert.deepEqual(rows, outputs.application);
        return event;
      }
      async function phase(kind) {
        current = kind;
        const events = [];
        for (let i = 0; i < 32; i++) events.push(await read(i, true));
        for (const arm of arms) totals[arm].writes.push(await write(db, arm, 0));
        events.push({
          ...events[0],
          request: ++serial,
          operation: "update",
          projection: [],
          order: [],
          predicates: [],
        });
        trainingMean = events.slice(0, -1).reduce((n, e) => n + e.latencyMs, 0) / 32;
        await step(events);
        for (let i = 0; i < policy.horizon; i++) {
          if (i % 32 === 0)
            for (const arm of arms) totals[arm].writes.push(await write(db, arm, i / 32));
          await read(i);
        }
      }
      await step([await read(0, true)]);
      await phase(current);
      const noise = [];
      for (let i = 0; i < 2; i++) {
        await read(i, false, true);
        noise.push({
          ...observation(current, serial, totals.adaptive.reads.at(-1), []),
          operation: "get",
          predicates: primary.split(",").map(eq),
          projection: ["revision"],
          order: [],
        });
      }
      await step(noise);
      if (!team) await phase("failures");
      checkingPoint = true;
      await step([]);
      await step([]);
      const actions = result.events.map((e) => e.action);
      const expected = team
        ? ["abstain", "adopt", "retain", "retire", "abstain"]
        : ["abstain", "adopt", "retain", "replace", "retain", "retire"];
      if (!isDeepStrictEqual(actions, expected))
        result.negative.push({ expected, actual: actions });
      const heldBytes = await storage("adaptive");
      if (heldBytes) {
        // A rejected retirement must leave the known-good index and answers intact.
        const held = await canary.read();
        assert.deepEqual(held, optimizer.state());
        assert.ok(held.plan);
        const aborted = result.events.findLast(
          (e) => e.action === "abort" && e.choice === "native",
        );
        assert.equal(aborted?.receipt?.status, "reverted");
        assert.equal(aborted.generation, held.generation);
        await read(1);
        result.negative.push({
          deferredRetirement: { heldBytes, generation: held.generation, reason: aborted.reason },
        });
        // Observe exactly one further cooldown period. All guards remain unchanged.
        for (let extra = 0; extra < policy.cooldown; extra++) await step([]);
      }
      checkingPoint = false;
      await read(1);
      result.remainingBytes = await storage("adaptive");
      if (result.remainingBytes)
        result.negative.push({ expectedRemainingBytes: 0, actual: result.remainingBytes });
      for (const arm of arms) {
        const { reads, writes, storageBytes, tuningMs } = totals[arm];
        const readMs = reads.reduce((a, b) => a + b, 0),
          writeMs = writes.reduce((a, b) => a + b, 0);
        const storageMs = (storageBytes / 1048576) * policy.storageMsPerMiB;
        const netMs = readMs + writeMs + tuningMs + storageMs;
        result.comparison[arm] = {
          readCount: reads.length,
          writeCount: writes.length,
          latency: latency(reads),
          readMs,
          writeMs,
          tuningMs,
          storageBytes,
          storageMs,
          netMs,
        };
      }
      for (const arm of arms.slice(0, -1)) {
        const deltaMs = result.comparison.adaptive.netMs - result.comparison[arm].netMs;
        if (deltaMs > 0) result.negative.push({ slowerThan: arm, deltaMs });
      }
      return result;
    } finally {
      db.release();
    }
  });
}
const workloads = [];
for (const distribution of ["uniform", "skew", "teams"])
  workloads.push(await run(distribution, "surrogate", 3072));
workloads.push(await run("uniform", "composite", 1536));
console.log(
  JSON.stringify({ format: "fjell.optimizer-benchmark/1", criteria, workloads }, null, 2),
);

for (const result of workloads)
  assert.equal(result.remainingBytes, 0, "unexpected index remained after retirement");
