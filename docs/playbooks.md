# Operator playbook

## Establish a reference

1. Keep the original application read available. Confirm its full typed identity, including numeric zero and every parent, field visibility, count, order, cursor and per-owner revisions. A stale or over-permissive reference invalidates the experiment.
2. Give one tenant and policy a private `Symbol()`, a dedicated observer and an optimizer. Recreate those objects when the schema, policy or tenant changes. Process each completed observation window once with an increasing epoch. The observer can complete concurrent reads out of order. Batch discovery only accepts adjacent entries with consecutive sequence numbers.
3. Supply a catalog of trusted logical field names and a non-null, unique field tuple. Every affected list read must have a deterministic total order. Fields fixed by equality and fields in the sort together must cover the tuple. Confirm the guarantee for readers outside the observation sample too.
4. Before any replay, set support and holdout minima, a forecast horizon, explicit costs and bounds. Start with the thresholds in [the example](../examples/demo.mjs) only for that synthetic workload. Include the cost of storage and egress in milliseconds per MiB, using the operator's own conversion.
5. Use a disposable isolated copy for each experiment. Only replay side-effect-free reads. The trusted host supplies parameters outside telemetry. Make the original and candidate see the same snapshot and the same authorized policy. Never use a model or the client's scope claims for authorization.

## Supply the lab

`Lab.run(plan, compare, baseline)` receives a candidate and the current plan, or null for native behavior. For each chronological holdout, call `compare` immediately with `{request,original,candidate}`. Each measurement contains `ms` and an answer with exactly five fields.

| Field | Contract |
| --- | --- |
| scope | Host-issued private symbol shared with this optimizer |
| binding | Nonempty trusted binding covering principal, permitted scope, full typed parents, view and schema, filters, order, policy, pagination, detail and revision requirements |
| revision | Authoritative non-null revision evidence for the requested cut |
| records | Complete ordered authorized payload. Include continuation and totals in the comparison when applicable |
| cursor | Exact string or null |

Return plain portable values. The comparator bounds nesting to 32 and uses a combined 100,000-unit budget for values, keys and string lengths. Use a distinct request number after all training requests, strictly increasing within a holdout. All candidates use the same ordered requests, bindings, revisions, pages and authorized records. Temporary SHA-256 fingerprints compare reference answers between trials and stay inside one evaluation. Comparison callbacks expire when the trial returns. No evidence payload appears in the trace.

Return the measured build time, storage bytes, lock time, replica lag, extra milliseconds per write, invalidation milliseconds per write, egress bytes per read and estimated milliseconds per read. An absent measurement invalidates the trial. A zero requires evidence, such as a standalone database with no replicas. The lab must separately enforce query timeouts, copy size, request size, callback concurrency, cancellation and audit policy. JavaScript callback declarations alone do not enforce isolation.

Read time times forecast volume gives the reference cost. The proposed cost adds all exploration time, build, locks, lag, incremental write and invalidation time at the observed write/read ratio, storage and egress to candidate read time times volume. Net benefit is one minus proposed cost divided by reference cost. Percentiles use nearest rank. Any parity error aborts the experiment. A failed capability or exceeded budget is reported. Replacement needs the minimum benefit plus hysteresis. The first matching plan of the incumbent's kind is rechecked when it still dominates demand. Otherwise the optimizer can evaluate a replacement. One slot holds at most one plan.

The demand counter tracks the incumbent separately from new proposals. A matching read resets its idle count even below the candidate threshold. A B-tree may serve a predicate on its leading field, or an order beginning with that field. Count these reads conservatively even when later columns differ. Unrelated hot reads can replace a plan if they establish a benefit. Otherwise the idle incumbent may retire while those reads continue. The counter is local. Restarting begins a new idle count, which can postpone retirement.

## Use a canary adapter

A host may supply a `Canary` with a durable generation, ownership checks and a way to reverse a physical change. Validate the current state against a separate reference before any replacement. An uncertain reply requires a fresh inspection. Stop the controller and use the trusted fallback when a safe recovery cannot be verified.

For PostgreSQL, install `@fjell/lib-postgresql` beside Optimizer. Read its `docs/playbooks.md` for the standalone server checks, ledger, generation fencing, cooldown and recovery commands.
