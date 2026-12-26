# PostgreSQL replay and costs

Run `bash scripts/standalone.sh benchmark > benchmark.json` in the source checkout. Alternatively use `node examples/benchmark.mjs > benchmark.json` on a disposable standalone loopback PostgreSQL service using `FJELL_OPTIMIZER_PG`. See the [required server settings](playbooks.md). The benchmark creates and drops only its own random schemas. Its application, observations, copies and corrections are synthetic. No dashboard thresholds or production speed claims follow from these timings.

## Protocol

The build workload uses 96 builds × 3 platforms × 16 tests. Each row carries duration, suite, failure status, revision and a 1,536-byte synthetic log. Suite frequency is varied in the skewed case. A second workload selects eligible visible members from 64 teams with 96 members each. The comparison runs under two key layouts. The surrogate-key run replays 3,072 reads per high-demand phase. A shorter composite-key control replays 1,536 per phase. Differences between runs include both key layout and volume.

The workload starts with one read and trains on 32 slow-test reads. It issues two unrelated point reads, then switches to recent failures by test number. Empty windows exercise retirement. Each phase includes an update every 32 replayed reads. The team workload uses a single eligibility phase. Parameter selection reserves suites, test numbers and teams outside the training range. The benchmark uses the same query builder in all four arms, rotates execution order and checks every returned page against the unmodified application.

| Arm | Physical state |
| --- | --- |
| Application | Primary key and ordinary parameterized statements |
| Native | Same primary key, named statements with PostgreSQL choosing the plan |
| Hand | Covering indexes known before the first request |
| Adaptive | No secondary indexes at launch. One reversible slot, with isolated narrow, covering and projection trials |

Support is at least 12 reads. A plan must pass 24 chronological answer comparisons and save at least 20% of forecast cost. Replacement requires a further eight percentage points. The controller waits two epochs between changes and two windows without incumbent demand before retirement. Policy limits apply to all experiments, even when other traffic continues. Maximums are four experiments, 2 MiB additional storage, 500 ms under lock, 10 ms replica lag and a 25 ms p99 ceiling. The p95 and p99 ratios must each stay within 5× the reference. The workload uses a standalone server and local storage, so replica lag and network egress charges are zero. Projected storage uses two milliseconds per MiB and egress uses four per MiB. These are stated accounting assumptions.

The replay records wall-clock latency via the client, including the local driver and network. Estimated read cost scales the training mean by the ratio of PostgreSQL EXPLAIN costs. The trace records estimate error, measured paired distributions, incremental update and projection maintenance costs, search time and each rejection. The adaptive total includes observation construction, all optimizer steps and canary verification. Comparison totals add measured reads, writes, tuning and a peak storage charge. The hand arm includes physical build time and excludes human design effort. Synthetic dataset setup, result assertions and shared harness overhead are outside these totals.

For an independent end-to-end check, [the installed consumer](../examples/observer.mjs) uses ordinary Fjell reads and their real observed shapes. It checks every item, count, key, page and returned field for sixteen independent paired reads. The larger four-arm benchmark itself runs through the PostgreSQL driver. Its event builder describes the same shapes as its SQL.

## Release verification

[Full decision trace](results/pg16-release.json) · [Source f8a3192](https://github.com/fjellgrunn/optimizer/tree/f8a319201eb4326cedef8c402570b020c8bd0098) · PostgreSQL 16.16 · Node 24.22.3

These are single-run milliseconds rounded to the nearest millisecond on an isolated standalone database. Tuning is already included in the adaptive total.

| Workload | Application | Native | Hand | Adaptive | Tuning |
| --- | ---: | ---: | ---: | ---: | ---: |
| Uniform builds, surrogate | 6,918 | 6,313 | 3,642 | 4,707 | 1,295 |
| Skewed builds, surrogate | 5,790 | 5,295 | 3,193 | 5,216 | 904 |
| Teams, surrogate | 3,501 | 3,407 | 1,700 | 2,174 | 541 |
| Uniform builds, composite | 2,541 | 2,084 | 1,637 | 2,230 | 601 |

On uniform surrogate keys, the controller abstained after one read, adopted an index, retained it through unrelated reads, replaced it when demand shifted and retired it when traffic ceased. The adaptive arm saved 2,211 ms against the unchanged application and 1,606 ms against native prepared statements. Hand tuning beat adaptive by 1,065 ms.

All workloads finished with zero optimizer-owned index bytes. The skew and composite workloads skipped replacement. Skew retired on the switch after two windows without incumbent demand. Composite retained the incumbent at the switch, then retired it during the next idle window. Native prepared statements were 146 ms faster than adaptive on composite keys. Hand tuning won every comparison. The results include searching for plans that were never deployed.

## Controls and negative outcomes

Early composite-key trials showed that the database can serve recent failures cheaply through an existing key. The optimizer rejected replacement despite recurring demand. One subsequent trial failed its post-retirement assertion when an owned index remained. That attempt produced no usable timing trace. The harness now records remaining bytes and every outcome before checking the retirement invariant. The unrelated point read follows the actual primary key of each layout. All ephemeral test schemas are cleaned up in a finally block.

The controller and verifier tests require the safety properties independently of these timings. Runtime noise can cause a different eligible winner, abstention or an aborted canary. Keep the whole JSON result and investigate any nonzero remaining bytes. A successful process exit alone does not establish a performance win.

## Regression evidence

[The recorded regression](results/pg16-regression.json) ran on PostgreSQL 16.16 at [b0970c8](https://github.com/fjellgrunn/optimizer/tree/b0970c8de0fe1510cf197e6d33200d0758fb9289). A slow canary caused an abort on retirement in the uniform surrogate run. PostgreSQL rolled back the drop. The adapter checked the original ownership generation and answers on another session. The benchmark failed its zero-storage assertion with 270,336 bytes still registered at the end of the initial idle period. Its temporary schema was removed. The skew workload also aborted the first adoption. In that run the adaptive total was 21,005 ms, 819 ms slower than native prepared statements.

The subsequent revision records each failed action, checks the held index and full answer, enforces a cooldown and observes at most two additional idle windows for a deferred retirement. It reapplies all original gates and still fails if any owned bytes remain. A separate PostgreSQL regression test injects a slow retirement probe. It requires an aborted transaction, the same head through cooldown, then a successful later retirement. Every rejected attempt counts towards total tuning cost.

## Earlier verification run

[Full decision trace](results/pg16-verification.json) · [Source 77a1036](https://github.com/fjellgrunn/optimizer/tree/77a1036d216cb90d0278f7c3e2957462f89f3380) · PostgreSQL 16.16 · Node 24.22.3

Each figure is a single-run total in milliseconds, rounded to the nearest millisecond. The tuning column is already included in the adaptive total.

| Workload | Application | Native | Hand | Adaptive | Tuning |
| --- | ---: | ---: | ---: | ---: | ---: |
| Uniform builds, surrogate | 7,624 | 6,904 | 4,408 | 5,022 | 925 |
| Skewed builds, surrogate | 6,068 | 5,713 | 3,418 | 3,847 | 692 |
| Teams, surrogate | 3,576 | 3,451 | 1,656 | 2,045 | 432 |
| Uniform builds, composite | 2,372 | 1,972 | 1,648 | 2,282 | 625 |

Both surrogate build distributions abstained, adopted, retained, replaced, retained and retired. The team workload adopted and retired a narrow index. The composite-key control kept the incumbent on the workload shift because no replacement met the net gain threshold. It cost 310 ms more than native behavior. Hand tuning had the lowest total on every workload. All four finished with zero optimizer-owned index bytes. The follow-up branch was exercised by the injected regression test. It was unnecessary in this measured run.

## Standalone controls

Two repeats used the standalone server checks and independent live reference probes from [624ef0a](https://github.com/fjellgrunn/optimizer/tree/624ef0a35cd5227ccc87c3951dc0837204ffac61). Both finished with zero owned bytes. The standalone configuration disabled replication senders, replication slots and archiving, with minimal WAL.

- [Loaded run](results/pg16-standalone-loaded.json). An unrelated local build and another source verification shared the host. The skewed workload rejected a replacement during its canary, kept the verified index through cooldown and later retired it. The uniform and composite workloads rejected the replacement on cost and retired the old plan. Hand tuning won on every workload. Native prepared statements beat adaptive by 164 ms on composite keys.
- [Quiet repeat](results/pg16-standalone-quiet.json). The uniform surrogate workload adopted and replaced a plan. Its total was 4,381 ms against 6,814 for the original application, 6,399 native and 3,770 hand-tuned. The composite workload lost 33 ms to the application and 356 ms to native. Skew and composite retired their earlier plans without replacement.

These runs predate the additional complete verification on rejected changes, conservative leading-key demand checks and post-retirement cooldown. They remain available to show variability and negative outcomes.
