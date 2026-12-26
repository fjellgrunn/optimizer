# Integrate a trusted read

Use the source revision pinned by the application. Install the reviewed tarball locally or use an immutable GitHub commit archive. Confirm the installed version, exports and six guide files. The package has no runtime dependency on a database driver.

Use a separate observer per trusted scope. Feed its completed events to `discover` or an optimizer in dry-run. Supply new ordered parameters on isolated synthetic copies through the lab. The observer does not retain them. A trial cannot authorize a principal, infer a unique key or establish replica health on its own.

The optional [consumer example](../examples/observer.mjs) uses the registry release `@fjell/lib-sequelize` 5.3.0 and the local source archive of `@fjell/optimizer` 0.1.0, `@fjell/lib` 5.0.4, Sequelize 6.37.8 and pg 8.23.1. Set `OPTIMIZER_TGZ` to the absolute path of the verified archive from `npm pack`. Run these commands in an empty consumer directory.

```sh
npm init -y
npm pkg set overrides.sequelize.uuid=11.1.1
npm install --save-exact @fjell/lib-sequelize@5.3.0 "$OPTIMIZER_TGZ" @fjell/lib@5.0.4 sequelize@6.37.8 pg@8.23.1
npm audit
node node_modules/@fjell/optimizer/examples/observer.mjs
```

Set `FJELL_OPTIMIZER_PG` to a disposable PostgreSQL URL on 127.0.0.1 with no query options. The example makes three synthetic tables in its own random schema, records eight ordinary Fjell reads and compares sixteen unseen-owner reads. The same business query runs against both candidate copies. The dry-run generation stays zero even if a recommendation is returned.

An example review request is “Check the first changed owner key. Require exact answer equality before looking at latency, and identify the first trial that must stop.”
