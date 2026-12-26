import { isDeepStrictEqual } from "node:util";
import {
  type Catalog,
  check,
  discover,
  finite,
  integer,
  type Observation,
  type Plan,
} from "./discovery.js";
import { evaluate, type Lab, type Policy, type Trial, validate } from "./evaluation.js";

export type Head = {
  attemptEpoch?: number;
  generation: number;
  epoch: number;
  plan: Plan | null;
  previous: Plan | null;
};
export const native = (): Head => ({ generation: 0, epoch: 0, plan: null, previous: null });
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
export type Action =
  "abstain" | "adopt" | "retain" | "replace" | "retire" | "rollback" | "abort" | "recommend";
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
export class RecoveryError extends Error {
  constructor(readonly trace: Trace) {
    super("recovery unverified");
    this.name = "RecoveryError";
  }
}

/** One slot for one trusted tenant, policy, schema and model. Never a process-wide cache. */
export class Optimizer {
  readonly #scope: symbol;
  readonly #catalog: Catalog;
  readonly #policy: Policy;
  readonly #canary: Canary | undefined;
  #head = native();
  #proposal: Plan | null = null;
  #initialized = false;
  #stopped: boolean;
  #busy = false;
  #idle = 0;
  #epoch = 0;

  constructor({ scope, catalog, policy, mode = "dry-run", canary }: Options) {
    check(
      typeof scope === "symbol" &&
        Symbol.keyFor(scope) === undefined &&
        ["dry-run", "off", "canary"].includes(mode),
    );
    check(
      mode !== "canary" ||
        (canary?.authorized === true &&
          canary.scope === scope &&
          typeof canary.recover === "function" &&
          typeof canary.verify === "function"),
      "authorization",
    );
    check(mode !== "canary" || catalog.unique !== undefined, "unique key");
    validate(policy);
    discover(catalog, [], policy.minReads);
    this.#catalog = structuredClone(catalog);
    this.#scope = scope;
    this.#policy = structuredClone(policy);
    this.#canary = mode === "canary" ? canary : undefined;
    this.#stopped = mode === "off";
  }

  /** Cooperative cancellation. This instance cannot be re-enabled. */
  stop() {
    this.#stopped = true;
    this.#proposal = null;
  }
  /** Server-only. Do not include column names in a portable decision trace. */
  proposal() {
    return structuredClone(this.#proposal);
  }
  state() {
    return structuredClone(this.#head);
  }

  async step(
    scope: symbol,
    epoch: number,
    events: readonly Observation[],
    lab: Lab,
  ): Promise<Trace> {
    check(scope === this.#scope, "scope");
    check(!this.#busy, "busy");
    check(integer(epoch, this.#epoch + 1), "stale");
    const trace: Trace = {
      epoch,
      generation: this.#head.generation,
      action: "abstain",
      reason: "disabled",
      current: this.#head.plan?.kind ?? "native",
      choice: "native",
      reads: 0,
      writes: 0,
      hotReads: 0,
      incumbentReads: 0,
      trials: [],
      explorationMs: 0,
    };
    this.#proposal = null;
    if (this.#stopped) return trace;
    check(lab.scope === scope && lab.readOnly === true && lab.isolated === true, "isolation");
    const replay: Lab = {
      scope: this.#scope,
      isolated: true,
      readOnly: true,
      supports: [...lab.supports],
      run: lab.run.bind(lab),
    };
    const policy = this.#policy;

    this.#busy = true;
    try {
      if (this.#canary) {
        check(
          this.#canary.scope === this.#scope && this.#canary.authorized === true,
          "authorization",
        );
        const loaded = structuredClone(await this.#canary.read());
        check(
          integer(loaded.epoch) &&
            (loaded.attemptEpoch === undefined || integer(loaded.attemptEpoch, loaded.epoch + 1)) &&
            integer(loaded.generation) &&
            [loaded.plan, loaded.previous].every(
              (p) =>
                p === null ||
                ["narrow", "covering", "batch", "projection", "placement"].includes(p.kind),
            ),
          "invalid state",
        );
        check(!this.#initialized || isDeepStrictEqual(this.#head, loaded), "conflict");
        check(epoch > (loaded.attemptEpoch ?? loaded.epoch), "stale");
        this.#head = structuredClone(loaded);
        this.#initialized = true;
      }
      this.#epoch = epoch;
      const head = this.#head,
        incumbent = head.plan;
      const window = discover(this.#catalog, events, policy.minReads, incumbent);
      trace.generation = head.generation;
      trace.current = trace.choice = incumbent?.kind ?? "native";
      trace.action = incumbent ? "retain" : "abstain";
      trace.reads = window.reads;
      trace.writes = window.writes;
      trace.hotReads = window.hotReads;
      const plans = window.plans.filter((p): p is Plan => p.kind !== "native");
      trace.incumbentReads = window.incumbentReads;
      this.#idle = !incumbent || window.incumbentReads ? 0 : this.#idle + 1;
      const expired = !!incumbent && this.#idle >= policy.retireAfter;

      if (this.#stopped) return trace;
      if (this.#canary && !window.stableOrder) {
        trace.reason = "unstable-order";
        if (incumbent) return await this.#restore(trace);
        return trace;
      }
      if (
        (incumbent && epoch - head.epoch < policy.cooldown) ||
        (head.attemptEpoch !== undefined && epoch - head.attemptEpoch < policy.cooldown)
      ) {
        trace.reason = "cooldown";
        return trace;
      }
      if (!plans.length) {
        trace.reason = "insufficient-support";
        if (expired) return await this.#apply(trace, null, "retire");
        return trace;
      }
      // Discovery orders shapes by total observed read time. Lower-volume old reads
      // must not suppress a new dominant plan of the same kind.
      const recheck =
        !!incumbent &&
        isDeepStrictEqual(
          plans.find((p) => p.kind === incumbent.kind),
          incumbent,
        );
      const result = await evaluate(
        replay,
        recheck ? [incumbent] : plans.filter((p) => !isDeepStrictEqual(p, incumbent)),
        recheck ? null : incumbent,
        window,
        policy,
        this.#canary?.supports,
        () => !this.#stopped,
      );
      trace.trials = result.trials;
      trace.explorationMs = result.explorationMs;
      if (this.#stopped) return trace;
      const failure = result.trials.find((t) => ["parity", "failed", "holdout"].includes(t.status));
      if (
        recheck &&
        result.trials.some(
          (t) =>
            ["parity", "regression", "storage", "lock", "lag"].includes(t.status) ||
            (t.measurement &&
              t.measurement.candidate.mean > t.measurement.original.mean * (1 + policy.hysteresis)),
        )
      ) {
        return await this.#restore(trace);
      }
      if (failure) {
        trace.action = "abort";
        trace.reason = failure.status;
        if (incumbent) return await this.#verifyOrRestore(trace);
      } else if (recheck) {
        trace.reason = "incumbent";
      } else if (result.winner) {
        return await this.#apply(trace, result.winner, incumbent ? "replace" : "adopt");
      } else if (expired) return await this.#apply(trace, null, "retire");
      else trace.reason = "no-safe-gain";
      return trace;
    } finally {
      this.#busy = false;
    }
  }

  async #verifyOrRestore(trace: Trace): Promise<Trace> {
    const adapter = this.#canary;
    try {
      check(adapter && adapter.scope === this.#scope && adapter.authorized === true);
      trace.incumbentVerified =
        (await adapter.verify(this.state(), structuredClone(this.#policy))) === true &&
        isDeepStrictEqual(await adapter.read(), this.#head);
    } catch {
      trace.incumbentVerified = false;
    }
    if (trace.incumbentVerified) return trace;
    return this.#restore(trace);
  }

  async #restore(trace: Trace): Promise<Trace> {
    try {
      const restored = await this.#apply(trace, this.#head.previous, "rollback");
      check(restored.action === "rollback");
      return restored;
    } catch {
      throw new RecoveryError({ ...trace, action: "abort", reason: "recovery-unverified" });
    } finally {
      this.stop();
    }
  }

  async #apply(trace: Trace, plan: Plan | null, action: Action): Promise<Trace> {
    trace.choice = plan?.kind ?? "native";
    const adapter = this.#canary;
    if (!adapter) {
      this.#proposal = structuredClone(plan);
      trace.action = "recommend";
      trace.reason = "dry-run";
      return trace;
    }
    if (plan && !adapter.supports.includes(plan.kind)) {
      trace.reason = "unsupported-canary";
      return trace;
    }
    const expected = this.#head;
    const change: Change = {
      expected: structuredClone(expected),
      epoch: trace.epoch,
      next: structuredClone(plan),
      policy: structuredClone(this.#policy),
      active: () => !this.#stopped,
    };
    try {
      check(adapter.scope === this.#scope && adapter.authorized === true, "authorization");
      const receipt = structuredClone(
        action === "rollback" ? await adapter.recover(change) : await adapter.change(change),
      );
      check(
        finite(receipt.elapsedMs) &&
          (receipt.status === "committed"
            ? receipt.reason === "verified"
            : receipt.status === "reverted" &&
              ["parity", "regression", "limit", "cancelled", "conflict"].includes(receipt.reason)),
        "receipt",
      );
      const committed = receipt.status === "committed";
      const next = committed
        ? { epoch: trace.epoch, generation: expected.generation + 1, plan, previous: expected.plan }
        : { ...expected, attemptEpoch: trace.epoch };
      const observed = structuredClone(await adapter.read());
      check(
        isDeepStrictEqual(next, observed) ||
          (!committed && receipt.reason === "cancelled" && isDeepStrictEqual(observed, expected)),
        "recovery unverified",
      );
      this.#head = observed;
      if (committed) this.#idle = 0;
      trace.receipt = {
        status: receipt.status,
        reason: receipt.reason,
        elapsedMs: receipt.elapsedMs,
      };
      trace.generation = next.generation;
      trace.action = committed ? action : "abort";
      trace.reason = receipt.reason;
      if (!committed && action !== "rollback" && expected.plan && receipt.reason === "parity")
        return await this.#verifyOrRestore(trace);
      return trace;
    } catch {
      this.stop();
      throw new RecoveryError({ ...trace, action: "abort", reason: "recovery-unverified" });
    }
  }
}
