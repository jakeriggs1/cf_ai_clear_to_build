// The Plan_Agent's SQLite storage (Requirements 8.2, 8.6, 12.1, 13.16 and 15.3).
//
// Every function takes the Durable Object's `ctx.storage.sql` (a SqlStorage), so the functions can be tested on any
// SQLite-backed Durable Object without the agent class. The tables follow "SQLite tables (Plan_Agent)" in the design.
//
// Rules this file keeps:
// - Table names start with "ctb_" (for example ctb_lots), so they never clash with the Agents SDK's own tables, which
//   start with "cf_agents_", or with the names SQLite and Cloudflare reserve ("sqlite_" and "_cf_").
// - Every value goes into SQL as a bound parameter ("?"). Table and column names come only from constants in this
//   file, never from user text.
// - Dates are ISO calendar dates ("YYYY-MM-DD"), as everywhere in the engine. That includes `changed_at` in the lot
//   date history, which is LotDateEvent.changedAt, the day a change was applied.
// - Timestamps (`created_at`, `published_at`, `loaded_at`, `last_activity_at`) are epoch milliseconds: whole numbers
//   of milliseconds since 1970-01-01T00:00:00Z, as Date.now() returns them. The caller passes them in; nothing here
//   reads the clock.
// - No table holds an IP address. The agent keeps its hashed IP prefix on the connection, never in storage.
// - List functions return rows oldest first. A limit keeps the newest rows.
//
// Transactions: a Durable Object can't run BEGIN or SAVEPOINT through SQL. A caller that must write several things as
// one unit, such as applying a change card or a fix option (Requirement 8.6), wraps the calls in inTransaction, which
// runs them inside storage.transactionSync. If the function throws, every write in it is rolled back.
//
// The plan tables keep each array's order in an `ord` column, so loadPlan returns exactly the plan savePlan was given.
// savePlan writes only the rows that differ from what is stored. The Free plan allows 100,000 Durable Object rows
// written a day for the whole account, and most changes touch a few rows of one table.

import type { UsageRecord } from "../ai/client";
import type { CallKind } from "../ai/prompts";
import type { LedgerState } from "../budget/ledger";
import type { Ask } from "../engine/asks";
import type { ChangeInput, Check, OptionAction } from "../engine/changes";
import type { BuildDiff } from "../engine/diff";
import type {
  BomLine,
  Build,
  CalculatedResult,
  FirstInLine,
  IsoDate,
  Lane,
  Lot,
  LotDateEvent,
  Part,
  Partner,
  Plan,
  RackType,
  Receipt,
  Stock,
  Supplier,
} from "../engine/types";

/** Milliseconds since 1970-01-01T00:00:00Z, as Date.now() returns them. */
export type EpochMs = number;

// ---------------------------------------------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------------------------------------------

const T = {
  planMeta: "ctb_plan_meta",
  partners: "ctb_partners",
  lanes: "ctb_lanes",
  suppliers: "ctb_suppliers",
  parts: "ctb_parts",
  rackTypes: "ctb_rack_types",
  bomLines: "ctb_bom_lines",
  builds: "ctb_builds",
  stock: "ctb_stock",
  lots: "ctb_lots",
  receipts: "ctb_receipts",
  firstInLine: "ctb_first_in_line",
  lotDateHistory: "ctb_lot_date_history",
  cards: "ctb_cards",
  decisions: "ctb_decisions",
  reviews: "ctb_reviews",
  chatMessages: "ctb_chat_messages",
  aiUsage: "ctb_ai_usage",
  aiCalls: "ctb_ai_calls",
} as const;

/** Every table this file creates. */
export const STORE_TABLES: readonly string[] = Object.freeze(Object.values(T));

/** The tables clearPlanData keeps: the visitor's AI budget usage and call records (Requirement 2.9). ctb_plan_meta
 * is kept too, with its plan fields cleared. */
export const KEPT_ON_RESET: readonly string[] = Object.freeze([T.aiUsage, T.aiCalls]);

/** The chat keeps this many messages, the newest. */
export const CHAT_KEEP = 200;

/** The call log keeps this many records, the newest. */
export const CALLS_KEEP = 50;

const SCHEMA: readonly string[] = [
  // One row, id 1. has_plan is 1 once savePlan has run, and 0 again after clearPlanData.
  `CREATE TABLE IF NOT EXISTS ${T.planMeta} (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    has_plan INTEGER NOT NULL DEFAULT 0,
    d0 TEXT,
    loaded_at INTEGER,
    last_activity_at INTEGER,
    schedule_id TEXT,
    idle_schedule_id TEXT
  )`,

  // The plan. `ord` is the record's position in its Plan array.
  `CREATE TABLE IF NOT EXISTS ${T.partners} (
    ord INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    city TEXT NOT NULL,
    kit_days INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.lanes} (
    ord INTEGER PRIMARY KEY,
    from_partner TEXT NOT NULL,
    to_partner TEXT NOT NULL,
    days INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.suppliers} (
    ord INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    name TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.parts} (
    ord INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    description TEXT NOT NULL,
    supplier_id TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.rackTypes} (
    ord INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    name TEXT NOT NULL
  )`,
  // Every rack type's BOM lines, in rack type order and then line order. They go back to their rack type by id.
  `CREATE TABLE IF NOT EXISTS ${T.bomLines} (
    ord INTEGER PRIMARY KEY,
    rack_type_id TEXT NOT NULL,
    part_id TEXT NOT NULL,
    qty_per_rack INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.builds} (
    ord INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    partner_id TEXT NOT NULL,
    rack_type_id TEXT NOT NULL,
    racks INTEGER NOT NULL,
    planned_start TEXT NOT NULL,
    dest_site TEXT NOT NULL,
    site_date TEXT NOT NULL,
    priority INTEGER NOT NULL,
    label TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.stock} (
    ord INTEGER PRIMARY KEY,
    partner_id TEXT NOT NULL,
    part_id TEXT NOT NULL,
    on_hand INTEGER NOT NULL
  )`,
  // A supplier lot has a supplier; a transfer lot has none.
  `CREATE TABLE IF NOT EXISTS ${T.lots} (
    ord INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    po TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('supplier', 'transfer')),
    supplier_id TEXT,
    part_id TEXT NOT NULL,
    partner_id TEXT NOT NULL,
    qty_open INTEGER NOT NULL,
    date TEXT NOT NULL,
    first_promised TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
    CHECK ((kind = 'supplier') = (supplier_id IS NOT NULL))
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.receipts} (
    ord INTEGER PRIMARY KEY,
    supplier_id TEXT NOT NULL,
    lot_ref TEXT NOT NULL,
    first_promised TEXT NOT NULL,
    received_date TEXT NOT NULL,
    days_late INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ${T.firstInLine} (
    ord INTEGER PRIMARY KEY,
    partner_id TEXT NOT NULL,
    part_id TEXT NOT NULL,
    build_id TEXT NOT NULL,
    rank INTEGER NOT NULL
  )`,

  // History. `seq` is the order the events were recorded in; `changed_at` is an ISO date.
  `CREATE TABLE IF NOT EXISTS ${T.lotDateHistory} (
    seq INTEGER PRIMARY KEY,
    lot_id TEXT NOT NULL,
    po TEXT NOT NULL,
    old_date TEXT NOT NULL,
    new_date TEXT NOT NULL,
    changed_at TEXT NOT NULL,
    change_id TEXT
  )`,
  // distinctDatesForPo reads one PO's events.
  `CREATE INDEX IF NOT EXISTS ctb_lot_date_history_po ON ${T.lotDateHistory} (po)`,

  // The change log: one row per change card, with the text it came from.
  `CREATE TABLE IF NOT EXISTS ${T.cards} (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    source_text TEXT NOT NULL,
    changes_json TEXT NOT NULL,
    checks_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'discarded'))
  )`,
  // pendingCard and discardPending look cards up by status on every message.
  `CREATE INDEX IF NOT EXISTS ctb_cards_status ON ${T.cards} (status)`,

  `CREATE TABLE IF NOT EXISTS ${T.decisions} (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    build_id TEXT NOT NULL,
    option_type TEXT NOT NULL CHECK (option_type IN ('transfer', 'first_in_line')),
    details_json TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS ${T.reviews} (
    id TEXT PRIMARY KEY,
    instance_id TEXT,
    status TEXT NOT NULL
      CHECK (status IN ('running', 'waiting', 'published', 'rejected', 'expired', 'failed', 'discarded')),
    created_at INTEGER NOT NULL,
    published_at INTEGER,
    draft_text TEXT,
    final_text TEXT,
    used_template INTEGER NOT NULL DEFAULT 0,
    result_json TEXT,
    diff_json TEXT,
    asks_json TEXT
  )`,
  // activeReview and latestPublished look reviews up by status on every refresh.
  `CREATE INDEX IF NOT EXISTS ctb_reviews_status ON ${T.reviews} (status)`,

  `CREATE TABLE IF NOT EXISTS ${T.chatMessages} (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    text TEXT NOT NULL,
    kind TEXT NOT NULL,
    meta_json TEXT NOT NULL
  )`,
  // listChat and the trim on every insert read the chat newest first.
  `CREATE INDEX IF NOT EXISTS ctb_chat_messages_created ON ${T.chatMessages} (created_at)`,

  // The visitor's daily Neuron ledger: `neurons` is the committed total, `reserved_json` the open reservations.
  `CREATE TABLE IF NOT EXISTS ${T.aiUsage} (
    day TEXT PRIMARY KEY,
    neurons INTEGER NOT NULL,
    calls INTEGER NOT NULL,
    reserved_json TEXT NOT NULL
  )`,
  // One row per model call, with numbers only and no text.
  `CREATE TABLE IF NOT EXISTS ${T.aiCalls} (
    id INTEGER PRIMARY KEY,
    day TEXT NOT NULL,
    kind TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL,
    completion_tokens INTEGER NOT NULL,
    neurons INTEGER NOT NULL,
    ms INTEGER NOT NULL,
    estimated INTEGER NOT NULL
  )`,
];

/** Creates every table and index that doesn't exist yet. Safe to run on every start. */
export function createTables(sql: SqlStorage): void {
  for (const statement of SCHEMA) sql.exec(statement);
}

/**
 * Runs `fn` inside `storage.transactionSync`: every write in it is committed together, or, if it throws, none is.
 * Returns what `fn` returns. `fn` must be synchronous; a function that returns a promise is refused with an error
 * and its synchronous writes are rolled back.
 */
export function inTransaction<R>(storage: Pick<DurableObjectStorage, "transactionSync">, fn: () => R): R {
  return storage.transactionSync(() => {
    const result = fn();
    if (isThenable(result)) {
      // Keep a later rejection of the abandoned promise from going unhandled.
      result.then(undefined, () => undefined);
      throw new Error("inTransaction needs a synchronous function; it returned a promise");
    }
    return result;
  });
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Reading stored values
// ---------------------------------------------------------------------------------------------------------------

// Stored values are written by this file, so a wrong type means a schema mistake. These fail loudly instead of
// passing a wrong value on.

function text(value: SqlStorageValue | undefined): string {
  if (typeof value !== "string") throw new Error(`Stored value ${describe(value)} is not text`);
  return value;
}

function textOrNull(value: SqlStorageValue | undefined): string | null {
  return value === null ? null : text(value);
}

function num(value: SqlStorageValue | undefined): number {
  if (typeof value !== "number") throw new Error(`Stored value ${describe(value)} is not a number`);
  return value;
}

function numOrNull(value: SqlStorageValue | undefined): number | null {
  return value === null ? null : num(value);
}

function describe(value: unknown): string {
  return value instanceof ArrayBuffer ? "(bytes)" : JSON.stringify(value) ?? String(value);
}

function parseJson<V>(value: SqlStorageValue | undefined): V {
  return JSON.parse(text(value)) as V;
}

function parseJsonOrNull<V>(value: SqlStorageValue | undefined): V | null {
  return value === null ? null : parseJson<V>(value);
}

function jsonOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

// True when `table` has a row with this id. Only for the tables keyed by a text id.
function exists(sql: SqlStorage, table: string, id: string): boolean {
  return sql.exec(`SELECT 1 FROM ${table} WHERE id = ? LIMIT 1`, id).toArray().length > 0;
}

function checkLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`Invalid limit ${describe(limit)}: expected a whole number of at least 0`);
  }
  return limit;
}

// SQLite reads LIMIT -1 as no limit.
function limitOrAll(limit: number | undefined): number {
  return limit === undefined ? -1 : checkLimit(limit);
}

// ---------------------------------------------------------------------------------------------------------------
// Plan meta
// ---------------------------------------------------------------------------------------------------------------

/** The single ctb_plan_meta row. */
export interface Meta {
  /** True once savePlan has stored a plan, and false again after clearPlanData. Only savePlan and clearPlanData set
   * it. */
  readonly hasPlan: boolean;
  /** The sample's load day, from which the sample email and chips are dated. */
  readonly d0: IsoDate | null;
  readonly loadedAt: EpochMs | null;
  /** The latest visitor activity (Requirement 14.4). clearPlanData keeps it. */
  readonly lastActivityAt: EpochMs | null;
  /** The weekly review schedule's id, when the schedule is on. */
  readonly scheduleId: string | null;
  /** The 30-day idle check's schedule id. clearPlanData keeps it, because the idle check still has to delete the
   * stored data that a reset leaves (the AI usage and call records). */
  readonly idleScheduleId: string | null;
}

/** The fields setMeta can change. A field set to null is cleared; a missing field is left as it is. */
export type MetaUpdate = Partial<Omit<Meta, "hasPlan">>;

const META_COLUMNS: Readonly<Record<keyof MetaUpdate, string>> = {
  d0: "d0",
  loadedAt: "loaded_at",
  lastActivityAt: "last_activity_at",
  scheduleId: "schedule_id",
  idleScheduleId: "idle_schedule_id",
};

type MetaRow = {
  has_plan: number;
  d0: string | null;
  loaded_at: number | null;
  last_activity_at: number | null;
  schedule_id: string | null;
  idle_schedule_id: string | null;
};

function ensureMetaRow(sql: SqlStorage): void {
  sql.exec(`INSERT OR IGNORE INTO ${T.planMeta} (id) VALUES (1)`);
}

/** The meta row. Every field is empty (and hasPlan false) when nothing was ever stored. */
export function getMeta(sql: SqlStorage): Meta {
  const row = sql
    .exec<MetaRow>(
      `SELECT has_plan, d0, loaded_at, last_activity_at, schedule_id, idle_schedule_id FROM ${T.planMeta} WHERE id = 1`,
    )
    .toArray()[0];
  if (row === undefined) {
    return { hasPlan: false, d0: null, loadedAt: null, lastActivityAt: null, scheduleId: null, idleScheduleId: null };
  }
  return {
    hasPlan: num(row.has_plan) === 1,
    d0: textOrNull(row.d0),
    loadedAt: numOrNull(row.loaded_at),
    lastActivityAt: numOrNull(row.last_activity_at),
    scheduleId: textOrNull(row.schedule_id),
    idleScheduleId: textOrNull(row.idle_schedule_id),
  };
}

/** Changes the given meta fields and leaves the others as they are. */
export function setMeta(sql: SqlStorage, update: MetaUpdate): void {
  const sets: string[] = [];
  const values: SqlStorageValue[] = [];
  for (const key of Object.keys(META_COLUMNS) as (keyof MetaUpdate)[]) {
    const value = update[key];
    if (value === undefined) continue;
    sets.push(`${META_COLUMNS[key]} = ?`);
    values.push(value);
  }
  ensureMetaRow(sql);
  if (sets.length > 0) sql.exec(`UPDATE ${T.planMeta} SET ${sets.join(", ")} WHERE id = 1`, ...values);
}

// ---------------------------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------------------------

// How one Plan array maps to its table. `columns` excludes `ord`; toRow and fromRow use the same column order.
interface RowSpec<R> {
  readonly table: string;
  readonly columns: readonly string[];
  readonly toRow: (record: R) => SqlStorageValue[];
  readonly fromRow: (row: readonly SqlStorageValue[]) => R;
}

/** One BOM line with the rack type it belongs to, as stored. */
type StoredBomLine = { readonly rackTypeId: string } & BomLine;

const PARTNERS: RowSpec<Partner> = {
  table: T.partners,
  columns: ["id", "name", "city", "kit_days"],
  toRow: (p) => [p.id, p.name, p.city, p.kitDays],
  fromRow: ([id, name, city, kitDays]) => ({ id: text(id), name: text(name), city: text(city), kitDays: num(kitDays) }),
};

const LANES: RowSpec<Lane> = {
  table: T.lanes,
  columns: ["from_partner", "to_partner", "days"],
  toRow: (l) => [l.from, l.to, l.days],
  fromRow: ([from, to, days]) => ({ from: text(from), to: text(to), days: num(days) }),
};

const SUPPLIERS: RowSpec<Supplier> = {
  table: T.suppliers,
  columns: ["id", "name"],
  toRow: (s) => [s.id, s.name],
  fromRow: ([id, name]) => ({ id: text(id), name: text(name) }),
};

const PARTS: RowSpec<Part> = {
  table: T.parts,
  columns: ["id", "description", "supplier_id"],
  toRow: (p) => [p.id, p.description, p.supplierId],
  fromRow: ([id, description, supplierId]) => ({
    id: text(id),
    description: text(description),
    supplierId: text(supplierId),
  }),
};

// The rack type without its BOM; the BOM lines have their own table.
const RACK_TYPES: RowSpec<RackType> = {
  table: T.rackTypes,
  columns: ["id", "name"],
  toRow: (r) => [r.id, r.name],
  fromRow: ([id, name]) => ({ id: text(id), name: text(name), bom: [] }),
};

const BOM_LINES: RowSpec<StoredBomLine> = {
  table: T.bomLines,
  columns: ["rack_type_id", "part_id", "qty_per_rack"],
  toRow: (b) => [b.rackTypeId, b.partId, b.qtyPerRack],
  fromRow: ([rackTypeId, partId, qtyPerRack]) => ({
    rackTypeId: text(rackTypeId),
    partId: text(partId),
    qtyPerRack: num(qtyPerRack),
  }),
};

const BUILDS: RowSpec<Build> = {
  table: T.builds,
  columns: [
    "id",
    "partner_id",
    "rack_type_id",
    "racks",
    "planned_start",
    "dest_site",
    "site_date",
    "priority",
    "label",
  ],
  toRow: (b) => [b.id, b.partnerId, b.rackTypeId, b.racks, b.plannedStart, b.destSite, b.siteDate, b.priority, b.label],
  fromRow: ([id, partnerId, rackTypeId, racks, plannedStart, destSite, siteDate, priority, label]) => ({
    id: text(id),
    partnerId: text(partnerId),
    rackTypeId: text(rackTypeId),
    racks: num(racks),
    plannedStart: text(plannedStart),
    destSite: text(destSite),
    siteDate: text(siteDate),
    priority: num(priority),
    label: text(label),
  }),
};

const STOCK: RowSpec<Stock> = {
  table: T.stock,
  columns: ["partner_id", "part_id", "on_hand"],
  toRow: (s) => [s.partnerId, s.partId, s.onHand],
  fromRow: ([partnerId, partId, onHand]) => ({ partnerId: text(partnerId), partId: text(partId), onHand: num(onHand) }),
};

const LOTS: RowSpec<Lot> = {
  table: T.lots,
  columns: [
    "id",
    "po",
    "kind",
    "supplier_id",
    "part_id",
    "partner_id",
    "qty_open",
    "date",
    "first_promised",
    "status",
  ],
  toRow: (l) => [l.id, l.po, l.kind, l.supplierId, l.partId, l.partnerId, l.qtyOpen, l.date, l.firstPromised, l.status],
  fromRow: ([id, po, kind, supplierId, partId, partnerId, qtyOpen, date, firstPromised, status]): Lot => {
    const fields = {
      id: text(id),
      po: text(po),
      partId: text(partId),
      partnerId: text(partnerId),
      qtyOpen: num(qtyOpen),
      date: text(date),
      firstPromised: text(firstPromised),
      status: lotStatus(status),
    };
    return kind === "transfer"
      ? { ...fields, kind: "transfer", supplierId: null }
      : { ...fields, kind: "supplier", supplierId: text(supplierId) };
  },
};

function lotStatus(value: SqlStorageValue | undefined): Lot["status"] {
  const status = text(value);
  if (status !== "open" && status !== "closed") throw new Error(`Stored lot status ${describe(status)} is unknown`);
  return status;
}

const RECEIPTS: RowSpec<Receipt> = {
  table: T.receipts,
  columns: ["supplier_id", "lot_ref", "first_promised", "received_date", "days_late"],
  toRow: (r) => [r.supplierId, r.lotRef, r.firstPromised, r.receivedDate, r.daysLate],
  fromRow: ([supplierId, lotRef, firstPromised, receivedDate, daysLate]) => ({
    supplierId: text(supplierId),
    lotRef: text(lotRef),
    firstPromised: text(firstPromised),
    receivedDate: text(receivedDate),
    daysLate: num(daysLate),
  }),
};

const FIRST_IN_LINE: RowSpec<FirstInLine> = {
  table: T.firstInLine,
  columns: ["partner_id", "part_id", "build_id", "rank"],
  toRow: (f) => [f.partnerId, f.partId, f.buildId, f.rank],
  fromRow: ([partnerId, partId, buildId, rank]) => ({
    partnerId: text(partnerId),
    partId: text(partId),
    buildId: text(buildId),
    rank: num(rank),
  }),
};

/** The plan tables, which savePlan replaces and clearPlanData empties. */
const PLAN_TABLES: readonly string[] = [
  PARTNERS,
  LANES,
  SUPPLIERS,
  PARTS,
  RACK_TYPES,
  BOM_LINES,
  BUILDS,
  STOCK,
  LOTS,
  RECEIPTS,
  FIRST_IN_LINE,
].map((spec) => spec.table);

function readRows<R>(sql: SqlStorage, spec: RowSpec<R>): R[] {
  const rows = sql.exec(`SELECT ${spec.columns.join(", ")} FROM ${spec.table} ORDER BY ord`).raw();
  return Array.from(rows, (row) => spec.fromRow(row));
}

// Makes the table hold exactly `records`, in order, and returns the number of rows inserted, replaced or deleted. A
// row whose stored values already equal the record's is left alone.
function syncRows<R>(sql: SqlStorage, spec: RowSpec<R>, records: readonly R[]): number {
  const stored = new Map<number, SqlStorageValue[]>();
  for (const [ord, ...values] of sql.exec(`SELECT ord, ${spec.columns.join(", ")} FROM ${spec.table}`).raw()) {
    stored.set(num(ord), values);
  }

  const insert =
    `INSERT OR REPLACE INTO ${spec.table} (ord, ${spec.columns.join(", ")}) ` +
    `VALUES (?${", ?".repeat(spec.columns.length)})`;
  let written = 0;
  records.forEach((record, ord) => {
    const values = spec.toRow(record);
    const before = stored.get(ord);
    if (before !== undefined && sameValues(before, values)) return;
    sql.exec(insert, ord, ...values);
    written++;
  });

  let extra = 0;
  for (const ord of stored.keys()) if (ord >= records.length) extra++;
  if (extra > 0) sql.exec(`DELETE FROM ${spec.table} WHERE ord >= ?`, records.length);
  return written + extra;
}

function sameValues(a: readonly SqlStorageValue[], b: readonly SqlStorageValue[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/**
 * The stored plan, or null when no plan is stored (savePlan never ran, or clearPlanData ran after it). The arrays
 * come back in the order savePlan stored them, so the result deep-equals the plan that was saved.
 */
export function loadPlan(sql: SqlStorage): Plan | null {
  if (!getMeta(sql).hasPlan) return null;

  const rackTypes = readRows(sql, RACK_TYPES).map((r) => ({ id: r.id, name: r.name, bom: [] as BomLine[] }));
  const byId = new Map<string, BomLine[]>();
  for (const r of rackTypes) if (!byId.has(r.id)) byId.set(r.id, r.bom);
  for (const line of readRows(sql, BOM_LINES)) {
    byId.get(line.rackTypeId)?.push({ partId: line.partId, qtyPerRack: line.qtyPerRack });
  }

  return {
    partners: readRows(sql, PARTNERS),
    lanes: readRows(sql, LANES),
    suppliers: readRows(sql, SUPPLIERS),
    parts: readRows(sql, PARTS),
    rackTypes,
    builds: readRows(sql, BUILDS),
    stock: readRows(sql, STOCK),
    lots: readRows(sql, LOTS),
    receipts: readRows(sql, RECEIPTS),
    firstInLine: readRows(sql, FIRST_IN_LINE),
  };
}

/**
 * Replaces the stored plan with `plan` and marks a plan as stored. Only rows that differ from the stored ones are
 * written. Returns the number of plan rows inserted, replaced or deleted (0 when the stored plan already equals
 * `plan`).
 *
 * Call it inside inTransaction together with the other writes of the same action, so a failure part way leaves the
 * stored plan as it was.
 */
export function savePlan(sql: SqlStorage, plan: Plan): number {
  let written = 0;
  written += syncRows(sql, PARTNERS, plan.partners);
  written += syncRows(sql, LANES, plan.lanes);
  written += syncRows(sql, SUPPLIERS, plan.suppliers);
  written += syncRows(sql, PARTS, plan.parts);
  written += syncRows(sql, RACK_TYPES, plan.rackTypes);
  written += syncRows(
    sql,
    BOM_LINES,
    plan.rackTypes.flatMap((r) => r.bom.map((line) => ({ rackTypeId: r.id, ...line }))),
  );
  written += syncRows(sql, BUILDS, plan.builds);
  written += syncRows(sql, STOCK, plan.stock);
  written += syncRows(sql, LOTS, plan.lots);
  written += syncRows(sql, RECEIPTS, plan.receipts);
  written += syncRows(sql, FIRST_IN_LINE, plan.firstInLine);
  ensureMetaRow(sql);
  sql.exec(`UPDATE ${T.planMeta} SET has_plan = 1 WHERE id = 1 AND has_plan = 0`);
  return written;
}

// ---------------------------------------------------------------------------------------------------------------
// Lot date history
// ---------------------------------------------------------------------------------------------------------------

/** A stored lot date event, with the card or decision that made it (null for the sample's seeded history). */
export interface LotEventRecord extends LotDateEvent {
  readonly changeId: string | null;
}

type LotEventRow = {
  lot_id: string;
  po: string;
  old_date: string;
  new_date: string;
  changed_at: string;
  change_id: string | null;
};

/** Records lot date events, in the order given, with the id of the card or decision that made them. */
export function addLotEvents(sql: SqlStorage, events: readonly LotDateEvent[], changeId?: string): void {
  for (const e of events) {
    sql.exec(
      `INSERT INTO ${T.lotDateHistory} (lot_id, po, old_date, new_date, changed_at, change_id) VALUES (?, ?, ?, ?, ?, ?)`,
      e.lotId,
      e.po,
      e.oldDate,
      e.newDate,
      e.changedAt,
      changeId ?? null,
    );
  }
}

/**
 * The lot date events, by the date they were applied and then the order they were recorded. With `sinceExclusive`,
 * only those applied after that date: a change on the day of a review was already in it, as in reviewAsks.
 */
export function listLotEvents(sql: SqlStorage, sinceExclusive?: IsoDate): LotEventRecord[] {
  const columns = "lot_id, po, old_date, new_date, changed_at, change_id";
  const cursor =
    sinceExclusive === undefined
      ? sql.exec<LotEventRow>(`SELECT ${columns} FROM ${T.lotDateHistory} ORDER BY changed_at, seq`)
      : sql.exec<LotEventRow>(
          `SELECT ${columns} FROM ${T.lotDateHistory} WHERE changed_at > ? ORDER BY changed_at, seq`,
          sinceExclusive,
        );
  return cursor.toArray().map((row) => ({
    lotId: text(row.lot_id),
    po: text(row.po),
    oldDate: text(row.old_date),
    newDate: text(row.new_date),
    changedAt: text(row.changed_at),
    changeId: textOrNull(row.change_id),
  }));
}

/**
 * How many dates a PO has had, for "the third date on this order": the old date of its earliest recorded event (the
 * date first promised) plus every new date of its events, counted once each. 0 when the PO has no recorded date
 * change. Split rows keep their PO, so their events count toward it.
 */
export function distinctDatesForPo(sql: SqlStorage, po: string): number {
  const first = sql
    .exec<{ old_date: string }>(
      `SELECT old_date FROM ${T.lotDateHistory} WHERE po = ? ORDER BY changed_at, seq LIMIT 1`,
      po,
    )
    .toArray()[0];
  if (first === undefined) return 0;
  const dates = new Set<string>([text(first.old_date)]);
  for (const row of sql.exec<{ new_date: string }>(`SELECT new_date FROM ${T.lotDateHistory} WHERE po = ?`, po)) {
    dates.add(text(row.new_date));
  }
  return dates.size;
}

// ---------------------------------------------------------------------------------------------------------------
// Change cards (the change log)
// ---------------------------------------------------------------------------------------------------------------

export type CardStatus = "pending" | "applied" | "discarded";

/** One change card: the proposed changes, the text they came from, their failed checks and the card's status. */
export interface CardRecord {
  readonly id: string;
  readonly createdAt: EpochMs;
  readonly sourceText: string;
  readonly changes: readonly ChangeInput[];
  readonly checks: readonly Check[];
  readonly status: CardStatus;
}

export interface CardUpdate {
  readonly changes?: readonly ChangeInput[];
  readonly checks?: readonly Check[];
  readonly status?: CardStatus;
}

export interface ListCardsOptions {
  /** Only cards created after this time. */
  readonly since?: EpochMs;
  /** At most this many cards, the newest. */
  readonly limit?: number;
  /** Only cards with this status. */
  readonly status?: CardStatus;
}

type CardRow = {
  id: string;
  created_at: number;
  source_text: string;
  changes_json: string;
  checks_json: string;
  status: string;
};

const CARD_COLUMNS = "id, created_at, source_text, changes_json, checks_json, status";

function cardFrom(row: CardRow): CardRecord {
  return {
    id: text(row.id),
    createdAt: num(row.created_at),
    sourceText: text(row.source_text),
    changes: parseJson<ChangeInput[]>(row.changes_json),
    checks: parseJson<Check[]>(row.checks_json),
    status: text(row.status) as CardStatus,
  };
}

/** Stores a new card (Requirement 8.2). Throws if a card with the same id exists. */
export function insertCard(sql: SqlStorage, card: CardRecord): void {
  sql.exec(
    `INSERT INTO ${T.cards} (${CARD_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`,
    card.id,
    card.createdAt,
    card.sourceText,
    JSON.stringify(card.changes),
    JSON.stringify(card.checks),
    card.status,
  );
}

export function getCard(sql: SqlStorage, id: string): CardRecord | null {
  const row = sql.exec<CardRow>(`SELECT ${CARD_COLUMNS} FROM ${T.cards} WHERE id = ?`, id).toArray()[0];
  return row === undefined ? null : cardFrom(row);
}

/** Changes the given fields of a card. Returns false when there is no card with that id. */
export function updateCard(sql: SqlStorage, id: string, update: CardUpdate): boolean {
  const sets: string[] = [];
  const values: SqlStorageValue[] = [];
  if (update.changes !== undefined) {
    sets.push("changes_json = ?");
    values.push(JSON.stringify(update.changes));
  }
  if (update.checks !== undefined) {
    sets.push("checks_json = ?");
    values.push(JSON.stringify(update.checks));
  }
  if (update.status !== undefined) {
    sets.push("status = ?");
    values.push(update.status);
  }
  if (!exists(sql, T.cards, id)) return false;
  if (sets.length > 0) sql.exec(`UPDATE ${T.cards} SET ${sets.join(", ")} WHERE id = ?`, ...values, id);
  return true;
}

/** The newest pending card, or null. */
export function pendingCard(sql: SqlStorage): CardRecord | null {
  const row = sql
    .exec<CardRow>(
      `SELECT ${CARD_COLUMNS} FROM ${T.cards} WHERE status = 'pending' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .toArray()[0];
  return row === undefined ? null : cardFrom(row);
}

/** Marks every pending card discarded (Requirement 8.3) and returns how many there were. */
export function discardPending(sql: SqlStorage): number {
  const ids = sql.exec<{ id: string }>(`SELECT id FROM ${T.cards} WHERE status = 'pending'`).toArray();
  if (ids.length > 0) sql.exec(`UPDATE ${T.cards} SET status = 'discarded' WHERE status = 'pending'`);
  return ids.length;
}

/** The cards, oldest first, filtered by the options. */
export function listCards(sql: SqlStorage, options: ListCardsOptions = {}): CardRecord[] {
  const where: string[] = [];
  const values: SqlStorageValue[] = [];
  if (options.since !== undefined) {
    where.push("created_at > ?");
    values.push(options.since);
  }
  if (options.status !== undefined) {
    where.push("status = ?");
    values.push(options.status);
  }
  const filter = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  return sql
    .exec<CardRow>(
      `SELECT ${CARD_COLUMNS} FROM (` +
        `SELECT ${CARD_COLUMNS}, rowid AS r FROM ${T.cards} ${filter} ORDER BY created_at DESC, rowid DESC LIMIT ?` +
        `) ORDER BY created_at, r`,
      ...values,
      limitOrAll(options.limit),
    )
    .toArray()
    .map(cardFrom);
}

// ---------------------------------------------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------------------------------------------

export type DecisionType = OptionAction["type"];

/** One applied fix option. `details` is any JSON value the caller chooses, such as the option's action and lot id. */
export interface DecisionRecord<D = unknown> {
  readonly id: string;
  readonly createdAt: EpochMs;
  readonly buildId: string;
  readonly optionType: DecisionType;
  readonly details: D;
}

type DecisionRow = { id: string; created_at: number; build_id: string; option_type: string; details_json: string };

/** Stores a decision. Throws if a decision with the same id exists. */
export function insertDecision(sql: SqlStorage, decision: DecisionRecord): void {
  sql.exec(
    `INSERT INTO ${T.decisions} (id, created_at, build_id, option_type, details_json) VALUES (?, ?, ?, ?, ?)`,
    decision.id,
    decision.createdAt,
    decision.buildId,
    decision.optionType,
    JSON.stringify(decision.details),
  );
}

/** The decisions, oldest first; with `since`, only those made after that time. `D` is the caller's details type. */
export function listDecisions<D = unknown>(
  sql: SqlStorage,
  options: { readonly since?: EpochMs } = {},
): DecisionRecord<D>[] {
  const columns = "id, created_at, build_id, option_type, details_json";
  const cursor =
    options.since === undefined
      ? sql.exec<DecisionRow>(`SELECT ${columns} FROM ${T.decisions} ORDER BY created_at, rowid`)
      : sql.exec<DecisionRow>(
          `SELECT ${columns} FROM ${T.decisions} WHERE created_at > ? ORDER BY created_at, rowid`,
          options.since,
        );
  return cursor.toArray().map((row) => ({
    id: text(row.id),
    createdAt: num(row.created_at),
    buildId: text(row.build_id),
    optionType: text(row.option_type) as DecisionType,
    details: parseJson<D>(row.details_json),
  }));
}

// ---------------------------------------------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------------------------------------------

export type ReviewStatus = "running" | "waiting" | "published" | "rejected" | "expired" | "failed" | "discarded";

/** One weekly review. The newest published review is the baseline (Requirements 13.12 and 13.16). */
export interface ReviewRecord {
  readonly id: string;
  /** The Review_Workflow instance id, or null for the sample's seeded review. */
  readonly instanceId: string | null;
  readonly status: ReviewStatus;
  readonly createdAt: EpochMs;
  readonly publishedAt: EpochMs | null;
  readonly draftText: string | null;
  readonly finalText: string | null;
  /** True when the draft is the code-written template rather than model text. */
  readonly usedTemplate: boolean;
  /** The calculated result the review compared; for a published review, the baseline result. */
  readonly result: CalculatedResult | null;
  readonly diff: readonly BuildDiff[] | null;
  readonly asks: readonly Ask[] | null;
}

/** A new review: the id, status and creation time, and any other fields (missing ones are stored empty). */
export type NewReview = Pick<ReviewRecord, "id" | "status" | "createdAt"> &
  Partial<Omit<ReviewRecord, "id" | "status" | "createdAt">>;

/** The fields updateReview can change. A field set to null is cleared; a missing field is left as it is. */
export type ReviewUpdate = Partial<Omit<ReviewRecord, "id" | "createdAt">>;

type ReviewRow = {
  id: string;
  instance_id: string | null;
  status: string;
  created_at: number;
  published_at: number | null;
  draft_text: string | null;
  final_text: string | null;
  used_template: number;
  result_json: string | null;
  diff_json: string | null;
  asks_json: string | null;
};

const REVIEW_COLUMNS =
  "id, instance_id, status, created_at, published_at, draft_text, final_text, used_template, result_json, " +
  "diff_json, asks_json";

// Each updatable field's column and how its value is stored.
type ReviewFieldMap = {
  readonly [K in keyof ReviewUpdate]-?: readonly [column: string, encode: (v: ReviewUpdate[K]) => SqlStorageValue];
};

const REVIEW_FIELDS: ReviewFieldMap = {
  instanceId: ["instance_id", (v) => v ?? null],
  status: ["status", (v) => v ?? null],
  publishedAt: ["published_at", (v) => v ?? null],
  draftText: ["draft_text", (v) => v ?? null],
  finalText: ["final_text", (v) => v ?? null],
  usedTemplate: ["used_template", (v) => (v === true ? 1 : 0)],
  result: ["result_json", jsonOrNull],
  diff: ["diff_json", jsonOrNull],
  asks: ["asks_json", jsonOrNull],
};

function reviewFrom(row: ReviewRow): ReviewRecord {
  return {
    id: text(row.id),
    instanceId: textOrNull(row.instance_id),
    status: text(row.status) as ReviewStatus,
    createdAt: num(row.created_at),
    publishedAt: numOrNull(row.published_at),
    draftText: textOrNull(row.draft_text),
    finalText: textOrNull(row.final_text),
    usedTemplate: num(row.used_template) === 1,
    result: parseJsonOrNull<CalculatedResult>(row.result_json),
    diff: parseJsonOrNull<BuildDiff[]>(row.diff_json),
    asks: parseJsonOrNull<Ask[]>(row.asks_json),
  };
}

/** Stores a new review. Throws if a review with the same id exists. */
export function insertReview(sql: SqlStorage, review: NewReview): void {
  sql.exec(
    `INSERT INTO ${T.reviews} (${REVIEW_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    review.id,
    review.instanceId ?? null,
    review.status,
    review.createdAt,
    review.publishedAt ?? null,
    review.draftText ?? null,
    review.finalText ?? null,
    review.usedTemplate === true ? 1 : 0,
    jsonOrNull(review.result),
    jsonOrNull(review.diff),
    jsonOrNull(review.asks),
  );
}

/** Changes the given fields of a review. Returns false when there is no review with that id. */
export function updateReview(sql: SqlStorage, id: string, update: ReviewUpdate): boolean {
  const sets: string[] = [];
  const values: SqlStorageValue[] = [];
  for (const key of Object.keys(REVIEW_FIELDS) as (keyof ReviewUpdate)[]) {
    if (update[key] === undefined) continue;
    const [column, encode] = REVIEW_FIELDS[key] as readonly [string, (v: unknown) => SqlStorageValue];
    sets.push(`${column} = ?`);
    values.push(encode(update[key]));
  }
  if (!exists(sql, T.reviews, id)) return false;
  if (sets.length > 0) sql.exec(`UPDATE ${T.reviews} SET ${sets.join(", ")} WHERE id = ?`, ...values, id);
  return true;
}

export function getReview(sql: SqlStorage, id: string): ReviewRecord | null {
  const row = sql.exec<ReviewRow>(`SELECT ${REVIEW_COLUMNS} FROM ${T.reviews} WHERE id = ?`, id).toArray()[0];
  return row === undefined ? null : reviewFrom(row);
}

/** The newest review that is running or waiting for approval, or null (Requirement 13.2). */
export function activeReview(sql: SqlStorage): ReviewRecord | null {
  const row = sql
    .exec<ReviewRow>(
      `SELECT ${REVIEW_COLUMNS} FROM ${T.reviews} WHERE status IN ('running', 'waiting') ` +
        `ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .toArray()[0];
  return row === undefined ? null : reviewFrom(row);
}

/** The baseline: the newest published review, by publish time, or null when none is published. */
export function latestPublished(sql: SqlStorage): ReviewRecord | null {
  const row = sql
    .exec<ReviewRow>(
      `SELECT ${REVIEW_COLUMNS} FROM ${T.reviews} WHERE status = 'published' ` +
        `ORDER BY published_at DESC, created_at DESC, rowid DESC LIMIT 1`,
    )
    .toArray()[0];
  return row === undefined ? null : reviewFrom(row);
}

/** The newest `limit` reviews by creation time, oldest first. */
export function listReviews(sql: SqlStorage, limit: number): ReviewRecord[] {
  return sql
    .exec<ReviewRow>(
      `SELECT ${REVIEW_COLUMNS} FROM (` +
        `SELECT ${REVIEW_COLUMNS}, rowid AS r FROM ${T.reviews} ORDER BY created_at DESC, rowid DESC LIMIT ?` +
        `) ORDER BY created_at, r`,
      checkLimit(limit),
    )
    .toArray()
    .map(reviewFrom);
}

// ---------------------------------------------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------------------------------------------

export type ChatRole = "user" | "assistant";

/** Flags on a chat message. `replaced` marks an explanation replaced by the template after a failed fact check;
 * `unverifiedNumbers` lists what an answer's fact check couldn't match (Requirements 10.5 and 10.6). */
export interface ChatMeta {
  readonly replaced?: boolean;
  readonly unverifiedNumbers?: readonly string[];
  readonly [key: string]: unknown;
}

export interface ChatRecord {
  readonly id: string;
  readonly createdAt: EpochMs;
  readonly role: ChatRole;
  readonly text: string;
  /** What the message is, for example "update", "question", "answer", "explanation" or "notice". */
  readonly kind: string;
  readonly meta: ChatMeta;
}

/** A new chat message. A missing `meta` is stored as {}. */
export type NewChatMessage = Omit<ChatRecord, "meta"> & { readonly meta?: ChatMeta };

export interface ChatUpdate {
  readonly text?: string;
  readonly kind?: string;
  /** Replaces the whole meta object. */
  readonly meta?: ChatMeta;
}

type ChatRow = { id: string; created_at: number; role: string; text: string; kind: string; meta_json: string };

const CHAT_COLUMNS = "id, created_at, role, text, kind, meta_json";

/** Stores a chat message, then deletes all but the newest CHAT_KEEP messages. */
export function addChatMessage(sql: SqlStorage, message: NewChatMessage): void {
  sql.exec(
    `INSERT INTO ${T.chatMessages} (${CHAT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`,
    message.id,
    message.createdAt,
    message.role,
    message.text,
    message.kind,
    JSON.stringify(message.meta ?? {}),
  );
  sql.exec(
    `DELETE FROM ${T.chatMessages} WHERE rowid IN (` +
      `SELECT rowid FROM ${T.chatMessages} ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
    CHAT_KEEP,
  );
}

/** Changes the given fields of a chat message. Returns false when there is no message with that id. */
export function updateChatMessage(sql: SqlStorage, id: string, update: ChatUpdate): boolean {
  const sets: string[] = [];
  const values: SqlStorageValue[] = [];
  if (update.text !== undefined) {
    sets.push("text = ?");
    values.push(update.text);
  }
  if (update.kind !== undefined) {
    sets.push("kind = ?");
    values.push(update.kind);
  }
  if (update.meta !== undefined) {
    sets.push("meta_json = ?");
    values.push(JSON.stringify(update.meta));
  }
  if (!exists(sql, T.chatMessages, id)) return false;
  if (sets.length > 0) sql.exec(`UPDATE ${T.chatMessages} SET ${sets.join(", ")} WHERE id = ?`, ...values, id);
  return true;
}

/** The newest `limit` chat messages, oldest first. */
export function listChat(sql: SqlStorage, limit: number): ChatRecord[] {
  return sql
    .exec<ChatRow>(
      `SELECT ${CHAT_COLUMNS} FROM (` +
        `SELECT ${CHAT_COLUMNS}, rowid AS r FROM ${T.chatMessages} ORDER BY created_at DESC, rowid DESC LIMIT ?` +
        `) ORDER BY created_at, r`,
      checkLimit(limit),
    )
    .toArray()
    .map((row) => ({
      id: text(row.id),
      createdAt: num(row.created_at),
      role: text(row.role) as ChatRole,
      text: text(row.text),
      kind: text(row.kind),
      meta: parseJson<ChatMeta>(row.meta_json),
    }));
}

// ---------------------------------------------------------------------------------------------------------------
// AI usage
// ---------------------------------------------------------------------------------------------------------------

/** The visitor's ledger for one UTC day, with the number of model calls made that day. */
export interface UsageRow {
  /** `ledger.day` is the row's key. */
  readonly ledger: LedgerState;
  readonly calls: number;
}

/** One model call's numbers, with no text (Requirement 22.6). */
export interface CallRecord extends UsageRecord {
  /** The UTC day of the call. */
  readonly day: IsoDate;
}

type UsageDbRow = { day: string; neurons: number; calls: number; reserved_json: string };

type CallRow = {
  day: string;
  kind: string;
  prompt_tokens: number;
  completion_tokens: number;
  neurons: number;
  ms: number;
  estimated: number;
};

/** The visitor's usage row for `day`, or null when nothing was recorded that day. */
export function getUsageRow(sql: SqlStorage, day: IsoDate): UsageRow | null {
  const row = sql
    .exec<UsageDbRow>(`SELECT day, neurons, calls, reserved_json FROM ${T.aiUsage} WHERE day = ?`, day)
    .toArray()[0];
  if (row === undefined) return null;
  return {
    ledger: {
      day: text(row.day),
      committed: num(row.neurons),
      reserved: parseJson<Record<string, number>>(row.reserved_json),
    },
    calls: num(row.calls),
  };
}

/** Stores the usage row for `row.ledger.day`, replacing any row for that day. */
export function putUsageRow(sql: SqlStorage, row: UsageRow): void {
  sql.exec(
    `INSERT INTO ${T.aiUsage} (day, neurons, calls, reserved_json) VALUES (?, ?, ?, ?) ` +
      `ON CONFLICT (day) DO UPDATE SET neurons = excluded.neurons, calls = excluded.calls, ` +
      `reserved_json = excluded.reserved_json`,
    row.ledger.day,
    row.ledger.committed,
    row.calls,
    JSON.stringify(row.ledger.reserved),
  );
}

/** Records one model call, then deletes all but the newest CALLS_KEEP records. */
export function addCallRecord(sql: SqlStorage, record: CallRecord): void {
  sql.exec(
    `INSERT INTO ${T.aiCalls} (day, kind, prompt_tokens, completion_tokens, neurons, ms, estimated) ` +
      `VALUES (?, ?, ?, ?, ?, ?, ?)`,
    record.day,
    record.kind,
    record.promptTokens,
    record.completionTokens,
    record.neurons,
    record.ms,
    record.estimated ? 1 : 0,
  );
  sql.exec(
    `DELETE FROM ${T.aiCalls} WHERE id IN (SELECT id FROM ${T.aiCalls} ORDER BY id DESC LIMIT -1 OFFSET ?)`,
    CALLS_KEEP,
  );
}

/** The newest `limit` call records, oldest first. */
export function listCallRecords(sql: SqlStorage, limit: number): CallRecord[] {
  return sql
    .exec<CallRow>(
      `SELECT day, kind, prompt_tokens, completion_tokens, neurons, ms, estimated FROM (` +
        `SELECT * FROM ${T.aiCalls} ORDER BY id DESC LIMIT ?) ORDER BY id`,
      checkLimit(limit),
    )
    .toArray()
    .map((row) => ({
      day: text(row.day),
      kind: text(row.kind) as CallKind,
      promptTokens: num(row.prompt_tokens),
      completionTokens: num(row.completion_tokens),
      neurons: num(row.neurons),
      ms: num(row.ms),
      estimated: num(row.estimated) === 1,
    }));
}

// ---------------------------------------------------------------------------------------------------------------
// Reset
// ---------------------------------------------------------------------------------------------------------------

/**
 * Deletes the plan, the lot date history, the change cards, the decisions, the reviews and the chat (Requirement
 * 2.7), and clears the meta row's plan fields: hasPlan, d0, loadedAt and the weekly scheduleId. It keeps the AI
 * usage and call records (Requirement 2.9), the latest activity time and the idle check's schedule id. The caller
 * cancels the weekly schedule itself and stops any active review first.
 */
export function clearPlanData(sql: SqlStorage): void {
  for (const table of [...PLAN_TABLES, T.lotDateHistory, T.cards, T.decisions, T.reviews, T.chatMessages]) {
    sql.exec(`DELETE FROM ${table}`);
  }
  sql.exec(`UPDATE ${T.planMeta} SET has_plan = 0, d0 = NULL, loaded_at = NULL, schedule_id = NULL WHERE id = 1`);
}
