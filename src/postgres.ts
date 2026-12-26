import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { type Canary, type Change, type Head, native, type Receipt } from "./controller.js";
import { check, type IndexPlan, identifier, integer, names, type Plan } from "./discovery.js";
import { type Answer, latency, parity, regressed, validate } from "./evaluation.js";

export type Client = {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};
export type Target = { schema: string; table: string; fields: Record<string, string> };
export type PgOptions = Target & {
  scope: symbol;
  authorize: "single-tenant-index-canary";
  /** All affected list readers have stable total order, including unobserved readers. */
  verifiedOrder: true;
  connect: () => Promise<{ client: Client; release: () => void | Promise<void> }>;
  probe: (client: Client, ordinal: number) => Promise<Answer>;
  /** Immutable authoritative reference independent of the suspect physical plan. */
  reference: (client: Client, ordinal: number) => Promise<Answer>;
};
const quote = (s: string) => {
  check(identifier(s), "identifier");
  return `"${s}"`;
};
const registry = (schema: string) => {
  check(!/^(public$|information_schema$|pg_)/i.test(schema), "dedicated schema required");
  return `${quote(schema)}."fjell_plan_owners"`;
};
const source = (target: Target) => `${quote(target.schema)}.${quote(target.table)}`;

/** Run once, as the dedicated owner, before authorizing any canary. */
export function migration(schema: string): string {
  return (
    "CREATE TABLE " +
    registry(schema) +
    ` (
    target name PRIMARY KEY,
    table_id oid NOT NULL,
    generation bigint NOT NULL CHECK (generation > 0),
    epoch bigint NOT NULL CHECK (epoch > 0),
    plan jsonb, previous jsonb,
    index_id oid, index_name name, definition text, stamp uuid,
    CHECK ((plan IS NULL AND index_id IS NULL AND index_name IS NULL AND definition IS NULL AND stamp IS NULL)
       OR (plan IS NOT NULL AND index_id IS NOT NULL AND index_name IS NOT NULL AND definition IS NOT NULL AND stamp IS NOT NULL))
  )`
  );
}

function definition(plan: Plan, target: Target): string {
  check(plan.kind === "narrow" || plan.kind === "covering", "unsupported plan");
  const { keys, include } = plan;
  check(
    Object.keys(plan).length === 3 &&
      Array.isArray(keys) &&
      keys.every((k) => Object.keys(k).length === 2),
    "unexpected plan data",
  );
  check(
    Array.isArray(keys) &&
      keys.length &&
      Array.isArray(include) &&
      (plan.kind === "narrow") === (include.length === 0) &&
      names([...keys.map((k) => k.field), ...include], 1, 32),
    "columns",
  );
  function column(field: string): string {
    check(Object.hasOwn(target.fields, field), "unknown column");
    return quote(target.fields[field] as string);
  }
  const order = keys.map(({ field, direction }) => {
    check(direction === "ASC" || direction === "DESC", "order");
    return `${column(field)} ${direction}`;
  });
  return (
    "(" +
    order.join(", ") +
    ")" +
    (include.length ? ` INCLUDE (${include.map(column).join(", ")})` : "")
  );
}

/** Same generator for a trial on a copy and for the canary. No free-form SQL in a plan. */
export function indexSql(target: Target, name: string, plan: IndexPlan): string {
  return `CREATE INDEX ${quote(name)} ON ${source(target)} ${definition(plan, target)}`;
}

async function inspect(db: Client, target: Target): Promise<{ head: Head; name: string | null }> {
  const {
    rows: [row],
  } = await db.query(
    `SELECT o.*, t.oid AS actual_table,
      i.relname AS actual_name, k.indrelid AS indexed_table, k.indisvalid AS valid,
      pg_get_indexdef(i.oid) AS actual_definition, obj_description(i.oid,'pg_class') AS actual_stamp
    FROM pg_class t JOIN pg_namespace n ON t.relnamespace=n.oid
    LEFT JOIN ${registry(target.schema)} o ON o.target=t.relname
    LEFT JOIN pg_class i ON i.oid=o.index_id
    LEFT JOIN pg_index k ON k.indexrelid=i.oid
    WHERE n.nspname=$1 AND t.relname=$2 AND t.relkind='r' AND NOT t.relispartition`,
    [target.schema, target.table],
  );
  check(row, "missing target");
  if (row.target === null) return { head: native(), name: null };
  const generation = Number(row.generation),
    epoch = Number(row.epoch);
  check(
    integer(generation, 1) && integer(epoch, 1) && row.actual_table === row.table_id,
    "ownership",
  );
  const { plan, previous } = row as { plan: Plan | null; previous: Plan | null };
  if (previous !== null) definition(previous, target);
  if (plan !== null) {
    definition(plan, target);
    check(
      row.indexed_table === row.table_id &&
        row.valid === true &&
        row.actual_name === row.index_name &&
        row.actual_stamp === `fjell-optimizer:${row.stamp}` &&
        row.actual_definition === row.definition &&
        /^fjell_opt_[a-f0-9]{32}$/.test(String(row.index_name)),
      "ownership",
    );
  }
  return { head: { generation, epoch, plan, previous }, name: row.index_name as string | null };
}

async function swap(client: Client, target: Target, change: Change, old: string | null) {
  const { expected, next, epoch } = change;
  if (old) await client.query(`DROP INDEX ${quote(target.schema)}.${quote(old)}`);
  let name = null,
    stamp = null;
  if (next) {
    stamp = randomUUID();
    name = `fjell_opt_${stamp.replaceAll("-", "")}`;
    await client.query(indexSql(target, name, next as IndexPlan));
    await client.query(
      "COMMENT ON INDEX " +
        quote(target.schema) +
        "." +
        quote(name) +
        " IS 'fjell-optimizer:" +
        stamp +
        "'",
    );
  }
  const ledger = registry(target.schema);
  await client.query(
    `INSERT INTO ${ledger} AS o
    (target,table_id,generation,epoch,plan,previous,index_id,index_name,definition,stamp)
    SELECT $1, $2::regclass::oid, $3,$4,$5,$6,i.oid,i.relname,pg_get_indexdef(i.oid),$7
    FROM (VALUES (to_regclass($8))) q(oid) LEFT JOIN pg_class i USING(oid)
    ON CONFLICT(target) DO UPDATE SET generation=EXCLUDED.generation,epoch=EXCLUDED.epoch,
      plan=EXCLUDED.plan,previous=EXCLUDED.previous,index_id=EXCLUDED.index_id,
      index_name=EXCLUDED.index_name,definition=EXCLUDED.definition,stamp=EXCLUDED.stamp
    WHERE o.generation=$9`,
    [
      target.table,
      source(target),
      expected.generation + 1,
      epoch,
      next,
      expected.plan,
      stamp,
      name ? `${quote(target.schema)}.${quote(name)}` : null,
      expected.generation,
    ],
  );
}

/** A dedicated client per transaction is mandatory. Never use Pool.query for this API. */
export function postgresCanary(options: PgOptions): Canary {
  const { scope, probe, reference, connect, schema, table } = options;
  const fields = structuredClone(options.fields);
  const target = { schema, table, fields };
  check(
    typeof scope === "symbol" &&
      Symbol.keyFor(scope) === undefined &&
      options.authorize === "single-tenant-index-canary" &&
      options.verifiedOrder === true &&
      typeof reference === "function" &&
      reference !== probe,
    "authorization",
  );
  check(
    identifier(table) &&
      table !== "fjell_plan_owners" &&
      names(Object.keys(fields), 1) &&
      names(Object.values(fields), 1),
    "target",
  );
  registry(schema);
  async function session<T>(write: boolean, work: (db: Client) => Promise<T>): Promise<T> {
    const { client, release } = await connect();
    try {
      await client.query(`BEGIN ISOLATION LEVEL REPEATABLE READ${write ? "" : " READ ONLY"}`);
      await client.query("SET LOCAL search_path TO pg_catalog");
      await client.query("SET LOCAL idle_in_transaction_session_timeout TO '10s'");
      await client.query("SET LOCAL statement_timeout TO '5s'");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      await release();
    }
  }
  const read = () => session(false, async (db) => (await inspect(db, target)).head);

  async function execute(request: Change, recovery: boolean): Promise<Receipt> {
    const { active, ...data } = request;
    const change = { ...structuredClone(data), active };
    const { expected, next, policy, epoch } = change;
    check(integer(epoch, expected.epoch + 1), "stale");
    validate(policy);
    if (next) definition(next, target);
    if (recovery)
      check(
        expected.plan !== null && isDeepStrictEqual(next, expected.previous),
        "recovery target",
      );
    const wanted = {
      epoch,
      generation: expected.generation + 1,
      plan: next,
      previous: expected.plan,
    };
    const start = performance.now();
    const originals: Answer[] = [];
    const before: number[] = [],
      after: number[] = [];
    let ready = false;
    let reason: Receipt["reason"] = "conflict";
    const receipt = (status: Receipt["status"], why: Receipt["reason"]): Receipt => ({
      status,
      reason: why,
      elapsedMs: performance.now() - start,
    });
    function require(test: unknown, why: Receipt["reason"]) {
      if (!test) {
        reason = why;
        throw new Error(why);
      }
    }
    async function sample(
      db: Client,
      callback: PgOptions["probe"],
      ordinal: number,
      remaining: number,
    ) {
      require(remaining > 0, "limit");
      let open = true;
      const leased: Client = {
        async query(sql, values) {
          check(open, "probe closed");
          return db.query(sql, values);
        },
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            reason = "limit";
            reject(new Error("probe timeout"));
          },
          Math.min(remaining, 5000),
        );
      });
      try {
        return await Promise.race([callback(leased, ordinal), timeout]);
      } finally {
        open = false;
        clearTimeout(timer);
      }
    }
    try {
      await session(true, async (connection) => {
        require(active(), "cancelled");
        const lockStart = performance.now();
        const remainingMs = () => policy.maxLockMs - (performance.now() - lockStart);
        await connection.query(
          `SET LOCAL idle_in_transaction_session_timeout TO '${Math.min(10000, Math.ceil(policy.maxLockMs) + 100)}ms'`,
        );
        const db: Client = {
          async query(sql, values) {
            const remaining = Math.floor(remainingMs());
            require(remaining > 0, "limit");
            await connection.query(
              `SET LOCAL statement_timeout TO '${Math.min(remaining, 5000)}ms'`,
            );
            return connection.query(sql, values);
          },
        };
        await db.query(`LOCK TABLE ONLY ${source(target)} IN ACCESS EXCLUSIVE MODE NOWAIT`);
        const { head, name } = await inspect(db, target);
        require(isDeepStrictEqual(head, expected), "conflict");
        for (let i = 0; i < policy.minHoldout; i++) {
          const tick = performance.now();
          const answer = await sample(db, recovery ? reference : probe, i, remainingMs());
          before.push(performance.now() - tick);
          require(parity(scope, answer, answer), "parity");
          originals.push(structuredCloneAnswer(answer));
        }
        require(active(), "cancelled");
        await swap(db, target, change, name);
        require(isDeepStrictEqual((await inspect(db, target)).head, wanted), "conflict");
        for (const [i, original] of originals.entries()) {
          const tick = performance.now();
          const answer = await sample(db, probe, i, remainingMs());
          after.push(performance.now() - tick);
          require(parity(scope, original, answer), "parity");
        }
        require(recovery
          ? latency(after).p99 <= policy.maxTailMs
          : !regressed(policy, latency(before), latency(after)), "regression");
        const {
          rows: [limits],
        } = await db.query(
          `SELECT
          (SELECT coalesce(pg_relation_size(index_id),0) FROM ${registry(schema)} WHERE target=$1) AS bytes,
          coalesce(max(extract(epoch FROM replay_lag)*1000),0) AS lag,
          count(*)=count(replay_lag) AS known FROM pg_stat_replication`,
          [table],
        );
        require(limits?.known === true &&
          Number(limits.bytes) <= policy.maxBytes &&
          Number(limits.lag) <= policy.maxLagMs &&
          performance.now() - lockStart <= policy.maxLockMs, "limit");
        require(active(), "cancelled");
        ready = true;
      });
      return receipt("committed", "verified");
    } catch {
      // A lost commit acknowledgement is resolved on a new connection. Do not blindly retry.
      return session(false, async (db) => {
        const { head } = await inspect(db, target);
        if (ready && isDeepStrictEqual(head, wanted)) return receipt("committed", "verified");
        check(!recovery, "recovery unverified");
        check(isDeepStrictEqual(head, expected), "conflict");
        for (const [i, original] of originals.entries()) {
          check(
            parity(scope, original, await sample(db, probe, i, policy.maxLockMs)),
            "recovery unverified",
          );
        }
        return receipt("reverted", reason);
      });
    }
  }
  return {
    scope,
    authorized: true,
    supports: ["narrow", "covering"],
    read,
    change: (request) => execute(request, false),
    recover: (request) => execute(request, true),
  };
}

function structuredCloneAnswer({ scope, ...data }: Answer): Answer {
  return { scope, ...structuredClone(data) };
}
