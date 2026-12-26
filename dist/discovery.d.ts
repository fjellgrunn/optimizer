/** Only schema names and bounded aggregates cross the observer boundary. */
export type Order = {
    field: string;
    direction: "ASC" | "DESC";
};
export type Observation = {
    operation: "all" | "get" | "create" | "update" | "remove" | "upsert";
    model: string;
    predicates: readonly {
        field: string;
        operator: string;
    }[];
    projection: readonly string[];
    order: readonly Order[];
    parents: readonly string[];
    pagination: {
        limited: boolean;
        offset: boolean;
    };
    request: number;
    sequence: number;
    latencyMs: number;
    bytes: number | null;
    cardinality: number;
    total: number;
};
export type Catalog = {
    model: string;
    fields: readonly string[];
    /** Trusted, non-null unique tuple. Required for canary mode. */
    unique?: readonly string[];
};
export type IndexPlan = {
    kind: "narrow" | "covering";
    keys: Order[];
    include: string[];
};
export type Plan = IndexPlan | {
    kind: "projection";
    fields: string[];
} | {
    kind: "batch";
    parents: string[];
} | {
    kind: "placement";
};
export type Discovery = {
    plans: ({
        kind: "native";
    } | Plan)[];
    reads: number;
    writes: number;
    latest: number;
    meanMs: number;
    hotReads: number;
    observedBytes: number;
    stableOrder: boolean;
    incumbentReads: number;
};
export declare function check(test: unknown, message?: string): asserts test;
export declare function finite(n: number): boolean;
export declare function integer(n: number, min?: number, max?: number): boolean;
export declare function identifier(name: string): boolean;
export declare function names(list: readonly string[], min?: number, max?: number): boolean;
/** One bounded observation window, from one host-authorized observer only. */
export declare function discover(catalog: Catalog, events: readonly Observation[], minReads: number, incumbent?: Plan | null): Discovery;
