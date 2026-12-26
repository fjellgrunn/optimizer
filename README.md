# Fjell Optimizer · TypeScript

A physical plan must earn its place. Test an index on a disposable copy, compare ordered answers at the same authorized cut, charge the search to the proposed change and leave the application query intact.

**Source distribution 0.1.0** · [Operator playbook](docs/playbooks.md) · [Benchmark](docs/benchmark.md) · [Agent guide](AGENTS.md) · [Public declarations](dist/index.d.ts)

## First check

Use a reviewed commit of this repository, Node.js 22.14+ or 24 and npm. The isolated lab also needs Docker and Bash. The package is private to the source distribution. From a clean checkout run

```sh
npm ci
npm run lint
npm test
npm run example
npm run lab
npm pack --dry-run
```

[The executable example](examples/demo.mjs) abstains after one event, makes a dry-run recommendation after repeated reads, and verifies generation zero. Its timings are synthetic. For actual driver timings see [the PostgreSQL benchmark](examples/benchmark.mjs). For a clean installed consumer, install a reviewed source archive with the Git commit pinned in your lockfile.

```sh
revision="$(git rev-parse HEAD)"
npm install "https://codeload.github.com/fjellgrunn/optimizer/tar.gz/$revision" --prefix /path/to/consumer
```

## Connect an observer

A server owns one private symbol, observer and optimizer per tenant, visibility policy, schema and model. Pass the same scope to each. A valid symbol alone cannot grant access to a record. The host authenticates and authorizes first.

```ts
import { Optimizer } from "@fjell/optimizer"

const optimizer = new Optimizer({ scope, catalog, policy })
const answer = await observer.run(scope, originalBusinessQuery)
const trace = await optimizer.step(scope, epoch, observer.snapshot().events, isolatedLab)
```

The example illustrates the boundary. In a service, return the business answer immediately and study **disjoint** observation windows off the request path. Avoid reusing an entire rolling snapshot. The host supplies an isolated lab and separate authorized holdouts. Observations deliberately omit customer parameters. Never reconstruct them from telemetry. See [the installed Fjell consumer](examples/observer.mjs) and [integration steps](agent/use.md).

| Facility | TypeScript 0.1.0 | Deployment boundary |
| --- | --- | --- |
| Discovery | Native, narrow and covering indexes, shared field projections, batched child reads and alternate placement | Bounded recommendations from schema fields and read shapes |
| Evaluation | Paired chronological probes, cost and tail guards, cooldown, hysteresis and redacted traces | Default dry-run. Host owns the trusted reference, capabilities and measurements |
| PostgreSQL | Transactional index canary, replacement, retirement and verified reversal | Explicit opt-in on a standalone, single-tenant PostgreSQL 16 copy with a short lock budget |
| Projections and relationships | Isolated SQL replay examples | No automatic projection, batching or placement deployment |
| Python and Rust | No adapter in this component | No runtime support claim |

## Operational boundary

The bundled PostgreSQL adapter supports **standalone copies only**. It checks the server before any ownership or index operation. Default PostgreSQL configurations are rejected even with no replica connected. Use `npm run lab` to launch disposable loopback-only positive and negative controls, or `bash scripts/standalone.sh benchmark > benchmark.json` for a fresh workload replay. The script creates and removes its own containers. Never disable replication or archiving on an existing server to make this exercise pass.

Use a dedicated canary copy that the operator can remove from traffic. PostgreSQL indexes affect every reader of that table. Never enable this adapter on shared-tenant tables, customer databases or unverified list orders. A short exclusive lock is required during the test. The package has no background worker, scheduler, automatic activation or permission to change infrastructure.

Call `optimizer.stop()` and `observer.stop()` to end future work. An already committed index remains until explicitly reversed or retired. If `RecoveryError` occurs, quarantine the target immediately and route reads to the independently verified fallback. Follow the [migration and recovery procedure](docs/playbooks.md).
