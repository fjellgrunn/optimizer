import { isDeepStrictEqual } from "node:util";
/** Only schema names and bounded aggregates cross the observer boundary. */
export type Order = { field: string; direction: "ASC" | "DESC" };
export type Observation = {
  operation: "all" | "get" | "create" | "update" | "remove" | "upsert";
  model: string;
  predicates: readonly { field: string; operator: string }[];
  projection: readonly string[];
  order: readonly Order[];
  parents: readonly string[];
  pagination: { limited: boolean; offset: boolean };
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
export type Plan =
  | IndexPlan
  | { kind: "projection"; fields: string[] }
  | { kind: "batch"; parents: string[] }
  | { kind: "placement" };
export type Discovery = {
  plans: ({ kind: "native" } | Plan)[];
  reads: number;
  writes: number;
  latest: number;
  meanMs: number;
  hotReads: number;
  observedBytes: number;
  stableOrder: boolean;
  incumbentReads: number;
};

export function check(test: unknown, message = "invalid input"): asserts test {
  if (!test) throw new Error(message);
}

export function finite(n: number): boolean {
  return Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
}
export function integer(n: number, min = 0, max = Number.MAX_SAFE_INTEGER): boolean {
  return Number.isSafeInteger(n) && n >= min && n <= max;
}
export function identifier(name: string): boolean {
  return typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name);
}
export function names(list: readonly string[], min = 0, max = 128): boolean {
  return (
    Array.isArray(list) &&
    integer(list.length, min, max) &&
    Array.from(list).every(identifier) &&
    new Set(list).size === list.length
  );
}
const operators = new Set(["eq", "ne", "in", "gt", "gte", "lt", "lte", "is", "not"]);
const writes = new Set(["create", "update", "remove", "upsert"]);
const unique = (fields: string[]) => [...new Set(fields)].sort();

function shape(event: Observation, fields: Set<string>) {
  const known = (field: string) => fields.has(field);
  const { projection, parents, pagination, predicates, order } = event;
  check(
    names(projection) &&
      projection.every(known) &&
      Array.isArray(parents) &&
      parents.length <= 16 &&
      Array.from(parents).every(identifier) &&
      typeof pagination.limited === "boolean" &&
      typeof pagination.offset === "boolean",
  );
  check(
    Array.isArray(predicates) &&
      predicates.length <= 64 &&
      Array.from(predicates).every((p) => known(p.field) && operators.has(p.operator)),
  );
  check(
    Array.isArray(order) &&
      order.length <= 32 &&
      names(order.map((o) => o.field)) &&
      order.every((o) => known(o.field) && ["ASC", "DESC"].includes(o.direction)),
  );
  const keys = new Map<string, Order["direction"]>();
  for (const field of unique(
    predicates.filter((p) => ["eq", "is"].includes(p.operator)).map((p) => p.field),
  ))
    keys.set(field, "ASC");
  for (const { field, direction } of order) keys.set(field, direction);
  for (const field of unique(
    predicates
      .filter((p) => ["in", "lt", "lte", "gt", "gte"].includes(p.operator))
      .map((p) => p.field),
  )) {
    if (!keys.has(field)) keys.set(field, "ASC");
  }
  const selected = unique([...projection, ...predicates.map((p) => p.field), ...keys.keys()]);
  const id = JSON.stringify([
    event.operation,
    predicates.map((p) => [p.field, p.operator]).sort(),
    [...projection].sort(),
    order.map((o) => [o.field, o.direction]),
    parents,
    pagination.limited,
    pagination.offset,
  ]);
  const eligible = new Set(
    predicates
      .filter((p) => ["eq", "is", "in", "gt", "gte", "lt", "lte"].includes(p.operator))
      .map((p) => p.field),
  );
  const equality = new Set(
    predicates.filter((p) => ["eq", "is"].includes(p.operator)).map((p) => p.field),
  );
  const leadingOrder = order.find((o) => !equality.has(o.field));
  if (leadingOrder) eligible.add(leadingOrder.field);
  return {
    id,
    eligible,
    keys: [...keys].map(([field, direction]) => ({ field, direction })),
    include: selected.filter((f) => !keys.has(f)),
    selected,
    parents: [...parents],
  };
}

/** One bounded observation window, from one host-authorized observer only. */
export function discover(
  catalog: Catalog,
  events: readonly Observation[],
  minReads: number,
  incumbent: Plan | null = null,
): Discovery {
  check(identifier(catalog.model) && names(catalog.fields, 1) && integer(minReads, 2, 4096));
  check(Array.isArray(events) && events.length <= 4096);
  const fields = new Set(catalog.fields);
  check(
    catalog.unique === undefined ||
      (names(catalog.unique, 1, 32) && catalog.unique.every((field) => fields.has(field))),
    "unique key",
  );
  type Group = ReturnType<typeof shape> & { support: number; elapsed: number; batch: boolean };
  const groups = new Map<string, Group>();
  const out: Discovery = {
    plans: [{ kind: "native" }],
    reads: 0,
    writes: 0,
    latest: 0,
    meanMs: 0,
    hotReads: 0,
    observedBytes: 0,
    stableOrder: true,
    incumbentReads: 0,
  };
  let last: Observation | undefined;
  let lastGroup: Group | undefined;
  for (const event of events as readonly Observation[]) {
    check(integer(event.request) && integer(event.sequence));
    out.latest = Math.max(event.request, out.latest);
    if (event.model !== catalog.model || writes.has(event.operation)) {
      if (event.model === catalog.model) out.writes++;
      lastGroup = undefined;
      continue;
    }
    check(
      ["all", "get"].includes(event.operation) &&
        finite(event.latencyMs) &&
        integer(event.cardinality) &&
        integer(event.total) &&
        (event.bytes === null || integer(event.bytes)),
    );
    const item = shape(event, fields);
    if (event.operation === "all") {
      const fixed = new Set(
        event.predicates.filter((p) => p.operator === "eq").map((p) => p.field),
      );
      const ordered = new Set(event.order.map((o) => o.field));
      if (!catalog.unique?.every((key) => fixed.has(key) || ordered.has(key)))
        out.stableOrder = false;
    }
    let group = groups.get(item.id);
    if (!group) {
      group = { ...item, support: 0, elapsed: 0, batch: false };
      groups.set(item.id, group);
    }
    if (
      last &&
      lastGroup === group &&
      group.parents.length &&
      event.request === last.request &&
      event.sequence === last.sequence + 1
    )
      group.batch = true;
    group.support++;
    group.elapsed += event.latencyMs;
    out.reads++;
    out.meanMs += event.latencyMs;
    out.observedBytes += event.bytes ?? 0;
    last = event;
    lastGroup = group;
  }
  if (out.reads) out.meanMs /= out.reads;
  // Demand is independent of the exploration threshold and candidate budget.
  // Count even one matching read. Unrelated hot shapes must not keep an old plan alive.
  if (incumbent)
    for (const g of groups.values()) {
      const serves =
        incumbent.kind === "placement" ||
        (incumbent.kind === "batch" &&
          g.batch &&
          isDeepStrictEqual(g.parents, incumbent.parents)) ||
        (incumbent.kind === "projection" &&
          g.selected.every((field) => incumbent.fields.includes(field))) ||
        ((incumbent.kind === "narrow" || incumbent.kind === "covering") &&
          // A B-tree can still serve a leading equality/range, or an ordered
          // traversal of its first column, even with different later keys.
          incumbent.keys.some((key, index) => index === 0 && g.eligible.has(key.field)));
      if (serves) out.incumbentReads += g.support;
    }
  const hot = [...groups.values()]
    .filter((g) => g.support >= minReads)
    .sort((a, b) => b.elapsed - a.elapsed || b.support - a.support);
  const seen = new Set<string>();
  function add(plan: Plan) {
    const key = JSON.stringify(plan);
    if (!seen.has(key) && out.plans.length < 17) {
      seen.add(key);
      out.plans.push(plan);
    }
  }
  for (const g of hot) {
    out.hotReads += g.support;
    if (g.batch) add({ kind: "batch", parents: g.parents });
    if (g.keys.length > 0 && g.keys.length <= 32) {
      add({ kind: "narrow", keys: g.keys, include: [] });
      if (g.include.length > 0 && g.include.length + g.keys.length <= 32)
        add({ kind: "covering", keys: g.keys, include: g.include });
    }
  }
  if (hot.length) {
    const columns = unique(hot.flatMap((g) => g.selected));
    if (columns.length && columns.length < fields.size)
      add({ kind: "projection", fields: columns });
    add({ kind: "placement" });
  }
  return out;
}
