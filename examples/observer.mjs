/** Optional installed-consumer smoke test. Run against a disposable loopback database. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRegistry } from "@fjell/lib";
import {
  createCoordinate,
  createOptions,
  createQueryObserver,
  createSequelizeLibrary,
} from "@fjell/lib-sequelize";
import { discover, indexSql, Optimizer } from "@fjell/optimizer";
import { DataTypes, Sequelize } from "sequelize";

const url = new URL(process.env.FJELL_OPTIMIZER_PG);
assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.search, "");
const scope = Symbol();
const schema = `fjell_observe_${randomUUID().replaceAll("-", "")}`;
const connections = [];
const options = { logging: false, pool: { max: 2, min: 0 } };
async function fixture(tableName) {
  const db = new Sequelize(url.href, options);
  connections.push(db);
  const model = db.define(
    "entry",
    {
      id: { type: DataTypes.INTEGER, primaryKey: true },
      teamId: { type: DataTypes.INTEGER, allowNull: false },
      score: DataTypes.INTEGER,
      label: DataTypes.STRING,
    },
    { schema, tableName },
  );
  const { operations } = createSequelizeLibrary(
    createRegistry(),
    createCoordinate(["entry", "team"]),
    [model],
    createOptions(),
  );
  await model.sync();
  const timestamp = new Date("2024-01-01T00:00:00Z");
  await model.bulkCreate(
    Array.from({ length: 512 }, (_, id) => ({
      id,
      teamId: id % 16,
      score: id,
      label: `synthetic-${id}`,
      createdAt: timestamp,
      updatedAt: timestamp,
    })),
  );
  const read = (teamId) =>
    operations.all(
      {
        compoundCondition: {
          compoundType: "AND",
          conditions: [{ column: "score", operator: ">=", value: 0 }],
        },
        orderBy: [{ field: "score", direction: "desc" }],
      },
      [{ kt: "team", lk: teamId }],
      { limit: 4, offset: 1 },
    );
  return { db, model, read };
}
const admin = new Sequelize(url.href, options);
try {
  await admin.createSchema(schema);
  try {
    const source = await fixture("source");
    const observer = createQueryObserver({ scope, models: [source.model] });
    for (let i = 0; i < 8; i++) await observer.run(scope, () => source.read(i));
    const events = observer.snapshot().events;
    observer.stop();
    const catalog = { model: "entry", fields: Object.keys(source.model.getAttributes()) };
    const policy = {
      minReads: 8,
      minHoldout: 8,
      minBenefit: 0.2,
      hysteresis: 0.1,
      cooldown: 2,
      retireAfter: 2,
      maxTailRatio: 2,
      maxTailMs: 100,
      maxLockMs: 1000,
      maxLagMs: 0,
      maxBytes: 2 ** 20,
      maxTrials: 2,
      horizon: 1000,
      storageMsPerMiB: 1,
      egressMsPerMiB: 0,
    };
    const { plans } = discover(catalog, events, policy.minReads);
    assert.deepEqual(plans[1].keys, [
      { field: "teamId", direction: "ASC" },
      { field: "score", direction: "DESC" },
    ]);
    let comparisons = 0;
    const optimizer = new Optimizer({ scope, catalog, policy });
    const trace = await optimizer.step(scope, 1, events, {
      scope,
      isolated: true,
      readOnly: true,
      supports: ["narrow", "covering"],
      async run(plan, compare) {
        const table = plan.kind;
        const variant = await fixture(table);
        const fields = Object.fromEntries(catalog.fields.map((f) => [f, f]));
        const index = `trial_${table}`;
        const start = performance.now();
        await variant.db.query(indexSql({ schema, table, fields }, index, plan));
        const buildMs = performance.now() - start;
        const [[{ bytes }]] = await variant.db.query(
          "SELECT pg_relation_size($1::regclass) AS bytes",
          { bind: [`${schema}.${index}`] },
        );
        for (let i = 8; i < 16; i++) {
          async function measure(reader) {
            const tick = performance.now();
            const { items, metadata } = await reader.read(i);
            const ms = performance.now() - tick;
            const records = JSON.parse(JSON.stringify(items));
            return {
              ms,
              answer: {
                scope,
                binding: `host/1:entry/${i}`,
                revision: { version: 1, total: metadata.total },
                records,
                cursor: null,
              },
            };
          }
          compare({
            request: i + 1,
            original: await measure(source),
            candidate: await measure(variant),
          });
          comparisons++;
        }
        return {
          estimateMs: events.reduce((a, e) => a + e.latencyMs, 0) / events.length,
          buildMs,
          storageBytes: Number(bytes),
          lockMs: buildMs,
          lagMs: 0,
          writeMs: 0,
          invalidationMs: 0,
          egressBytes: 0,
        };
      },
    });
    assert.notEqual(trace.action, "abort", JSON.stringify(trace));
    assert.equal(comparisons, 16);
    assert.equal(trace.generation, 0);
    assert.doesNotMatch(JSON.stringify(trace), /synthetic-|teamId|postgres:/);
    console.log(JSON.stringify({ observations: events.length, comparisons, trace }));
  } finally {
    await Promise.all(connections.map((db) => db.close()));
    await admin.dropSchema(schema);
  }
} finally {
  await admin.close();
}
