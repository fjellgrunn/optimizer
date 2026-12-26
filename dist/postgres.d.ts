import { type Canary } from "./controller.js";
import { type IndexPlan } from "./discovery.js";
import { type Answer } from "./evaluation.js";
export type Client = {
    query(text: string, values?: unknown[]): Promise<{
        rows: Record<string, unknown>[];
    }>;
};
export type Target = {
    schema: string;
    table: string;
    fields: Record<string, string>;
};
export type PgOptions = Target & {
    scope: symbol;
    authorize: "single-tenant-index-canary";
    /** All affected list readers have stable total order, including unobserved readers. */
    verifiedOrder: true;
    connect: () => Promise<{
        client: Client;
        release: () => void | Promise<void>;
    }>;
    probe: (client: Client, ordinal: number) => Promise<Answer>;
    /** Immutable authoritative reference independent of the suspect physical plan. */
    reference: (client: Client, ordinal: number) => Promise<Answer>;
};
/** Run once, as the dedicated owner, before authorizing any canary. */
export declare function migration(schema: string): string;
/** Same generator for a trial on a copy and for the canary. No free-form SQL in a plan. */
export declare function indexSql(target: Target, name: string, plan: IndexPlan): string;
/** Require restart-only settings that rule out WAL streaming, slots and archiving.
 * Observing a momentarily empty replication view cannot establish that guarantee. */
export declare function assertStandalone(client: Client): Promise<void>;
/** A dedicated client per transaction is mandatory. Never use Pool.query for this API. */
export declare function postgresCanary(options: PgOptions): Canary;
