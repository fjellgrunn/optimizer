/** Real paired reads. This capability is supplied by the host, never inferred from adjacency alone. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Optimizer } from "../dist/index.js";
import { local } from "../examples/local.mjs";

test("a partitioned eligibility batch preserves typed owner order, duplicates, gaps and paging after visibility", () =>
  local(async ({ pool, schema }) => {
    const db = await pool.connect();
    const relation = `${schema}.eligibility`;
    try {
      await db.query(
        `CREATE TABLE ${relation} (tenant int, owner jsonb, id int, visible boolean, score int, revision int)`,
      );
      const first = [0, "season"],
        second = ["0", "season"],
        nested = [0, "other"],
        missing = [2, "season"];
      for (const [tenant, key, id, visible, score] of [
        [1, first, 0, true, 2],
        [1, first, 1, true, 1],
        [1, first, 2, true, 0],
        [1, first, 3, false, 100],
        [1, second, 0, true, 1],
        [1, nested, 4, true, 5],
        [2, first, 99, true, 100],
        [2, missing, 199, true, 40],
      ])
        await db.query(`INSERT INTO ${relation} VALUES ($1,$2,$3,$4,$5,1)`, [
          tenant,
          JSON.stringify(key),
          id,
          visible,
          score,
        ]);
      await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const scope = Symbol(),
        tenant = 1;
      const owners = [first, second, missing, first, nested];
      const policy = {
        minReads: 4,
        minHoldout: 4,
        minBenefit: 0.2,
        hysteresis: 0.1,
        cooldown: 2,
        retireAfter: 2,
        maxTailRatio: 3,
        maxTailMs: 100,
        maxLockMs: 10,
        maxLagMs: 10,
        maxBytes: 0,
        maxTrials: 1,
        horizon: 1000,
        storageMsPerMiB: 0,
        egressMsPerMiB: 0,
      };
      const catalog = {
        model: "eligibility",
        fields: ["owner", "id", "score", "revision", "visible", "tenant"],
      };
      const events = owners.map((_, sequence) => ({
        operation: "all",
        model: catalog.model,
        request: 1,
        sequence,
        latencyMs: 1,
        cardinality: 2,
        total: 2,
        bytes: null,
        predicates: [{ field: "owner", operator: "eq" }],
        projection: ["owner", "id", "revision", "score"],
        parents: ["team", "season"],
        pagination: { limited: true, offset: true },
        order: [
          { field: "score", direction: "DESC" },
          { field: "id", direction: "ASC" },
        ],
      }));
      const step = new Optimizer({ scope, catalog, policy });
      const trace = await step.step(scope, 1, events, {
        scope,
        isolated: true,
        readOnly: true,
        supports: ["batch"],
        async run(plan, compare) {
          assert.deepEqual(plan, { kind: "batch", parents: ["team", "season"] });
          for (let offset = 0; offset < 4; offset++) {
            const measure = (records, start) => ({
              ms: performance.now() - start,
              answer: {
                scope,
                binding: JSON.stringify(["v1", tenant, "visible", owners, offset]),
                revision: 1,
                records,
                cursor: null,
              },
            });
            const start = performance.now(),
              singles = [];
            for (const key of owners) {
              const rows = (
                await db.query(
                  `SELECT owner,id,score,revision FROM ${relation}
       WHERE tenant=$1 AND owner=$2 AND visible ORDER BY score DESC,id LIMIT 2 OFFSET $3`,
                  [tenant, JSON.stringify(key), offset],
                )
              ).rows;
              singles.push(rows);
            }
            const original = measure(singles, start);
            const tick = performance.now();
            const rows = (
              await db.query(
                `SELECT p.slot::int, child.* FROM
       jsonb_array_elements($2::jsonb) WITH ORDINALITY p(key,slot)
       JOIN LATERAL (SELECT owner,id,score,revision FROM ${relation}
         WHERE tenant=$1 AND owner=p.key AND visible ORDER BY score DESC,id LIMIT 2 OFFSET $3
       ) child ON true ORDER BY p.slot,score DESC,id`,
                [tenant, JSON.stringify(owners), offset],
              )
            ).rows;
            const batch = owners.map(() => []);
            for (const { slot, ...row } of rows) batch[slot - 1].push(row);
            compare({ request: offset + 2, original, candidate: measure(batch, tick) });
            if (offset === 0) {
              assert.deepEqual(
                batch.map((list) => list.map((row) => row.id)),
                [[0, 1], [0], [], [0, 1], [4]],
              );
              assert.deepEqual(batch[1][0].owner, second);
            }
          }
          return {
            estimateMs: 1,
            buildMs: 0,
            storageBytes: 0,
            lockMs: 0,
            lagMs: 0,
            writeMs: 0,
            invalidationMs: 0,
            egressBytes: 0,
          };
        },
      });
      assert.notEqual(trace.action, "abort");
      assert.equal(trace.trials[0].measurement.count, 4);
      assert.equal(trace.generation, 0);
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  }));
