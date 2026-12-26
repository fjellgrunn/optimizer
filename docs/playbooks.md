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

The ledger reserves each attempted change by recording `attemptEpoch` in a separate, fenced transaction before DDL. The successful DDL transaction clears that reservation and advances the generation. Rejection, lost acknowledgment or interruption before commit preserves the attempt epoch, including generation zero. On restart, pass an epoch greater than both the recorded physical change and attempt. A rejection at epoch 8 with cooldown 5 cannot retry until epoch 13. A new window is required for each retry. The controller rate-limits retries, including new adoption after retirement. It leaves the lifetime attempt limit to the operator. The benchmark observes at most one additional cooldown period. Use the operator's own limit for any further experimentation.

## Stage an isolated PostgreSQL canary

The supplied adapter has been tested on PostgreSQL 16.16. It checks the actual server on every connection. It requires a primary with `wal_level=minimal`, `max_wal_senders=0`, `max_replication_slots=0` and `archive_mode=off`. A server in recovery or a default replication-capable installation is rejected before deployment. The lag limit belongs to the generic trial cost model. This adapter cannot verify the effect of a committed index change on replicas, so replicated rollouts are unsupported. Never remove recovery or replication protections from an existing server.

Use `npm run lab` for fresh disposable PostgreSQL 16 containers and the real negative check against stock settings. The source script [scripts/standalone.sh](https://github.com/fjellgrunn/optimizer/blob/f8a319201eb4326cedef8c402570b020c8bd0098/scripts/standalone.sh) pins the image digest, binds to loopback, checks readiness and cleans up. To use manually provisioned disposable servers, set `FJELL_OPTIMIZER_PG` to the standalone URL, then run `npm run coverage`. Set `FJELL_OPTIMIZER_REPLICATION_PG` to the default control URL and run `node tests/replication-disabled.mjs` for the negative test.

The adapter requires a normal, dedicated non-partitioned table in a dedicated schema. No other actor may write the ownership ledger. Run the returned migration SQL once as the schema owner. Inspect any existing ledger before migration. No names or credentials come from requests.

```ts
import { assertStandalone, migration, postgresCanary, Optimizer } from "@fjell/optimizer"

await assertStandalone(pool)
await pool.query(migration(schema))
const canary = postgresCanary({
  schema, table, fields, scope,
  authorize: "single-tenant-index-canary",
  verifiedOrder: true,
  connect: async () => {
    const client = await pool.connect()
    return { client, release: () => client.release() }
  },
  probe: readCanary,
  reference: readIndependentAuthority
})
const optimizer = new Optimizer({ scope, catalog, policy, mode: "canary", canary })
```

`fields` maps logical names to trusted physical columns. Each callback accepts a leased SQL client and an ordinal. Use schema-qualified, parameterized, read-only statements. Never return the client, start transactions, issue writes or call external services from a probe. Use an independent authoritative source for `reference` at the same revision cut. The benchmark uses a separate untouched index configuration for that role. An independent function wrapping the suspect read is insufficient.

The adapter takes a nonblocking exclusive table lock, verifies the generation and ownership, checks the old plan against the independent reference, makes the change inside the transaction, compares the new answer to that same reference and checks limits before commit. There is a maximum per-statement and per-probe timeout of five seconds, bounded further by the remaining lock budget. An idle-transaction timeout backs up the host deadline. Allow time for database cancellation and rollback. These limits cannot preempt synchronous code that blocks the event loop. Keep a separate abort path and health monitor for the canary. Never expose a table to traffic until the operator has checked parity, error rate, tail latency, standalone status and the durable generation.

## Abort, reverse and recover

1. Remove the canary from traffic on a mismatch, regression, unknown ownership or unverified acknowledgment. Route to an independently verified copy. Stop observation and further optimizer steps.
2. Reconnect with the same target and trusted mapping. Inspect `await canary.read()`. The ledger retains generation, last change epoch, unresolved attempt epoch, active and previous plan, table and index OIDs, index definition, name and creation stamp. A conflict requires inspection. Never drop a similarly named object by hand.
3. If the last committed plan must be reversed, supply the next monotonic operator epoch and the trusted recovery reference. Emergency recovery may reuse the latest attempted epoch. An older epoch is rejected. Every recovery must advance the last successfully committed epoch.

```ts
const expected = await canary.read()
if (expected.plan) {
  const receipt = await canary.recover({
    expected, next: expected.previous, epoch: recoveryEpoch, policy,
    active: () => operatorStillAuthorizesRecovery()
  })
  const restored = await canary.read()
  if (receipt.status !== "committed" ||
      restored.generation !== expected.generation + 1) {
    throw new Error("quarantine canary")
  }
}
```

4. On a failed replacement trial the controller explicitly verifies the incumbent against the independent reference. A failed or unavailable verification initiates recovery. If it cannot independently confirm the restoration, the controller stops and raises `RecoveryError`. Keep the target quarantined. A change failing the independent reference inside the PostgreSQL transaction also requires quarantine if recovery cannot be verified.
5. Recovery compares the proposed restoration against the independent reference, never the suspect plan. Absolute latency, lock, lag and storage limits still apply. An incumbent parity or regression failure stops the controller after recovery. A failed reversal raises `RecoveryError` in the controller. Keep the target quarantined, verify the authoritative read independently and reconcile the ledger before starting a new controller.
6. A failed uncommitted trial rolls back its DDL. Retention of an active index requires a complete independent comparison on a fresh session even after a lock miss or a partial reference outage. The controller requires a further independent verification for any reverted receipt with an active plan. A lost acknowledgment is resolved by reading the ledger before any retry. Retirement leaves a generation marker. To restore after retirement, use `canary.change` with the current head and previous plan, then verify the same checks. Do not delete the ledger as a shortcut. A new deployment must begin in dry-run.

The [adapter tests](https://github.com/fjellgrunn/optimizer/blob/f8a319201eb4326cedef8c402570b020c8bd0098/tests/adapter.pg.mjs) exercise rollback, independent recovery, lock deadlines, reconnect, concurrent corrections, conflicting controllers, lost acknowledgments and ownership tampering. The [relationship test](https://github.com/fjellgrunn/optimizer/blob/f8a319201eb4326cedef8c402570b020c8bd0098/tests/relationships.pg.mjs) checks one authorized lateral batch, including typed nested parents, duplicate owners, missing children and filtering before pagination.
