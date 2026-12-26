import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { check, type Discovery, finite, integer, type Plan } from "./discovery.js";

export type Policy = {
  minReads: number;
  minHoldout: number;
  minBenefit: number;
  hysteresis: number;
  cooldown: number;
  retireAfter: number;
  maxTailRatio: number;
  maxTailMs: number;
  maxLockMs: number;
  maxLagMs: number;
  maxBytes: number;
  maxTrials: number;
  horizon: number;
  storageMsPerMiB: number;
  egressMsPerMiB: number;
};

export function validate(p: Policy) {
  check(
    integer(p.minReads, 2, 4096) &&
      integer(p.minHoldout, 2, 256) &&
      finite(p.minBenefit) &&
      p.minBenefit > 0 &&
      p.minBenefit < 1 &&
      finite(p.hysteresis) &&
      p.minBenefit + p.hysteresis < 1 &&
      integer(p.cooldown, 1) &&
      integer(p.retireAfter, 2) &&
      finite(p.maxTailRatio) &&
      p.maxTailRatio >= 1 &&
      finite(p.maxTailMs) &&
      p.maxTailMs > 0 &&
      finite(p.maxLockMs) &&
      finite(p.maxLagMs) &&
      integer(p.maxBytes) &&
      integer(p.maxTrials, 1, 16) &&
      integer(p.horizon, 1, 10000000) &&
      finite(p.storageMsPerMiB) &&
      finite(p.egressMsPerMiB),
    "policy",
  );
}

/** The host supplies the binding (including policy, authorization, filters, schema,
 * order and freshness), complete revisions and ordered authorized output. */
export type Answer = {
  scope: symbol;
  binding: string;
  revision: unknown;
  records: readonly unknown[];
  cursor: string | null;
};
export type Measured = { answer: Answer; ms: number };
export type Pair = { request: number; original: Measured; candidate: Measured };
export type Costs = {
  estimateMs: number;
  buildMs: number;
  storageBytes: number;
  lockMs: number;
  lagMs: number;
  writeMs: number;
  invalidationMs: number;
  egressBytes: number;
};
export type Lab = {
  scope: symbol;
  isolated: true;
  readOnly: true;
  supports: readonly Plan["kind"][];
  run(plan: Plan, compare: (pair: Pair) => void, baseline: Plan | null): Promise<Costs>;
};
export type Latency = { mean: number; p50: number; p95: number; p99: number };
export type Measurement = Costs & {
  count: number;
  original: Latency;
  candidate: Latency;
  errorMs: number;
  originalCostMs: number;
  projectedCostMs: number;
  netBenefit: number;
};
export type Trial = {
  kind: Plan["kind"];
  status:
    | "eligible"
    | "unsupported"
    | "unsupported-canary"
    | "budget"
    | "holdout"
    | "parity"
    | "regression"
    | "storage"
    | "lock"
    | "lag"
    | "benefit"
    | "failed";
  measurement?: Measurement;
};

function portable(value: unknown, depth: number, budget: { remaining: number }): boolean {
  if (depth > 32 || --budget.remaining < 0) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "string") {
    budget.remaining -= value.length;
    return budget.remaining >= 0;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value))
    return (
      value.length <= budget.remaining &&
      Object.keys(value).length === value.length &&
      value.every((v) => portable(v, depth + 1, budget))
    );
  return (
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.entries(value).every(([k, v]) => {
      budget.remaining -= k.length;
      return budget.remaining >= 0 && portable(v, depth + 1, budget);
    })
  );
}

export function parity(scope: symbol, original: Answer, candidate: Answer): boolean {
  return (
    !!original &&
    original.scope === scope &&
    Object.keys(original).length === 5 &&
    typeof original.binding === "string" &&
    original.binding.length > 0 &&
    original.revision != null &&
    Array.isArray(original.records) &&
    (original.cursor === null || typeof original.cursor === "string") &&
    portable([original.binding, original.revision, original.records, original.cursor], 0, {
      remaining: 100000,
    }) &&
    isDeepStrictEqual(original, candidate)
  );
}

export function latency(times: number[]): Latency {
  check(Array.isArray(times) && times.length > 0 && Array.from(times).every(finite), "latency");
  times = [...times].sort((a, b) => a - b);
  const pct = (p: number) => times[Math.ceil(p * times.length) - 1] as number;
  return {
    mean: times.reduce((x, y) => x + y, 0) / times.length,
    p50: pct(0.5),
    p95: pct(0.95),
    p99: pct(0.99),
  };
}

export function regressed(policy: Policy, original: Latency, candidate: Latency): boolean {
  return (
    candidate.p99 > policy.maxTailMs ||
    candidate.p95 > original.p95 * policy.maxTailRatio ||
    candidate.p99 > original.p99 * policy.maxTailRatio
  );
}

/** Internal only. Each trial must use the same reference at every ordinal. */
function reference({ binding, revision, records, cursor }: Answer): string {
  const canonical = JSON.stringify([binding, revision, records, cursor], (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
  return createHash("sha256").update(canonical).digest("hex");
}

async function measure(
  lab: Lab,
  plan: Plan,
  baseline: Plan | null,
  window: Discovery,
  policy: Policy,
  requests: string[],
): Promise<Trial> {
  const { kind } = plan;
  const base: number[] = [],
    next: number[] = [],
    ids: string[] = [];
  let latest = window.latest;
  const trial: Trial = { kind, status: "failed" };
  let open = true;
  function compare({ request, original, candidate }: Pair) {
    check(open, "comparison closed");
    if (
      trial.status !== "failed" ||
      !integer(request) ||
      request <= latest ||
      ids.length >= 256 ||
      !finite(original.ms) ||
      !finite(candidate.ms)
    ) {
      trial.status = "holdout";
      throw new Error("invalid holdout");
    }
    if (!parity(lab.scope, original.answer, candidate.answer)) {
      trial.status = "parity";
      throw new Error("parity");
    }
    const fingerprint = `${request}-${reference(original.answer)}`;
    if (requests.length && requests[ids.length] !== fingerprint) {
      trial.status = "holdout";
      throw new Error("reference changed");
    }
    ids.push(fingerprint);
    latest = request;
    base.push(original.ms);
    next.push(candidate.ms);
  }
  try {
    const data = await lab.run(structuredClone(plan), compare, structuredClone(baseline));
    open = false;
    if (trial.status !== "failed") return trial;
    if (ids.length < policy.minHoldout || (requests.length && !isDeepStrictEqual(requests, ids)))
      return { kind, status: "holdout" };
    if (!requests.length) requests.push(...ids);
    const {
      estimateMs,
      buildMs,
      storageBytes,
      lockMs,
      lagMs,
      writeMs,
      invalidationMs,
      egressBytes,
    } = data;
    if (
      ![estimateMs, buildMs, lockMs, lagMs, writeMs, invalidationMs].every(finite) ||
      !integer(storageBytes) ||
      !integer(egressBytes)
    )
      return trial;
    const original = latency(base),
      candidate = latency(next);
    const originalCostMs = original.mean * policy.horizon;
    const projectedCostMs =
      candidate.mean * policy.horizon +
      buildMs +
      lockMs +
      lagMs +
      (((writeMs + invalidationMs) * window.writes) / window.reads) * policy.horizon +
      (storageBytes * policy.storageMsPerMiB +
        egressBytes * policy.egressMsPerMiB * policy.horizon) /
        1048576;
    if (!finite(originalCostMs) || originalCostMs === 0 || !finite(projectedCostMs)) return trial;
    trial.measurement = {
      count: ids.length,
      estimateMs,
      buildMs,
      storageBytes,
      lockMs,
      lagMs,
      writeMs,
      invalidationMs,
      egressBytes,
      original,
      candidate,
      errorMs: candidate.mean - estimateMs,
      originalCostMs,
      projectedCostMs,
      netBenefit: 0,
    };
    trial.status =
      storageBytes > policy.maxBytes
        ? "storage"
        : lockMs > policy.maxLockMs
          ? "lock"
          : lagMs > policy.maxLagMs
            ? "lag"
            : regressed(policy, original, candidate)
              ? "regression"
              : "eligible";
    return trial;
  } catch {
    return trial;
  } finally {
    open = false;
  }
}

/** The whole search, including failed trials, counts against every possible change. */
export async function evaluate(
  lab: Lab,
  plans: Plan[],
  baseline: Plan | null,
  window: Discovery,
  policy: Policy,
  canaryKinds: readonly Plan["kind"][] | undefined,
  active: () => boolean,
) {
  const start = performance.now();
  const trials: Trial[] = [],
    requests: string[] = [];
  let budget = policy.maxTrials;
  for (const plan of plans) {
    if (!active()) break;
    const { kind } = plan;
    if (!lab.supports.includes(kind)) trials.push({ kind, status: "unsupported" });
    else if (!budget) trials.push({ kind, status: "budget" });
    else {
      budget--;
      const result = await measure(lab, plan, baseline, window, policy, requests);
      trials.push(result);
      if (["parity", "failed", "holdout"].includes(result.status)) break;
    }
  }
  const explorationMs = performance.now() - start;
  let winner: Plan | null = null;
  let best = 0;
  for (const [i, trial] of trials.entries()) {
    const m = trial.measurement;
    if (!m) continue;
    m.projectedCostMs += explorationMs;
    m.netBenefit = 1 - m.projectedCostMs / m.originalCostMs;
    if (trial.status !== "eligible") continue;
    if (m.netBenefit < policy.minBenefit + (baseline ? policy.hysteresis : 0))
      trial.status = "benefit";
    else if (canaryKinds && !canaryKinds.includes(trial.kind)) trial.status = "unsupported-canary";
    else if (m.netBenefit > best) {
      best = m.netBenefit;
      winner = plans[i] as Plan;
    }
  }
  return { trials, explorationMs, winner };
}
