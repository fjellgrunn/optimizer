import assert from "node:assert/strict";
import { test } from "node:test";
import { discover, latency, Optimizer, parity } from "../dist/index.js";

const scope = Symbol();
const catalog = {
  unique: ["id"],
  model: "result",
  fields: ["team", "platform", "suite", "duration", "build", "id", "rev"],
};
const policy = {
  minReads: 3,
  minHoldout: 4,
  minBenefit: 0.2,
  hysteresis: 0.1,
  cooldown: 2,
  retireAfter: 2,
  maxTailRatio: 1.25,
  maxTailMs: 20,
  maxLockMs: 100,
  maxLagMs: 50,
  maxBytes: 1000000,
  maxTrials: 4,
  horizon: 1000,
  storageMsPerMiB: 1,
  egressMsPerMiB: 4,
};
function observation(request, changes = {}) {
  return {
    operation: "all",
    model: "result",
    predicates: [
      { field: "platform", operator: "eq" },
      { field: "suite", operator: "eq" },
    ],
    projection: ["id", "build", "duration", "rev"],
    order: [
      { field: "duration", direction: "DESC" },
      { field: "id", direction: "ASC" },
    ],
    parents: [],
    pagination: { limited: true, offset: false },
    request,
    sequence: 0,
    latencyMs: 8,
    bytes: 60,
    cardinality: 6,
    total: 6,
    ...changes,
  };
}
const training = [1, 2, 3].map((r) => observation(r));
const answer = {
  scope,
  binding: "authorized",
  revision: { linux: 2 },
  records: [
    { owner: [0, "0"], id: 0 },
    { owner: [0, "0"], id: 1 },
  ],
  cursor: null,
};
const costs = {
  estimateMs: 1.5,
  buildMs: 20,
  storageBytes: 2048,
  lockMs: 1,
  lagMs: 0,
  writeMs: 0.5,
  invalidationMs: 0,
  egressBytes: 0,
};
function lab(make = () => answer) {
  return {
    scope,
    readOnly: true,
    isolated: true,
    supports: ["narrow", "covering"],
    async run(plan, compare) {
      for (let r = 4; r <= 7; r++)
        compare({
          request: r,
          original: { answer, ms: 8 },
          candidate: { answer: make(plan), ms: 2 },
        });
      return costs;
    },
  };
}
test("narrow and covering plans come from repeated shapes, without values", () => {
  const { plans } = discover(catalog, training, policy.minReads);
  assert.deepEqual(plans[0], { kind: "native" });
  assert.deepEqual(plans[1], {
    kind: "narrow",
    keys: [
      { field: "platform", direction: "ASC" },
      { field: "suite", direction: "ASC" },
      { field: "duration", direction: "DESC" },
      { field: "id", direction: "ASC" },
    ],
    include: [],
  });
  assert.deepEqual(plans[2].include, ["build", "rev"]);
});
test("a numerically equal count cannot hide typed identity drift", async () => {
  const optimizer = new Optimizer({ scope, catalog, policy });
  const trace = await optimizer.step(
    scope,
    1,
    training,
    lab(() => ({ ...answer, records: [{ owner: [0, "0"], id: "0" }, answer.records[1]] })),
  );
  assert.equal(trace.action, "abort");
  assert.equal(trace.reason, "parity");
  assert.equal(optimizer.state().plan, null);
});
function scenario({
  requests = [4, 5, 6, 7],
  original = 8,
  candidate = 2,
  charge = {},
  output = answer,
} = {}) {
  return {
    ...lab(),
    async run(_plan, compare) {
      for (const request of requests)
        compare({
          request,
          original: { answer, ms: original },
          candidate: { answer: output, ms: candidate },
        });
      return { ...costs, ...charge };
    },
  };
}
function store() {
  let state = { generation: 0, epoch: 0, plan: null, previous: null };
  return {
    scope,
    authorized: true,
    supports: ["narrow", "covering"],
    async read() {
      return state;
    },
    async verify(expected) {
      return JSON.stringify(state) === JSON.stringify(expected);
    },
    async recover(change) {
      return this.change(change);
    },
    async change({ expected, epoch, next, active }) {
      assert.ok(active());
      assert.deepEqual(expected, state);
      state = { generation: state.generation + 1, epoch, plan: next, previous: state.plan };
      return { status: "committed", reason: "verified", elapsedMs: 3 };
    },
  };
}
const create = (canary = store(), overrides = {}) =>
  new Optimizer({ scope, catalog, policy, mode: "canary", canary, ...overrides });
const shifted = training.map((e) => ({
  ...e,
  predicates: [
    { field: "team", operator: "eq" },
    { field: "build", operator: "gte" },
  ],
}));
test("retains through noise, replaces with evidence, retires after cooling", async () => {
  const opt = create();
  const result = [];
  for (const [i, events] of [[training[0]], training, shifted, shifted, [], []].entries())
    result.push(await opt.step(scope, i + 1, events, lab()));
  assert.deepEqual(
    result.map((r) => r.action),
    ["abstain", "adopt", "retain", "replace", "retain", "retire"],
  );
  assert.equal(result[2].reason, "cooldown");
  assert.equal(result[3].generation, 2);
  assert.equal(opt.state().plan, null);
  assert.equal(opt.state().previous.keys[0].field, "team");
  assert.doesNotMatch(JSON.stringify(result), /platform|team|authorized|linux|owner/);
});
test("intrinsic limits, scope and operator capability fail closed", async () => {
  for (const invalid of [
    { minReads: 1 },
    { retireAfter: 1 },
    { minHoldout: 0 },
    { maxTrials: 17 },
    { maxTailRatio: 0.8 },
    { hysteresis: 1 },
    { minBenefit: 0 },
    { maxBytes: NaN },
    { horizon: Infinity },
    { cooldown: 0 },
  ])
    assert.throws(() => create(store(), { policy: { ...policy, ...invalid } }), /policy/);
  assert.throws(() => create({ scope, authorized: false }), /authorization/);
  assert.throws(() => create({ ...store(), scope: Symbol() }), /authorization/);
  const opt = create();
  await assert.rejects(() => opt.step(Symbol(), 1, training, lab()), /scope/);
  for (const bad of [{ scope: Symbol() }, { readOnly: false }, { isolated: false }])
    await assert.rejects(() => opt.step(scope, 1, training, { ...lab(), ...bad }), /isolation/);
  await opt.step(scope, 1, training, lab());
  await assert.rejects(() => opt.step(scope, 1, training, lab()), /stale/);
  const stopped = create(store(), { mode: "off" });
  assert.equal((await stopped.step(scope, 1, training, null)).reason, "disabled");
});
test("rejects malformed shape, bounds, operators and undeclared fields", () => {
  for (const patch of [
    { request: -1 },
    { projection: ["tenant"] },
    { projection: ["id", "id"] },
    { predicates: [{ field: "id", operator: "unsupported" }] },
    { operation: "raw" },
    { parents: ["."] },
    { order: [{ field: "id", direction: "desc" }] },
    { bytes: -1 },
    { cardinality: 0.5 },
    { latencyMs: Infinity },
  ])
    assert.throws(() => discover(catalog, [observation(1, patch)], 3));
  assert.throws(() => discover(catalog, Array(4097).fill(training[0]), 3));
  assert.throws(() => discover({ ...catalog, model: "x-y" }, training, 3));
  const only = discover(
    catalog,
    [observation(1, { model: "other" }), observation(2, { operation: "remove" })],
    3,
  );
  assert.deepEqual(only.plans, [{ kind: "native" }]);
  assert.equal(only.writes, 1);
  assert.equal(only.reads, 0);
});
test("repeated parent requests can be batched only across consecutive reads", () => {
  const traversals = [1, 2, 3].map((sequence) =>
    observation(1, { sequence, operation: "get", parents: ["team", "league"], bytes: null }),
  );
  const { plans } = discover(catalog, traversals, 3);
  assert.deepEqual(plans[1], { kind: "batch", parents: ["team", "league"] });
  assert.ok(plans.some((p) => p.kind === "projection"));
  assert.ok(plans.some((p) => p.kind === "placement"));
  const interleaved = traversals.flatMap((event) => [
    event,
    observation(1, { operation: "update" }),
  ]);
  assert.equal(
    discover(catalog, interleaved, 3).plans.some((p) => p.kind === "batch"),
    false,
  );
  const gaps = traversals.map((e) => ({ ...e, sequence: e.sequence * 2 }));
  assert.equal(
    discover(catalog, gaps, 3).plans.some((p) => p.kind === "batch"),
    false,
  );
});
test("rejects missing, reordered, hidden, stale, cross-tenant or malformed answers", async () => {
  for (const change of [
    { scope: Symbol() },
    { binding: "another-policy" },
    { cursor: "other" },
    { revision: { linux: 1 } },
    { records: answer.records.slice(1) },
    { records: [...answer.records].reverse() },
    { records: [...answer.records, { id: "hidden" }] },
    { records: [{ id: 0, owner: ["0", 0] }, answer.records[1]] },
  ]) {
    const trace = await create().step(
      scope,
      1,
      training,
      lab(() => ({ ...answer, ...change })),
    );
    assert.equal(trace.reason, "parity");
    assert.equal(trace.trials.length, 1);
  }
});
test("chronological holdouts cannot overlap training or drift across candidates", async () => {
  for (const requests of [
    [1, 4, 5, 6],
    [4, 5, 5, 7],
    [4, 5, 6],
    Array.from({ length: 257 }, (_, i) => i + 4),
  ]) {
    assert.equal(
      (await create().step(scope, 1, training, scenario({ requests }))).reason,
      "holdout",
    );
  }
  const shiftedSample = {
    ...lab(),
    run: (plan, compare) =>
      scenario({ requests: plan.kind === "narrow" ? [4, 5, 6, 7] : [5, 6, 7, 8] }).run(
        plan,
        compare,
      ),
  };
  assert.equal((await create().step(scope, 1, training, shiftedSample)).reason, "holdout");
});
test("minimum benefit includes build, lock, lag, maintenance, egress, storage, and all search costs", async () => {
  const events = [...training, observation(3, { operation: "create" })];
  const trace = await create().step(
    scope,
    1,
    events,
    scenario({ charge: { lagMs: 5, invalidationMs: 1, egressBytes: 512 } }),
  );
  const m = trace.trials[0].measurement;
  assert.equal(m.originalCostMs, 8000);
  assert.equal(
    m.projectedCostMs,
    2000 + 20 + 1 + 5 + 500 + (2048 + 512 * 4000) / 1048576 + trace.explorationMs,
  );
  assert.equal(m.errorMs, 0.5);
  assert.deepEqual(m.candidate, { mean: 2, p50: 2, p95: 2, p99: 2 });
  for (const [params, status] of [
    [{ charge: { storageBytes: 1000001 } }, "storage"],
    [{ charge: { lockMs: 101 } }, "lock"],
    [{ charge: { lagMs: 51 } }, "lag"],
    [{ candidate: 11 }, "regression"],
    [{ candidate: 7 }, "benefit"],
    [{ charge: { buildMs: 6000 } }, "benefit"],
    [{ charge: { writeMs: 16 } }, "benefit"],
    [{ charge: { egressBytes: 2097152 } }, "benefit"],
    [{ charge: { invalidationMs: NaN } }, "failed"],
    [{ original: 0 }, "failed"],
  ]) {
    const result = await create().step(scope, 1, events, scenario(params));
    assert.equal(result.trials[0].status, status);
    assert.equal(result.generation, 0);
  }
});
test("dry-run has no mutations, trial ceilings and unsupported canaries remain visible", async () => {
  const opt = new Optimizer({ scope, catalog, policy: { ...policy, maxTrials: 1 } });
  const report = await opt.step(scope, 1, training, lab());
  assert.equal(report.action, "recommend");
  assert.equal(opt.proposal().kind, "narrow");
  assert.deepEqual(
    report.trials.map((t) => t.status),
    ["eligible", "budget", "unsupported", "unsupported"],
  );
  assert.equal(opt.state().generation, 0);
  const denied = await create({ ...store(), supports: [] }).step(scope, 1, training, lab());
  assert.equal(denied.trials[0].status, "unsupported-canary");
  const unsupported = await create().step(scope, 1, training, { ...lab(), supports: [] });
  assert.equal(unsupported.reason, "no-safe-gain");
});
test("replacement must clear hysteresis; incumbent failures restore the previous plan", async () => {
  const opt = create();
  await opt.step(scope, 1, training, lab());
  assert.equal(
    (await opt.step(scope, 3, shifted, scenario({ candidate: 6 }))).reason,
    "no-safe-gain",
  );
  assert.equal((await opt.step(scope, 4, shifted, lab())).action, "replace");
  assert.equal((await opt.step(scope, 6, shifted, lab())).reason, "incumbent");
  const trace = await opt.step(scope, 7, shifted, scenario({ candidate: 15 }));
  assert.equal(trace.action, "rollback");
  assert.equal(opt.state().plan.keys[0].field, "platform");
});
test("stale controllers, lost acknowledgments and re-entrancy cannot silently corrupt state", async () => {
  const adapter = store(),
    initial = create(adapter);
  await initial.step(scope, 1, training, lab());
  await assert.rejects(() => create(adapter).step(scope, 1, training, lab()), /stale/);
  await create(adapter).step(scope, 3, shifted, lab());
  await assert.rejects(() => initial.step(scope, 4, training, lab()), /conflict/);
  await assert.rejects(
    () =>
      create({
        ...store(),
        async change() {
          return { status: "committed" };
        },
      }).step(scope, 1, training, lab()),
    /recovery unverified/,
  );
  const rejecting = store();
  rejecting.change = async ({ epoch }) => {
    const current = await rejecting.read();
    current.attemptEpoch = epoch;
    return { status: "reverted", reason: "parity", elapsedMs: 1 };
  };
  const rejected = await create(rejecting).step(scope, 1, training, lab());
  assert.equal(rejected.action, "abort");
  let release;
  const pause = new Promise((r) => {
    release = r;
  });
  const current = create();
  const trial = current.step(scope, 1, training, {
    ...lab(),
    async run(...args) {
      await pause;
      return lab().run(...args);
    },
  });
  await assert.rejects(() => current.step(scope, 2, training, lab()), /busy/);
  current.stop();
  release();
  assert.equal((await trial).reason, "disabled");
  assert.equal(current.state().plan, null);
});

test("invalid evidence cannot validate itself, including nonportable results and late callbacks", async () => {
  const cyclic = [];
  cyclic.push(cyclic);
  for (const patch of [
    { revision: undefined },
    { binding: "" },
    { records: [NaN] },
    { records: [new Date()] },
    { records: cyclic },
    { records: [undefined] },
    { cursor: 1 },
  ]) {
    const bad = { ...answer, ...patch };
    assert.equal(parity(scope, bad, bad), false);
  }
  const page = { ...answer, cursor: "continuation" };
  assert.ok(parity(scope, page, page));
  assert.throws(() => latency([]));
  const samples = [3, 1, 2];
  assert.equal(latency(samples).p50, 2);
  assert.deepEqual(samples, [3, 1, 2]);
  const ignored = {
    ...lab(),
    async run(plan, compare) {
      try {
        await scenario({ output: { ...answer, scope: Symbol() } }).run(plan, compare);
      } catch {}
      return costs;
    },
  };
  assert.equal((await create().step(scope, 1, training, ignored)).reason, "parity");
  assert.throws(() => create(store(), { scope: Symbol.for("not-private"), mode: "dry-run" }));
});
test("unsupported restoration stops the controller and declares recovery unresolved", async () => {
  const adapter = store(),
    opt = create(adapter);
  await opt.step(scope, 1, training, lab());
  const changed = await opt.step(scope, 3, shifted, { ...lab(), supports: ["covering"] });
  assert.equal(changed.choice, "covering");
  adapter.supports = ["covering"];
  await assert.rejects(
    () => opt.step(scope, 5, shifted, scenario({ candidate: 12 })),
    (e) => e.name === "RecoveryError" && e.trace.reason === "recovery-unverified",
  );
  assert.equal((await opt.step(scope, 6, shifted, lab())).reason, "disabled");
  assert.equal((await adapter.read()).generation, 2);
});
test("kill during a running trial prevents additional candidate work", async () => {
  const optimizer = create();
  let runs = 0;
  const monitor = {
    ...lab(),
    async run(plan, compare) {
      runs++;
      optimizer.stop();
      return lab().run(plan, compare);
    },
  };
  const trace = await optimizer.step(scope, 1, training, monitor);
  assert.equal(trace.reason, "disabled");
  assert.equal(runs, 1);
  assert.equal(optimizer.state().generation, 0);
});

test("equal ordinals cannot substitute different authorized reference results across plans", async () => {
  for (const difference of [
    { revision: { linux: 9 } },
    { binding: "other" },
    { records: [] },
    { cursor: "later" },
  ]) {
    const replay = {
      ...lab(),
      async run(plan, compare) {
        const selected = plan.kind === "narrow" ? answer : { ...answer, ...difference };
        for (const request of [4, 5, 6, 7])
          compare({
            request,
            original: { ms: 8, answer: selected },
            candidate: { ms: 2, answer: selected },
          });
        return costs;
      },
    };
    assert.equal((await create().step(scope, 1, training, replay)).reason, "holdout");
  }
});
test("scope changes, late callbacks and arbitrary receipt strings cannot affect a decision", async () => {
  const replay = {
    ...lab(),
    async run(_plan, compare) {
      this.scope = Symbol();
      const other = { ...answer, scope: this.scope };
      for (const request of [4, 5, 6, 7])
        compare({
          request,
          original: { answer: other, ms: 8 },
          candidate: { answer: other, ms: 2 },
        });
      return costs;
    },
  };
  assert.equal((await create().step(scope, 1, training, replay)).reason, "parity");
  let late;
  const monitor = {
    ...lab(),
    async run(plan, compare) {
      late = compare;
      return lab().run(plan, compare);
    },
  };
  const trace = await create().step(scope, 1, training, monitor);
  const before = JSON.stringify(trace);
  assert.throws(() => late({ request: 8 }), /comparison closed/);
  assert.equal(JSON.stringify(trace), before);
  const bad = create({
    ...store(),
    async change() {
      return { status: "reverted", reason: "secret-literal", elapsedMs: 0 };
    },
  });
  await assert.rejects(
    () => bad.step(scope, 1, training, lab()),
    (err) => err.name === "RecoveryError" && !JSON.stringify(err.trace).includes("secret-literal"),
  );
  assert.equal((await bad.step(scope, 2, training, lab())).reason, "disabled");
});
test("a newly dominant shape can replace a plan with residual demand", async () => {
  const opt = create();
  await opt.step(scope, 1, training, lab());
  const trace = await opt.step(
    scope,
    3,
    [...training, ...shifted.map((e) => ({ ...e, latencyMs: 50 }))],
    lab(),
  );
  assert.equal(trace.action, "replace");
  assert.equal(opt.state().plan.keys[0].field, "team");
});
test("list reads need deterministic total order before any canary, including tied page boundaries", async () => {
  assert.throws(
    () => create(store(), { catalog: { ...catalog, unique: undefined } }),
    /unique key/,
  );
  assert.throws(
    () => create(store(), { catalog: { ...catalog, unique: ["other"] } }),
    /unique key/,
  );
  const opt = create();
  const ties = training.map((e) => ({ ...e, order: e.order.slice(0, 1) }));
  const unordered = training.map((e) => ({ ...e, order: [] }));
  assert.equal((await opt.step(scope, 1, ties, lab())).reason, "unstable-order");
  assert.equal((await opt.step(scope, 2, unordered, lab())).reason, "unstable-order");
  assert.equal((await opt.step(scope, 3, training, lab())).action, "adopt");
  assert.equal((await opt.step(scope, 4, ties, lab())).action, "rollback");
  assert.equal((await opt.step(scope, 5, training, lab())).reason, "disabled");
  const uniqueEquality = unordered.map((e) => ({
    ...e,
    predicates: [{ field: "id", operator: "eq" }],
  }));
  assert.equal(discover(catalog, uniqueEquality, 3).stableOrder, true);
  assert.equal(discover({ ...catalog, unique: ["id", "team"] }, training, 3).stableOrder, false);
});

test("replacement parity failure independently verifies the incumbent or recovers and stops", async () => {
  for (const status of ["verified", "mismatch", "unavailable", "quarantine"]) {
    const canary = store();
    let checks = 0;
    canary.verify = async (expected) => {
      checks++;
      assert.equal(expected.generation, 1);
      if (status === "unavailable") throw new Error("source unavailable");
      return status === "verified";
    };
    if (status === "quarantine")
      canary.recover = async () => {
        throw new Error("authority unavailable");
      };
    const opt = create(canary);
    await opt.step(scope, 1, training, lab());
    const attempt = opt.step(
      scope,
      3,
      shifted,
      lab(() => ({ ...answer, revision: { linux: 9 } })),
    );
    if (status === "quarantine") {
      await assert.rejects(
        () => attempt,
        (err) => err.name === "RecoveryError" && err.trace.incumbentVerified === false,
      );
    } else {
      const trace = await attempt;
      assert.equal(trace.incumbentVerified, status === "verified");
      assert.equal(trace.action, status === "verified" ? "abort" : "rollback");
      assert.equal(opt.state().generation, status === "verified" ? 1 : 2);
    }
    assert.equal(checks, 1);
    if (status !== "verified")
      assert.equal((await opt.step(scope, 4, training, lab())).reason, "disabled");
  }
});
test("unrelated point traffic cannot keep the old index alive while a single matching read can", async () => {
  const opt = create();
  await opt.step(scope, 1, training, lab());
  const points = training.map((e) => ({
    ...e,
    operation: "get",
    predicates: [{ field: "id", operator: "eq" }],
    order: [],
  }));
  const slow = scenario({ candidate: 7.5 });
  assert.equal((await opt.step(scope, 2, points, slow)).incumbentReads, 0);
  const quiet = await opt.step(scope, 3, [...points, training[0]], slow);
  assert.equal(quiet.incumbentReads, 1);
  assert.equal(quiet.action, "retain");
  assert.equal((await opt.step(scope, 4, points, slow)).action, "retain");
  const retirement = await opt.step(scope, 5, points, slow);
  assert.equal(retirement.hotReads, 3);
  assert.equal(retirement.incumbentReads, 0);
  assert.equal(retirement.action, "retire");
});
test("a leading B-tree equality, range or order is still incumbent demand", async () => {
  const opt = create();
  const first = training.map((e) => ({
    ...e,
    predicates: [{ field: "rev", operator: "eq" }],
    order: [{ field: "id", direction: "ASC" }],
  }));
  await opt.step(scope, 1, first, lab());
  const noChange = scenario({ candidate: 7.9 });
  const onlyPrefix = first.map((e) => ({ ...e, operation: "get", order: [] }));
  for (const epoch of [2, 3, 4]) {
    const t = await opt.step(scope, epoch, onlyPrefix, noChange);
    assert.equal(t.action, "retain");
    assert.equal(t.incumbentReads, 3);
  }
  const plan = opt.state().plan;
  for (const change of [
    { predicates: [{ field: "rev", operator: "gte" }] },
    { predicates: [], order: [{ field: "rev", direction: "DESC" }] },
  ]) {
    assert.equal(discover(catalog, [observation(1, change)], 3, plan).incumbentReads, 1);
  }
});
test("a successfully retired slot stays cold until cooldown passes", async () => {
  const canary = store();
  const opt = create(canary);
  await opt.step(scope, 1, training, lab());
  await opt.step(scope, 2, [], lab());
  assert.equal((await opt.step(scope, 3, [], lab())).action, "retire");
  const resumed = create(canary);
  assert.equal((await resumed.step(scope, 4, training, lab())).reason, "cooldown");
  assert.equal((await resumed.step(scope, 5, training, lab())).action, "adopt");
});
test("a reverted conflict is never accepted as proof of a safe incumbent", async () => {
  const base = store();
  const opt = create(base);
  await opt.step(scope, 1, training, lab());
  const prior = await base.read();
  let checks = 0;
  base.verify = async () => {
    checks++;
    return false;
  };
  base.change = async ({ epoch }) => {
    prior.attemptEpoch = epoch;
    return { status: "reverted", reason: "conflict", elapsedMs: 2 };
  };
  base.recover = async () => {
    throw new Error("cannot recover");
  };
  await assert.rejects(
    () => opt.step(scope, 3, shifted, lab()),
    (err) => err.name === "RecoveryError" && err.trace.incumbentVerified === false,
  );
  assert.equal(checks, 1);
  assert.equal((await opt.step(scope, 4, training, lab())).reason, "disabled");
});
