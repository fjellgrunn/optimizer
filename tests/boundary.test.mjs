import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import * as optimizer from "@fjell/optimizer";

test("the optimizer package contains no database-specific implementation", async () => {
  const here = new URL("../dist/", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}), []);
  assert.deepEqual(Object.keys(manifest.peerDependencies ?? {}), []);
  for (const name of ["postgresCanary", "migration", "indexSql", "assertStandalone"])
    assert.equal(name in optimizer, false);
  for (const name of await readdir(here)) {
    if (name.endsWith(".js")) {
      const source = await readFile(new URL(name, here), "utf8");
      assert.doesNotMatch(source, /pg_catalog|CREATE INDEX|fjell_plan_owners|postgresCanary/);
    }
  }
});

test("a storage adapter can use shared checks without the controller or a driver", async () => {
  const { check, names, integer, identifier, regressed, validate } = await import(
    "@fjell/optimizer/adapter"
  );
  assert.equal(identifier("id"), true);
  assert.equal(names(["id", "id"]), false);
  assert.equal(integer(1), true);
  assert.throws(() => check(false, "adapter input"), /adapter input/);
  assert.equal(typeof validate, "function");
  assert.equal(typeof regressed, "function");
});
