// Remove retired 0.1.0 PostgreSQL modules when building an existing checkout.
import { rm } from "node:fs/promises";
for (const suffix of ["js", "d.ts"]) {
  await rm(new URL("../dist/postgres." + suffix, import.meta.url), { force: true });
}
