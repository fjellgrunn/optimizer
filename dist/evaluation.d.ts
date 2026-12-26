import { type Discovery, type Plan } from "./discovery.js";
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
export declare function validate(p: Policy): void;
/** The host supplies the binding (including policy, authorization, filters, schema,
 * order and freshness), complete revisions and ordered authorized output. */
export type Answer = {
    scope: symbol;
    binding: string;
    revision: unknown;
    records: readonly unknown[];
    cursor: string | null;
};
export type Measured = {
    answer: Answer;
    ms: number;
};
export type Pair = {
    request: number;
    original: Measured;
    candidate: Measured;
};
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
export type Latency = {
    mean: number;
    p50: number;
    p95: number;
    p99: number;
};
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
    status: "eligible" | "unsupported" | "unsupported-canary" | "budget" | "holdout" | "parity" | "regression" | "storage" | "lock" | "lag" | "benefit" | "failed";
    measurement?: Measurement;
};
export declare function parity(scope: symbol, original: Answer, candidate: Answer): boolean;
export declare function latency(times: number[]): Latency;
export declare function regressed(policy: Policy, original: Latency, candidate: Latency): boolean;
/** The whole search, including failed trials, counts against every possible change. */
export declare function evaluate(lab: Lab, plans: Plan[], baseline: Plan | null, window: Discovery, policy: Policy, canaryKinds: readonly Plan["kind"][] | undefined, active: () => boolean): Promise<{
    trials: Trial[];
    explorationMs: number;
    winner: Plan | null;
}>;
