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

The corresponding PostgreSQL controls run in `@fjell/lib-postgresql` using `npm run lab:canary`. Only disposable standalone copies may accept a change. The control server must refuse one before any DDL.

For an installed package run `node node_modules/@fjell/optimizer/examples/demo.mjs`. The example should report a recommendation with generation zero. Verify the optional paired consumer separately using [agent/use.md](use.md).
