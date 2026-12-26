import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { native } from "./controller.js";
import { check, identifier, integer, names } from "./discovery.js";
import { latency, parity, regressed, validate } from "./evaluation.js";
const quote = (s) => {
    check(identifier(s), "identifier");
    return `"${s}"`;
};
const registry = (schema) => {
    check(!/^(public$|information_schema$|pg_)/i.test(schema), "dedicated schema required");
    return `${quote(schema)}."fjell_plan_owners"`;
};
const source = (target) => `${quote(target.schema)}.${quote(target.table)}`;
/** Run once, as the dedicated owner, before authorizing any canary. */
export function migration(schema) {
    return ("CREATE TABLE " +
        registry(schema) +
        ` (
    target name PRIMARY KEY,
    table_id oid NOT NULL,
    generation bigint NOT NULL CHECK (generation >= 0),
    epoch bigint NOT NULL CHECK (epoch >= 0),
    attempt_epoch bigint CHECK (attempt_epoch > epoch),
    plan jsonb, previous jsonb,
    index_id oid, index_name name, definition text, stamp uuid,
    CHECK ((generation > 0 AND epoch > 0) OR (generation = 0 AND epoch = 0 AND plan IS NULL AND previous IS NULL AND attempt_epoch IS NOT NULL)),
    CHECK ((plan IS NULL AND index_id IS NULL AND index_name IS NULL AND definition IS NULL AND stamp IS NULL)
       OR (plan IS NOT NULL AND index_id IS NOT NULL AND index_name IS NOT NULL AND definition IS NOT NULL AND stamp IS NOT NULL))
  )`);
}
function definition(plan, target) {
    check(plan.kind === "narrow" || plan.kind === "covering", "unsupported plan");
    const { keys, include } = plan;
    check(Object.keys(plan).length === 3 &&
        Array.isArray(keys) &&
        keys.every((k) => Object.keys(k).length === 2), "unexpected plan data");
    check(Array.isArray(keys) &&
        keys.length &&
        Array.isArray(include) &&
        (plan.kind === "narrow") === (include.length === 0) &&
        names([...keys.map((k) => k.field), ...include], 1, 32), "columns");
    function column(field) {
        check(Object.hasOwn(target.fields, field), "unknown column");
        return quote(target.fields[field]);
    }
    const order = keys.map(({ field, direction }) => {
        check(direction === "ASC" || direction === "DESC", "order");
        return `${column(field)} ${direction}`;
    });
    return ("(" +
        order.join(", ") +
        ")" +
        (include.length ? ` INCLUDE (${include.map(column).join(", ")})` : ""));
}
/** Same generator for a trial on a copy and for the canary. No free-form SQL in a plan. */
export function indexSql(target, name, plan) {
    return `CREATE INDEX ${quote(name)} ON ${source(target)} ${definition(plan, target)}`;
}
async function inspect(db, target) {
    const { rows: [row], } = await db.query(`SELECT o.*, t.oid AS actual_table,
      i.relname AS actual_name, k.indrelid AS indexed_table, k.indisvalid AS valid,
      pg_get_indexdef(i.oid) AS actual_definition, obj_description(i.oid,'pg_class') AS actual_stamp
    FROM pg_class t JOIN pg_namespace n ON t.relnamespace=n.oid
    LEFT JOIN ${registry(target.schema)} o ON o.target=t.relname
    LEFT JOIN pg_class i ON i.oid=o.index_id
    LEFT JOIN pg_index k ON k.indexrelid=i.oid
    WHERE n.nspname=$1 AND t.relname=$2 AND t.relkind='r' AND NOT t.relispartition`, [target.schema, target.table]);
    check(row, "missing target");
    if (row.target === null)
        return { head: native(), name: null };
    const generation = Number(row.generation), epoch = Number(row.epoch);
    check(integer(generation) && integer(epoch) && row.actual_table === row.table_id, "ownership");
    const { plan, previous } = row;
    if (previous !== null)
        definition(previous, target);
    if (plan !== null) {
        definition(plan, target);
        check(row.indexed_table === row.table_id &&
            row.valid === true &&
            row.actual_name === row.index_name &&
            row.actual_stamp === `fjell-optimizer:${row.stamp}` &&
            row.actual_definition === row.definition &&
            /^fjell_opt_[a-f0-9]{32}$/.test(String(row.index_name)), "ownership");
    }
    const head = { generation, epoch, plan, previous };
    if (row.attempt_epoch !== null) {
        const attempt = Number(row.attempt_epoch);
        check(integer(attempt, epoch + 1), "ownership");
        head.attemptEpoch = attempt;
    }
    return { head, name: row.index_name };
}
/** The cooldown survives a rejected DDL transaction and a process crash. */
async function reserve(db, target, expected, epoch) {
    check(isDeepStrictEqual((await inspect(db, target)).head, expected), "conflict");
    const { rows } = await db.query(`INSERT INTO ${registry(target.schema)} AS o
    (target,table_id,generation,epoch,attempt_epoch) VALUES ($1,$2::regclass::oid,0,0,$3)
    ON CONFLICT(target) DO UPDATE SET attempt_epoch=EXCLUDED.attempt_epoch
    WHERE o.generation=$4 AND o.attempt_epoch IS NOT DISTINCT FROM $5::bigint
    RETURNING attempt_epoch`, [target.table, source(target), epoch, expected.generation, expected.attemptEpoch ?? null]);
    check(rows.length === 1, "conflict");
}
/** Require restart-only settings that rule out WAL streaming, slots and archiving.
 * Observing a momentarily empty replication view cannot establish that guarantee. */
export async function assertStandalone(client) {
    const { rows: [row], } = await client.query(`SELECT NOT pg_catalog.pg_is_in_recovery()
    AND pg_catalog.current_setting('wal_level')='minimal'
    AND pg_catalog.current_setting('max_wal_senders')='0'
    AND pg_catalog.current_setting('max_replication_slots')='0'
    AND pg_catalog.current_setting('archive_mode')='off' AS standalone`);
    check(row?.standalone === true, "standalone PostgreSQL required");
}
async function swap(client, target, change, old) {
    const { expected, next, epoch } = change;
    if (old)
        await client.query(`DROP INDEX ${quote(target.schema)}.${quote(old)}`);
    let name = null, stamp = null;
    if (next) {
        stamp = randomUUID();
        name = `fjell_opt_${stamp.replaceAll("-", "")}`;
        await client.query(indexSql(target, name, next));
        await client.query("COMMENT ON INDEX " +
            quote(target.schema) +
            "." +
            quote(name) +
            " IS 'fjell-optimizer:" +
            stamp +
            "'");
    }
    const ledger = registry(target.schema);
    await client.query(`INSERT INTO ${ledger} AS o
    (target,table_id,generation,epoch,plan,previous,index_id,index_name,definition,stamp)
    SELECT $1, $2::regclass::oid, $3,$4,$5,$6,i.oid,i.relname,pg_get_indexdef(i.oid),$7
    FROM (VALUES (to_regclass($8))) q(oid) LEFT JOIN pg_class i USING(oid)
    ON CONFLICT(target) DO UPDATE SET generation=EXCLUDED.generation,epoch=EXCLUDED.epoch,attempt_epoch=NULL,
      plan=EXCLUDED.plan,previous=EXCLUDED.previous,index_id=EXCLUDED.index_id,
      index_name=EXCLUDED.index_name,definition=EXCLUDED.definition,stamp=EXCLUDED.stamp
    WHERE o.generation=$9 AND o.attempt_epoch IS NOT DISTINCT FROM $10::bigint`, [
        target.table,
        source(target),
        expected.generation + 1,
        epoch,
        next,
        expected.plan,
        stamp,
        name ? `${quote(target.schema)}.${quote(name)}` : null,
        expected.generation,
        expected.attemptEpoch ?? null,
    ]);
}
/** A dedicated client per transaction is mandatory. Never use Pool.query for this API. */
export function postgresCanary(options) {
    const { scope, probe, reference, connect, schema, table } = options;
    const fields = structuredClone(options.fields);
    const target = { schema, table, fields };
    check(typeof scope === "symbol" &&
        Symbol.keyFor(scope) === undefined &&
        options.authorize === "single-tenant-index-canary" &&
        options.verifiedOrder === true &&
        typeof reference === "function" &&
        reference !== probe, "authorization");
    check(identifier(table) &&
        table !== "fjell_plan_owners" &&
        names(Object.keys(fields), 1) &&
        names(Object.values(fields), 1), "target");
    registry(schema);
    async function session(write, work) {
        const { client, release } = await connect();
        try {
            await assertStandalone(client);
            await client.query(`BEGIN ISOLATION LEVEL REPEATABLE READ${write ? "" : " READ ONLY"}`);
            await client.query("SET LOCAL search_path TO pg_catalog");
            await client.query("SET LOCAL idle_in_transaction_session_timeout TO '10s'");
            await client.query("SET LOCAL statement_timeout TO '5s'");
            const result = await work(client);
            await client.query("COMMIT");
            return result;
        }
        catch (error) {
            await client.query("ROLLBACK").catch(() => { });
            throw error;
        }
        finally {
            await release();
        }
    }
    const read = () => session(false, async (db) => (await inspect(db, target)).head);
    async function timedProbe(db, callback, ordinal, remaining, onDeadline) {
        if (remaining <= 0) {
            onDeadline();
            throw new Error("probe timeout");
        }
        let open = true;
        const leased = {
            async query(sql, values) {
                check(open, "probe closed");
                return db.query(sql, values);
            },
        };
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
                onDeadline();
                reject(new Error("probe timeout"));
            }, Math.min(remaining, 5000));
        });
        try {
            return await Promise.race([callback(leased, ordinal), timeout]);
        }
        finally {
            open = false;
            clearTimeout(timer);
        }
    }
    // A partial preflight is not evidence of a safe rollback. Every retained
    // incumbent must pass the entire independent reference set in a fresh session.
    async function verifyAll(db, policy, originals = []) {
        const deadline = performance.now() + Math.min(policy.maxLockMs, 5000);
        const sample = (fn, i) => timedProbe(db, fn, i, deadline - performance.now(), () => { });
        for (let i = 0; i < policy.minHoldout; i++) {
            const authoritative = structuredCloneAnswer(await sample(reference, i));
            const prior = originals[i];
            if (prior && !parity(scope, prior, authoritative))
                return false;
            if (!parity(scope, authoritative, await sample(probe, i)))
                return false;
        }
        return true;
    }
    const verify = async (expected, policy) => {
        validate(policy);
        return session(false, async (db) => {
            check(isDeepStrictEqual((await inspect(db, target)).head, expected), "conflict");
            return verifyAll(db, policy);
        });
    };
    async function execute(request, recovery) {
        const { active, ...data } = request;
        const change = { ...structuredClone(data), active };
        const { expected, next, policy, epoch } = change;
        check(integer(epoch, Math.max(expected.epoch + 1, expected.attemptEpoch ?? 0)), "stale");
        validate(policy);
        if (next)
            definition(next, target);
        if (recovery)
            check(expected.plan !== null && isDeepStrictEqual(next, expected.previous), "recovery target");
        const wanted = {
            epoch,
            generation: expected.generation + 1,
            plan: next,
            previous: expected.plan,
        };
        const start = performance.now();
        const originals = [];
        const before = [], after = [];
        let ready = false;
        let reason = "conflict";
        const receipt = (status, why) => ({
            status,
            reason: why,
            elapsedMs: performance.now() - start,
        });
        function require(test, why) {
            if (!test) {
                reason = why;
                throw new Error(why);
            }
        }
        if (!active())
            return receipt("reverted", "cancelled");
        if (!recovery) {
            check((expected.generation === 0 || epoch - expected.epoch >= policy.cooldown) &&
                (expected.attemptEpoch === undefined || epoch - expected.attemptEpoch >= policy.cooldown), "cooldown");
            await session(true, (db) => reserve(db, target, expected, epoch));
        }
        const staged = recovery ? expected : { ...expected, attemptEpoch: epoch };
        let unsafe = false;
        const sample = (db, callback, i, remaining) => timedProbe(db, callback, i, remaining, () => {
            reason = "limit";
        });
        try {
            await session(true, async (connection) => {
                const lockStart = performance.now();
                const remainingMs = () => policy.maxLockMs - (performance.now() - lockStart);
                await connection.query(`SET LOCAL idle_in_transaction_session_timeout TO '${Math.min(10000, Math.ceil(policy.maxLockMs) + 100)}ms'`);
                const db = {
                    async query(sql, values) {
                        const remaining = Math.floor(remainingMs());
                        require(remaining > 0, "limit");
                        await connection.query(`SET LOCAL statement_timeout TO '${Math.min(remaining, 5000)}ms'`);
                        return connection.query(sql, values);
                    },
                };
                await db.query(`LOCK TABLE ONLY ${source(target)} IN ACCESS EXCLUSIVE MODE NOWAIT`);
                const { head, name } = await inspect(db, target);
                require(isDeepStrictEqual(head, staged), "conflict");
                for (let i = 0; i < policy.minHoldout; i++) {
                    const answer = structuredCloneAnswer(await sample(db, reference, i, remainingMs()));
                    require(parity(scope, answer, answer), "parity");
                    if (!recovery) {
                        const tick = performance.now();
                        const measured = await sample(db, probe, i, remainingMs());
                        before.push(performance.now() - tick);
                        unsafe = !parity(scope, answer, measured);
                        require(!unsafe, "parity");
                    }
                    originals.push(answer);
                }
                require(active(), "cancelled");
                await swap(db, target, { ...change, expected: staged }, name);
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
                const { rows: [limits], } = await db.query(`SELECT coalesce(pg_relation_size(index_id),0) AS bytes FROM ${registry(schema)} WHERE target=$1`, [table]);
                require(limits &&
                    Number(limits.bytes) <= policy.maxBytes &&
                    performance.now() - lockStart <= policy.maxLockMs, "limit");
                require(active(), "cancelled");
                ready = true;
            });
            return receipt("committed", "verified");
        }
        catch {
            // A lost commit acknowledgement is resolved on a new connection. Do not blindly retry.
            return session(false, async (db) => {
                const { head } = await inspect(db, target);
                if (ready && isDeepStrictEqual(head, wanted))
                    return receipt("committed", "verified");
                check(!recovery && !unsafe, "recovery unverified");
                check(isDeepStrictEqual(head, staged), "conflict");
                if (expected.plan || originals.length) {
                    check(await verifyAll(db, policy, originals).catch(() => false), "recovery unverified");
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
        verify,
        change: (request) => execute(request, false),
        recover: (request) => execute(request, true),
    };
}
function structuredCloneAnswer({ scope, ...data }) {
    return { scope, ...structuredClone(data) };
}
