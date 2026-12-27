# Fjell Optimizer

`@fjell/optimizer` compares query plans using observed read patterns and an isolated copy of the data. It checks the result and its order, estimates the cost of building and using each plan, and rejects plans that exceed the latency limits.

The TypeScript library defaults to a dry run. `Optimizer.step` returns a trace. Call `proposal()` to inspect a recommendation. A recommendation leaves the application query and database unchanged. An application can explicitly supply a separate canary adapter. This package has no SQL implementation or driver dependency.

[QuickStart](https://getfjell.com/example-adaptive.html#plan) · [Source release 0.2.0](https://github.com/fjellgrunn/optimizer/releases/tag/v0.2.0) · [API](agent/api.md)

**Version 0.2.0** · [Operator playbook](docs/playbooks.md) · [Agent guide](AGENTS.md) · [Public declarations](dist/index.d.ts)

## Upgrade from 0.1.0

The controller, discovery, answer checks and plan types keep their original imports. Applications that run a PostgreSQL canary must install the matching `@fjell/lib-postgresql` archive and move their database-specific imports. Leave the current ownership table in place.

```js
import { Optimizer, native } from "@fjell/optimizer";
import { assertStandalone, indexSql, migration, postgresCanary } from "@fjell/lib-postgresql/canary";
```

The `Client`, `Target` and `PgOptions` types move to the same canary entry. The PostgreSQL component also supplies `/optimizer` for temporary index measurements and `/report` for offline validation. The Decisions package is optional for all three.

## First check

Use a reviewed commit of this repository, Node.js 22.14+ or 24 and npm. The package is private to the source distribution. From a clean checkout run

```sh
npm ci
npm run lint
npm test
npm run example
npm run coverage
npm pack --dry-run
```

[The executable example](examples/demo.mjs) abstains after one event, makes a dry-run recommendation after repeated reads, and verifies generation zero. Its timings are synthetic. The native PostgreSQL component includes an isolated benchmark. For a clean installed consumer, install the versioned release archive.

```sh
npm install --save-exact https://github.com/fjellgrunn/optimizer/releases/download/v0.2.0/fjell-optimizer-0.2.0.tgz
node node_modules/@fjell/optimizer/examples/demo.mjs
```

## Connect an observer

Create a separate observer and optimizer for each tenant, visibility policy, schema and model. Give the pair a private symbol. Pass the same scope to each. A valid symbol alone cannot grant access to a record. The host authenticates and authorizes first.

```ts
import { Optimizer } from "@fjell/optimizer"

const optimizer = new Optimizer({ scope, catalog, policy })
const answer = await observer.run(scope, originalBusinessQuery)
const trace = await optimizer.step(scope, epoch, observer.snapshot().events, isolatedLab)
```

Return the original result to the caller. Compare **nonoverlapping** batches of observations outside the request handler. Avoid reusing an entire rolling snapshot. The host supplies an isolated lab and separate authorized holdouts. Observations deliberately omit customer parameters. Never reconstruct them from telemetry. See [integration steps](agent/use.md).

| Facility | TypeScript 0.2.0 | Deployment boundary |
| --- | --- | --- |
| Discovery | Native, narrow and covering indexes, shared field projections, batched child reads and alternate placement | Bounded recommendations from schema fields and read shapes |
| Evaluation | Paired chronological probes, cost and tail guards, cooldown, hysteresis and redacted traces | Dry run by default. Host owns the trusted reference, capabilities and measurements |
| PostgreSQL | Separate `@fjell/lib-postgresql/canary` adapter | Explicit opt-in on a standalone, single-tenant PostgreSQL 16 or 17 copy with a short lock budget |
| Projections and relationships | Host-supplied isolated replays | No automatic projection, batching or placement deployment |
| Python and Rust | No adapter in this component | No runtime support claim |

## Operational boundary

The host supplies every adapter and its permissions. Keep ordinary application reads available. Stop the controller and route to the trusted fallback if any change cannot be confirmed. Read the database component’s recovery guide before granting an adapter permission to change a physical object.
