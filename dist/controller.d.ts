import { type Catalog, type Observation, type Plan } from "./discovery.js";
import { type Lab, type Policy, type Trial } from "./evaluation.js";
export type Head = {
    attemptEpoch?: number;
    generation: number;
    epoch: number;
    plan: Plan | null;
    previous: Plan | null;
};
export declare const native: () => Head;
export type Change = {
    expected: Head;
    epoch: number;
    next: Plan | null;
    policy: Policy;
    active: () => boolean;
};
export type Receipt = {
    status: "committed" | "reverted";
    reason: "verified" | "parity" | "regression" | "limit" | "cancelled" | "conflict";
    elapsedMs: number;
};
export type Canary = {
    scope: symbol;
    authorized: true;
    supports: readonly Plan["kind"][];
    read(): Promise<Head>;
    verify(expected: Head, policy: Policy): Promise<boolean>;
    change(change: Change): Promise<Receipt>;
    /** Verify against an independent authorized reference, never against the suspect plan. */
    recover(change: Change): Promise<Receipt>;
};
export type Options = {
    scope: symbol;
    catalog: Catalog;
    policy: Policy;
    mode?: "dry-run" | "off" | "canary";
    canary?: Canary;
};
export type Action = "abstain" | "adopt" | "retain" | "replace" | "retire" | "rollback" | "abort" | "recommend";
export type Trace = {
    epoch: number;
    action: Action;
    reason: string;
    generation: number;
    reads: number;
    writes: number;
    hotReads: number;
    incumbentReads: number;
    incumbentVerified?: boolean;
    current: Plan["kind"] | "native";
    choice: Plan["kind"] | "native";
    trials: Trial[];
    explorationMs: number;
    receipt?: Receipt;
};
/** Route reads to the independently verified fallback and quarantine this target. */
export declare class RecoveryError extends Error {
    readonly trace: Trace;
    constructor(trace: Trace);
}
/** One slot for one trusted tenant, policy, schema and model. Never a process-wide cache. */
export declare class Optimizer {
    #private;
    constructor({ scope, catalog, policy, mode, canary }: Options);
    /** Cooperative cancellation. This instance cannot be re-enabled. */
    stop(): void;
    /** Server-only. Do not include column names in a portable decision trace. */
    proposal(): Plan | null;
    state(): Head;
    step(scope: symbol, epoch: number, events: readonly Observation[], lab: Lab): Promise<Trace>;
}
