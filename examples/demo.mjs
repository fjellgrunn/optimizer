// Synthetic timings demonstrate policy arithmetic, not database performance.
import assert from "node:assert/strict";
import { Optimizer } from "@fjell/optimizer";

const scope = Symbol();
const catalog = { model: "entry", fields: ["id", "teamId", "duration", "revision", "log"] };
const policy = {
  minReads: 3,
  minHoldout: 4,
  minBenefit: 0.2,
  hysteresis: 0.1,
  cooldown: 2,
  retireAfter: 2,
  maxTailRatio: 1.2,
  maxTailMs: 50,
  maxLockMs: 100,
  maxLagMs: 5,
  maxBytes: 1048576,
  maxTrials: 2,
  horizon: 1000,
  storageMsPerMiB: 2,
  egressMsPerMiB: 10,
};
const optimizer = new Optimizer({ scope, catalog, policy });
const training = [1, 2, 3].map((request) => ({
  model: "entry",
  operation: "all",
  request,
  sequence: 1,
  latencyMs: 10,
  bytes: 56,
  cardinality: 1,
  total: 1,
  predicates: [{ field: "teamId", operator: "eq" }],
  projection: ["id", "duration", "revision"],
  order: [{ field: "duration", direction: "DESC" }],
  parents: ["team"],
  pagination: { limited: true, offset: false },
}));
const lab = {
  scope,
  isolated: true,
  readOnly: true,
  supports: ["narrow", "covering"],
  async run(plan, compare) {
    for (let request = 4; request <= 7; request++) {
      const answer = {
        scope,
        binding: `team/visible/v1/${request}`,
        revision: 1,
        records: [{ id: 0, duration: 8, revision: 1 }],
        cursor: null,
      };
      compare({
        request,
        original: { answer, ms: 10 },
        candidate: { answer, ms: plan.kind === "narrow" ? 3 : 4 },
      });
    }
    return {
      estimateMs: 2,
      buildMs: 10,
      storageBytes: 4096,
      lockMs: 1,
      lagMs: 0,
      writeMs: 0.1,
      invalidationMs: 0,
      egressBytes: 0,
    };
  },
};
const first = await optimizer.step(scope, 1, training.slice(0, 1), lab);
const repeated = await optimizer.step(scope, 2, training, lab);
assert.equal(first.action, "abstain");
assert.equal(repeated.action, "recommend");
assert.equal(optimizer.proposal().kind, "narrow");
assert.equal(optimizer.state().generation, 0);
console.log(JSON.stringify({ first, repeated }, null, 2));
