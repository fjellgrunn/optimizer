# Verify an optimizer candidate

Use a clean Node.js 22.14+ or 24 checkout at the trusted revision. Inspect the manifest, dependency lock and scripts first.

```sh
npm ci
npm run lint
npm test
npm run example
npm audit
git diff --exit-code -- dist
npm pack --dry-run
```

Use Docker for two isolated PostgreSQL controls. One allows canaries and one has ordinary replication-capable settings. The second must reject the canary before DDL.

```sh
npm run lab
bash scripts/standalone.sh benchmark > benchmark.json
```

The benchmark can lose to a native or hand-built plan. Keep those results with the exact criteria, workload, distribution and source commit. Verify each rollback by reading the old answer and ownership generation. Exercise an interrupted acknowledgment, a competing writer, a callback deadline and an invalid independent reference. Check that a preexisting customer index survives.

For an installed package run `node node_modules/@fjell/optimizer/examples/demo.mjs`. The example should report a recommendation with generation zero. Verify the optional paired consumer separately using [agent/use.md](use.md).
