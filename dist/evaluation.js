import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { check, finite, integer } from "./discovery.js";
export function validate(p) {
    check(integer(p.minReads, 2, 4096) &&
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
        finite(p.egressMsPerMiB), "policy");
}
function portable(value, depth, budget) {
    if (depth > 32 || --budget.remaining < 0)
        return false;
    if (value === null || typeof value === "boolean")
        return true;
    if (typeof value === "string") {
        budget.remaining -= value.length;
        return budget.remaining >= 0;
    }
    if (typeof value === "number")
        return Number.isFinite(value);
    if (Array.isArray(value))
        return (value.length <= budget.remaining &&
            Object.keys(value).length === value.length &&
            value.every((v) => portable(v, depth + 1, budget)));
    return (typeof value === "object" &&
        Object.getPrototypeOf(value) === Object.prototype &&
        Object.entries(value).every(([k, v]) => {
            budget.remaining -= k.length;
            return budget.remaining >= 0 && portable(v, depth + 1, budget);
        }));
}
export function parity(scope, original, candidate) {
    return (!!original &&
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
        isDeepStrictEqual(original, candidate));
}
export function latency(times) {
    check(Array.isArray(times) && times.length > 0 && Array.from(times).every(finite), "latency");
    times = [...times].sort((a, b) => a - b);
    const pct = (p) => times[Math.ceil(p * times.length) - 1];
    return {
        mean: times.reduce((x, y) => x + y, 0) / times.length,
        p50: pct(0.5),
        p95: pct(0.95),
        p99: pct(0.99),
    };
}
export function regressed(policy, original, candidate) {
    return (candidate.p99 > policy.maxTailMs ||
        candidate.p95 > original.p95 * policy.maxTailRatio ||
        candidate.p99 > original.p99 * policy.maxTailRatio);
}
/** Internal only. Each trial must use the same reference at every ordinal. */
function reference({ binding, revision, records, cursor }) {
    const canonical = JSON.stringify([binding, revision, records, cursor], (_key, value) => value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]))
        : value);
    return createHash("sha256").update(canonical).digest("hex");
}
async function measure(lab, plan, baseline, window, policy, requests) {
    const { kind } = plan;
    const base = [], next = [], ids = [];
    let latest = window.latest;
    const trial = { kind, status: "failed" };
    let open = true;
    function compare({ request, original, candidate }) {
        check(open, "comparison closed");
        if (trial.status !== "failed" ||
            !integer(request) ||
            request <= latest ||
            ids.length >= 256 ||
            !finite(original.ms) ||
            !finite(candidate.ms)) {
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
        if (trial.status !== "failed")
            return trial;
        if (ids.length < policy.minHoldout || (requests.length && !isDeepStrictEqual(requests, ids)))
            return { kind, status: "holdout" };
        if (!requests.length)
            requests.push(...ids);
        const { estimateMs, buildMs, storageBytes, lockMs, lagMs, writeMs, invalidationMs, egressBytes, } = data;
        if (![estimateMs, buildMs, lockMs, lagMs, writeMs, invalidationMs].every(finite) ||
            !integer(storageBytes) ||
            !integer(egressBytes))
            return trial;
        const original = latency(base), candidate = latency(next);
        const originalCostMs = original.mean * policy.horizon;
        const projectedCostMs = candidate.mean * policy.horizon +
            buildMs +
            lockMs +
            lagMs +
            (((writeMs + invalidationMs) * window.writes) / window.reads) * policy.horizon +
            (storageBytes * policy.storageMsPerMiB +
                egressBytes * policy.egressMsPerMiB * policy.horizon) /
                1048576;
        if (!finite(originalCostMs) || originalCostMs === 0 || !finite(projectedCostMs))
            return trial;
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
    }
    catch {
        return trial;
    }
    finally {
        open = false;
    }
}
/** The whole search, including failed trials, counts against every possible change. */
export async function evaluate(lab, plans, baseline, window, policy, canaryKinds, active) {
    const start = performance.now();
    const trials = [], requests = [];
    let budget = policy.maxTrials;
    for (const plan of plans) {
        if (!active())
            break;
        const { kind } = plan;
        if (!lab.supports.includes(kind))
            trials.push({ kind, status: "unsupported" });
        else if (!budget)
            trials.push({ kind, status: "budget" });
        else {
            budget--;
            const result = await measure(lab, plan, baseline, window, policy, requests);
            trials.push(result);
            if (["parity", "failed", "holdout"].includes(result.status))
                break;
        }
    }
    const explorationMs = performance.now() - start;
    let winner = null;
    let best = 0;
    for (const [i, trial] of trials.entries()) {
        const m = trial.measurement;
        if (!m)
            continue;
        m.projectedCostMs += explorationMs;
        m.netBenefit = 1 - m.projectedCostMs / m.originalCostMs;
        if (trial.status !== "eligible")
            continue;
        if (m.netBenefit < policy.minBenefit + (baseline ? policy.hysteresis : 0))
            trial.status = "benefit";
        else if (canaryKinds && !canaryKinds.includes(trial.kind))
            trial.status = "unsupported-canary";
        else if (m.netBenefit > best) {
            best = m.netBenefit;
            winner = plans[i];
        }
    }
    return { trials, explorationMs, winner };
}
