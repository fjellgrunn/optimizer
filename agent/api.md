# API map

The exact types ship in [dist/index.d.ts](../dist/index.d.ts). Their implementation and tests are in the corresponding source checkout.

| Entry | Use | Check |
| --- | --- | --- |
| `discover(catalog, events, minReads)` | Produce up to 16 alternatives plus native behavior. One bounded window holds at most 4,096 events | Changed keys share a shape. Writes interrupt batch recognition |
| `Optimizer.step(scope, epoch, events, lab)` | Evaluate chronological holdouts and emit an aggregate trace | Holdout IDs, bindings and original answers stay equal across trials |
| `proposal()`, `state()` | Get a server-side copy of the dry-run proposal or last verified head | Keep these objects separate from portable traces |
| `stop()` | Permanently stop future work on this controller | Committed objects remain under ledger ownership |
| `parity`, `latency` | Compare portable authorized answers and summarize milliseconds | Zero differs from a string and page order matters |
| `assertStandalone` | Check the actual PostgreSQL settings before migration or a canary | Refuse ordinary replication-capable servers |
| `migration`, `indexSql` | Generate reviewed SQL from constrained names | Neither function executes a statement |
| `postgresCanary` | Inspect, change or recover an owned physical index | Use a dedicated single-tenant copy with stable order and an independent trusted reference |
| `RecoveryError` | Detect a change or reversal that cannot be confirmed | Quarantine the target, route to the independent fallback and inspect the durable head |

The host must verify all affected reads have a total order and provide read-only probes. See [the operator guide](../docs/playbooks.md) for the exact answer contract and recovery sequence.
