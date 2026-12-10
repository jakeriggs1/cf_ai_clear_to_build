// Feature: clear-to-build, Property 15: Applying changes is atomic and conserves quantities
//
// Validates: Requirements 8.6, 8.7, 8.8, 11.13
//
// The generators make resolved change sets that are valid against a generated plan: 1 to 5 changes of all seven
// types, naming each open lot at most once, with splits that add up to the open quantity, receipts no larger than
// what is open, whole quantities above zero and real dates. Two changes to one build are allowed (the later wins).
//
// applyChanges leaves the 365-day range, the 5-change limit and receipts dated after the as-of date to
// validateChanges, so dates here go up to 400 days from the as-of date and receipts can be dated after it.
//
// The checks:
//
// - a set applied at once gives the same plan, history and receipts as its changes applied one at a time;
// - each change does what its type says and nothing else: a split keeps each PO's open quantity, a receipt moves
//   exactly its quantity from the lot to stock and closes the lot at zero, only a full supplier receipt adds a
//   receipt record, and only date changes (one event) and splits (one event per row) add history;
// - lots and builds no change names are unchanged, and lot ids stay unique;
// - a set with one invalid change throws a ChangeError with that change's index, and the deep-frozen input plan is
//   still equal to a copy taken before;
// - a transfer option takes exactly its quantity off the sender's stock and adds one open transfer lot of that
//   quantity at the receiver, and a first-in-line option ranks exactly its partner and part.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyChanges, applyOption, ChangeError } from "../../src/engine/apply";
import type { ApplyResult } from "../../src/engine/apply";
import { CHANGE_TYPES, MAX_CHANGES } from "../../src/engine/changes";
import type { ChangeType, OptionAction, ResolvedChange } from "../../src/engine/changes";
import { addDays, toDay } from "../../src/engine/dates";
import type { Build, IsoDate, Lot, LotDateEvent, Plan, Receipt, Stock } from "../../src/engine/types";
import { arbPlan, arbPlanWith } from "./support/arbitraries";
import type { GeneratedPlan } from "./support/arbitraries";

const NUM_RUNS = 200;

const MAX = MAX_CHANGES;

// Dates in changes are up to this many days before or after the as-of date.
const DATE_SPREAD = 400;

const LOT_TYPES: ReadonlySet<ChangeType> = new Set<ChangeType>(["lot_date", "lot_split", "lot_qty", "lot_received"]);

const PLAN_KEYS = [
  "partners",
  "lanes",
  "suppliers",
  "parts",
  "rackTypes",
  "builds",
  "stock",
  "lots",
  "receipts",
  "firstInLine",
] as const satisfies readonly (keyof Plan)[];

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------

// Freezes a value and everything inside it, so any write to it throws a TypeError.
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

// A deep-frozen copy of the plan to apply changes to, and a plain copy to compare it with afterwards.
function frozenAndSnapshot(plan: Plan): { frozen: Plan; snapshot: Plan } {
  return { frozen: deepFreeze(structuredClone(plan)), snapshot: structuredClone(plan) };
}

// What a call throws, or undefined when it returns.
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

function openLots(plan: Plan): Lot[] {
  return plan.lots.filter((l) => l.status === "open" && l.qtyOpen > 0);
}

// Open lots with enough units to split into at least two deliveries of one or more.
function splittable(lots: readonly Lot[]): Lot[] {
  return lots.filter((l) => l.qtyOpen >= 2);
}

function lotIdOf(c: ResolvedChange): string | null {
  switch (c.type) {
    case "lot_date":
    case "lot_split":
    case "lot_qty":
    case "lot_received":
      return c.lotId;
    default:
      return null;
  }
}

function buildIdOf(c: ResolvedChange): string | null {
  return c.type === "build_start" || c.type === "build_racks" ? c.buildId : null;
}

// A copy of a lot change that names another lot.
function withLotId(c: ResolvedChange, lotId: string): ResolvedChange {
  switch (c.type) {
    case "lot_date":
    case "lot_split":
    case "lot_qty":
    case "lot_received":
      return { ...c, lotId };
    default:
      throw new Error(`A ${c.type} change names no lot`);
  }
}

function lotById(plan: Plan, id: string): Lot {
  const lot = plan.lots.find((l) => l.id === id);
  if (lot === undefined) throw new Error(`The plan has no lot ${id}`);
  return lot;
}

// The highest n of any lot id `${po}.n`, or 0 when there is none.
function highestSuffix(lots: readonly Lot[], po: string): number {
  let max = 0;
  for (const lot of lots) {
    if (!lot.id.startsWith(po + ".")) continue;
    const rest = lot.id.slice(po.length + 1);
    if (/^\d+$/.test(rest)) max = Math.max(max, Number(rest));
  }
  return max;
}

// The highest n of any lot id or PO "TR-n", or 0 when there is none.
function highestTransfer(lots: readonly Lot[]): number {
  let max = 0;
  for (const lot of lots) {
    for (const text of [lot.id, lot.po]) {
      const match = /^TR-(\d+)$/.exec(text);
      if (match !== null) max = Math.max(max, Number(match[1]));
    }
  }
  return max;
}

function pairKey(partnerId: string, partId: string): string {
  return JSON.stringify([partnerId, partId]);
}

// Stock on hand by partner and part, sorted, so two stock lists compare without regard to row order.
function stockEntries(stock: ReadonlyMap<string, number> | readonly Stock[]): [string, number][] {
  const map = Array.isArray(stock)
    ? new Map((stock as readonly Stock[]).map((s) => [pairKey(s.partnerId, s.partId), s.onHand]))
    : (stock as ReadonlyMap<string, number>);
  return [...map].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function onHandOf(plan: Plan, partnerId: string, partId: string): number {
  return plan.stock.find((s) => s.partnerId === partnerId && s.partId === partId)?.onHand ?? 0;
}

// The open quantity of each PO, sorted by PO.
function openByPo(lots: readonly Lot[]): [string, number][] {
  const totals = new Map<string, number>();
  for (const lot of lots) {
    if (lot.status === "open") totals.set(lot.po, (totals.get(lot.po) ?? 0) + lot.qtyOpen);
  }
  return [...totals].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function expectUniqueLotIds(lots: readonly Lot[]): void {
  const ids = lots.map((l) => l.id);
  expect(new Set(ids).size).toBe(ids.length);
}

// Every part of the plan except `changed` is deep-equal before and after.
function expectSameExcept(before: Plan, after: Plan, changed: readonly (keyof Plan)[]): void {
  for (const key of PLAN_KEYS) {
    if (!changed.includes(key)) expect(after[key], key).toStrictEqual(before[key]);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Valid change sets
// ---------------------------------------------------------------------------------------------------------------

// Plans in which every change type can be made: at least one open lot that can be split.
const richPlanArb: fc.Arbitrary<GeneratedPlan> = arbPlanWith({ minLots: 1 }).filter(
  (gp) => splittable(openLots(gp.plan)).length > 0,
);

// The default plan shape, which may have no open lots, or a rich one.
const anyPlanArb: fc.Arbitrary<GeneratedPlan> = fc.oneof(arbPlan, richPlanArb);

// The change types a plan has the rows for, when changes may name only `lots`.
function typesFor(plan: Plan, lots: readonly Lot[]): ChangeType[] {
  return CHANGE_TYPES.filter((type) => {
    if (type === "lot_split") return splittable(lots).length > 0;
    if (LOT_TYPES.has(type)) return lots.length > 0;
    if (type === "build_start" || type === "build_racks") return plan.builds.length > 0;
    return plan.parts.length > 0 && plan.partners.length > 0;
  });
}

function dateArb(asOf: IsoDate): fc.Arbitrary<IsoDate> {
  return fc.integer({ min: -DATE_SPREAD, max: DATE_SPREAD }).map((n) => addDays(asOf, n));
}

// The date the changes are applied.
function atArb(asOf: IsoDate): fc.Arbitrary<IsoDate> {
  return fc.integer({ min: 0, max: 30 }).map((n) => addDays(asOf, n));
}

// One valid change of `type` that names one of `lots`, if it names a lot. The plan must have the rows for it (see
// typesFor).
function arbChange(gp: GeneratedPlan, type: ChangeType, lots: readonly Lot[]): fc.Arbitrary<ResolvedChange> {
  const { plan, asOf } = gp;
  const date = dateArb(asOf);
  const qty = fc.integer({ min: 1, max: 100_000 });

  switch (type) {
    case "lot_date":
      return fc.constantFrom(...lots).chain((lot) =>
        // Sometimes the lot's own date: the change still records a history event.
        fc
          .oneof({ weight: 4, arbitrary: date }, { weight: 1, arbitrary: fc.constant(lot.date) })
          .map((newDate): ResolvedChange => ({ type: "lot_date", lotId: lot.id, newDate })),
      );

    case "lot_split":
      return fc.constantFrom(...splittable(lots)).chain((lot) =>
        fc.integer({ min: 2, max: Math.min(4, lot.qtyOpen) }).chain((n) =>
          fc
            .record({
              // Each delivery gets 1, plus a share of the other qtyOpen - n units cut at these points.
              cuts: fc.array(fc.integer({ min: 0, max: lot.qtyOpen - n }), { minLength: n - 1, maxLength: n - 1 }),
              dates: fc.array(date, { minLength: n, maxLength: n }),
            })
            .map(({ cuts, dates }): ResolvedChange => {
              const bounds = [0, ...[...cuts].sort((a, b) => a - b), lot.qtyOpen - n];
              const splits = dates.map((d, i) => ({ qty: 1 + bounds[i + 1] - bounds[i], date: d }));
              return { type: "lot_split", lotId: lot.id, splits };
            }),
        ),
      );

    case "lot_qty":
      return fc
        .record({ lot: fc.constantFrom(...lots), newQty: qty })
        .map(({ lot, newQty }): ResolvedChange => ({ type: "lot_qty", lotId: lot.id, newQty }));

    case "lot_received":
      return fc.constantFrom(...lots).chain((lot) =>
        fc
          .record({
            // Half the time the whole open quantity, a receipt in full.
            qty: fc.oneof(fc.constant(lot.qtyOpen), fc.integer({ min: 1, max: lot.qtyOpen })),
            receivedDate: date,
          })
          .map(({ qty: received, receivedDate }): ResolvedChange => ({
            type: "lot_received",
            lotId: lot.id,
            qty: received,
            receivedDate,
          })),
      );

    case "new_lot": {
      // A new PO from a small range, so two new lots on one new PO come up, or a supplier PO the plan has.
      const newPo = fc.integer({ min: 5000, max: 5004 }).map((n) => `PO-${n}`);
      const planPos = [...new Set(plan.lots.filter((l) => l.kind === "supplier").map((l) => l.po))];
      return fc
        .record({
          po: planPos.length > 0 ? fc.oneof(newPo, fc.constantFrom(...planPos)) : newPo,
          part: fc.constantFrom(...plan.parts),
          partner: fc.constantFrom(...plan.partners),
          qty,
          date,
        })
        .map(
          ({ po, part, partner, qty: lotQty, date: promised }): ResolvedChange => ({
            type: "new_lot",
            po,
            partId: part.id,
            partnerId: partner.id,
            supplierId: part.supplierId,
            qty: lotQty,
            date: promised,
          }),
        );
    }

    case "build_start":
      return fc
        .record({ build: fc.constantFrom(...plan.builds), newDate: date })
        .map(({ build, newDate }): ResolvedChange => ({ type: "build_start", buildId: build.id, newDate }));

    case "build_racks":
      return fc
        .record({ build: fc.constantFrom(...plan.builds), racks: fc.integer({ min: 1, max: 50 }) })
        .map(({ build, racks }): ResolvedChange => ({ type: "build_racks", buildId: build.id, racks }));
  }
}

// Two changes name the same lot.
function sameLot(a: ResolvedChange, b: ResolvedChange): boolean {
  const id = lotIdOf(a);
  return id !== null && id === lotIdOf(b);
}

// A valid list of changes that names each open lot at most once, and never `exclude`.
function arbChangeList(
  gp: GeneratedPlan,
  minLength: number,
  maxLength: number,
  exclude: string | null = null,
): fc.Arbitrary<ResolvedChange[]> {
  const lots = openLots(gp.plan).filter((l) => l.id !== exclude);
  const types = typesFor(gp.plan, lots);
  const one = fc.constantFrom(...types).chain((type) => arbChange(gp, type, lots));
  return fc.uniqueArray(one, { minLength, maxLength, comparator: sameLot });
}

interface ValidSet {
  readonly gp: GeneratedPlan;
  readonly changes: ResolvedChange[];
  readonly at: IsoDate;
}

const validSetArb: fc.Arbitrary<ValidSet> = anyPlanArb.chain((gp) =>
  fc.record({ gp: fc.constant(gp), changes: arbChangeList(gp, 1, MAX), at: atArb(gp.asOf) }),
);

interface Step {
  readonly before: Plan;
  readonly change: ResolvedChange;
  readonly result: ApplyResult;
}

// Applies the changes one at a time, each in its own call.
function oneAtATime(plan: Plan, changes: readonly ResolvedChange[], at: IsoDate) {
  const steps: Step[] = [];
  const history: LotDateEvent[] = [];
  const receipts: Receipt[] = [];
  let current = plan;
  for (const change of changes) {
    const result = applyChanges(current, [change], at);
    steps.push({ before: current, change, result });
    history.push(...result.history);
    receipts.push(...result.receipts);
    current = result.plan;
  }
  return { steps, plan: current, history, receipts };
}

// What one change should do to the plan it is applied to, checked against what it did. Every part of the plan the
// change doesn't name must be unchanged.
function checkStep({ before, change, result }: Step, at: IsoDate): void {
  const after = result.plan;
  expectSameExcept(before, after, ["builds", "stock", "lots", "receipts"]);
  expectUniqueLotIds(after.lots);

  const lots: Lot[] = [...before.lots];
  const builds: Build[] = [...before.builds];
  const stock = new Map(stockEntries(before.stock));
  let history: LotDateEvent[] = [];
  let receipts: Receipt[] = [];

  const beforeIds = new Set(before.lots.map((l) => l.id));
  const newLots = after.lots.filter((l) => !beforeIds.has(l.id));
  const lotIndex = (id: string): number => {
    const i = before.lots.findIndex((l) => l.id === id);
    if (i < 0) throw new Error(`The change names lot ${id}, which the plan doesn't have`);
    return i;
  };
  const buildIndex = (id: string): number => {
    const i = before.builds.findIndex((b) => b.id === id);
    if (i < 0) throw new Error(`The change names build ${id}, which the plan doesn't have`);
    return i;
  };

  switch (change.type) {
    case "lot_date": {
      const i = lotIndex(change.lotId);
      const lot = before.lots[i];
      lots[i] = { ...lot, date: change.newDate };
      history = [{ lotId: lot.id, po: lot.po, oldDate: lot.date, newDate: change.newDate, changedAt: at }];
      expect(newLots).toEqual([]);
      break;
    }

    case "lot_split": {
      const i = lotIndex(change.lotId);
      const lot = before.lots[i];
      // The lot is gone, and one new row per delivery holds exactly its open quantity.
      expect(after.lots.some((l) => l.id === lot.id)).toBe(false);
      expect(newLots).toHaveLength(change.splits.length);
      expect(newLots.reduce((sum, l) => sum + l.qtyOpen, 0)).toBe(lot.qtyOpen);
      // Every PO's open quantity is the same as before.
      expect(openByPo(after.lots)).toEqual(openByPo(before.lots));

      // The rows replace the lot, numbered after the highest `${po}.n` in the plan.
      const highest = highestSuffix(before.lots, lot.po);
      const rows = change.splits.map(
        (s, k): Lot => ({ ...lot, id: `${lot.po}.${highest + k + 1}`, qtyOpen: s.qty, date: s.date, status: "open" }),
      );
      lots.splice(i, 1, ...rows);
      history = rows.map((row) => ({ lotId: row.id, po: lot.po, oldDate: lot.date, newDate: row.date, changedAt: at }));
      break;
    }

    case "lot_qty": {
      const i = lotIndex(change.lotId);
      lots[i] = { ...before.lots[i], qtyOpen: change.newQty };
      expect(newLots).toEqual([]);
      break;
    }

    case "lot_received": {
      const i = lotIndex(change.lotId);
      const lot = before.lots[i];
      const remaining = lot.qtyOpen - change.qty;

      // Exactly the received quantity moves from the lot to the partner's stock, and the lot closes at zero.
      expect(onHandOf(after, lot.partnerId, lot.partId)).toBe(onHandOf(before, lot.partnerId, lot.partId) + change.qty);
      const afterLot = lotById(after, lot.id);
      expect(afterLot.qtyOpen).toBe(remaining);
      expect(afterLot.status).toBe(remaining === 0 ? "closed" : "open");

      lots[i] = remaining > 0 ? { ...lot, qtyOpen: remaining } : { ...lot, qtyOpen: 0, status: "closed" };
      const key = pairKey(lot.partnerId, lot.partId);
      stock.set(key, (stock.get(key) ?? 0) + change.qty);
      // Only the last of a supplier lot adds a receipt to the supplier's record.
      if (remaining === 0 && lot.kind === "supplier") {
        receipts = [
          {
            supplierId: lot.supplierId,
            lotRef: lot.id,
            firstPromised: lot.firstPromised,
            receivedDate: change.receivedDate,
            daysLate: Math.max(0, toDay(change.receivedDate) - toDay(lot.firstPromised)),
          },
        ];
      }
      expect(newLots).toEqual([]);
      break;
    }

    case "new_lot": {
      // The PO is the lot id unless a lot is on that PO already; then it is the next `${po}.n`.
      const poInUse = before.lots.some((l) => l.po === change.po);
      const id = poInUse ? `${change.po}.${highestSuffix(before.lots, change.po) + 1}` : change.po;
      lots.push({
        id,
        po: change.po,
        kind: "supplier",
        supplierId: change.supplierId,
        partId: change.partId,
        partnerId: change.partnerId,
        qtyOpen: change.qty,
        date: change.date,
        firstPromised: change.date,
        status: "open",
      });
      expect(newLots.map((l) => l.id)).toEqual([id]);
      break;
    }

    case "build_start": {
      const i = buildIndex(change.buildId);
      builds[i] = { ...before.builds[i], plannedStart: change.newDate };
      expect(newLots).toEqual([]);
      break;
    }

    case "build_racks": {
      const i = buildIndex(change.buildId);
      builds[i] = { ...before.builds[i], racks: change.racks };
      expect(newLots).toEqual([]);
      break;
    }
  }

  expect(after.lots).toStrictEqual(lots);
  expect(after.builds).toStrictEqual(builds);
  // One stock row per partner and part, with the expected amounts.
  expect(new Set(after.stock.map((s) => pairKey(s.partnerId, s.partId))).size).toBe(after.stock.length);
  expect(stockEntries(after.stock)).toEqual(stockEntries(stock));
  expect(result.history).toStrictEqual(history);
  expect(result.receipts).toStrictEqual(receipts);
  expect(after.receipts).toStrictEqual([...before.receipts, ...receipts]);
}

// ---------------------------------------------------------------------------------------------------------------
// Invalid change sets
// ---------------------------------------------------------------------------------------------------------------

/** A change set whose change at `index` can't be applied after the ones before it. */
interface BadSet {
  readonly gp: GeneratedPlan;
  readonly changes: ResolvedChange[];
  readonly index: number;
  readonly at: IsoDate;
}

// Ids no generated plan has and no change in a valid set creates: plan ids are PO-4401 to PO-4499 with their
// `.n` rows, TR-1 to TR-8, B01 to B07, A to E, P1 to P3 and S1 to S3, and new lots use PO-5000 to PO-5004 or a plan
// PO. The filter makes sure of it for any plan.
function unknownArb(candidates: readonly string[], existing: readonly string[]): fc.Arbitrary<string> {
  return fc.constantFrom(...candidates.filter((c) => !existing.includes(c)));
}
const UNKNOWN_LOTS = ["PO-9999", "PO-0001", "po-4401", " PO-4401", "TR-999", ""];
const UNKNOWN_BUILDS = ["B99", "B00", "b01", "BUILD-1", ""];
const UNKNOWN_PARTS = ["ZZ", "a", "PART-9", ""];
const UNKNOWN_PARTNERS = ["P0", "P9", "p1", ""];
const UNKNOWN_SUPPLIERS = ["S0", "S9", "s1", ""];

// Zero, a negative whole number, or a fraction.
const badQtyArb: fc.Arbitrary<number> = fc.oneof(
  fc.constant(0),
  fc.integer({ min: -1000, max: -1 }),
  fc.integer({ min: -100, max: 100 }).map((n) => n + 0.5),
);

interface BadKind {
  readonly what: string;
  readonly planArb: fc.Arbitrary<GeneratedPlan>;
  /** The change types this mutation can break. */
  readonly types: readonly ChangeType[];
  /** Breaks one valid change of one of `types`. */
  readonly mutate: (plan: Plan, change: ResolvedChange) => fc.Arbitrary<ResolvedChange>;
}

// Plans with a closed lot and an open one.
const closedPlanArb: fc.Arbitrary<GeneratedPlan> = arbPlanWith({ minLots: 2 }).filter(
  (gp) => gp.plan.lots.some((l) => l.status === "closed") && openLots(gp.plan).length > 0,
);

const BAD_KINDS: readonly BadKind[] = [
  {
    what: "an unknown lot, build, part, partner or supplier id",
    planArb: anyPlanArb,
    types: CHANGE_TYPES,
    mutate: (plan, c) => {
      switch (c.type) {
        case "lot_date":
        case "lot_split":
        case "lot_qty":
        case "lot_received":
          return unknownArb(UNKNOWN_LOTS, plan.lots.map((l) => l.id)).map((id) => withLotId(c, id));
        case "build_start":
        case "build_racks":
          return unknownArb(UNKNOWN_BUILDS, plan.builds.map((b) => b.id)).map(
            (buildId): ResolvedChange => ({ ...c, buildId }),
          );
        case "new_lot":
          return fc.oneof(
            unknownArb(UNKNOWN_PARTS, plan.parts.map((p) => p.id)).map((partId): ResolvedChange => ({ ...c, partId })),
            unknownArb(UNKNOWN_PARTNERS, plan.partners.map((p) => p.id)).map(
              (partnerId): ResolvedChange => ({ ...c, partnerId }),
            ),
            unknownArb(UNKNOWN_SUPPLIERS, plan.suppliers.map((s) => s.id)).map(
              (supplierId): ResolvedChange => ({ ...c, supplierId }),
            ),
          );
      }
    },
  },
  {
    what: "a lot that is closed",
    planArb: closedPlanArb,
    types: [...LOT_TYPES],
    mutate: (plan, c) =>
      fc.constantFrom(...plan.lots.filter((l) => l.status === "closed")).map((lot) => withLotId(c, lot.id)),
  },
  {
    what: "a split that doesn't add up to the open quantity",
    planArb: richPlanArb,
    types: ["lot_split"],
    mutate: (_plan, c) => {
      if (c.type !== "lot_split") throw new Error("expected a split");
      // One delivery's quantity moved up or down by 1 or more, staying a whole number above zero.
      return fc
        .record({ i: fc.nat({ max: c.splits.length - 1 }), delta: fc.integer({ min: 1, max: 60 }), up: fc.boolean() })
        .map(({ i, delta, up }): ResolvedChange => {
          const splits = c.splits.map((s, k) => {
            if (k !== i) return { ...s };
            return { ...s, qty: up || s.qty === 1 ? s.qty + delta : Math.max(1, s.qty - delta) };
          });
          return { ...c, splits };
        });
    },
  },
  {
    what: "a receipt for more than the open quantity",
    planArb: richPlanArb,
    types: ["lot_received"],
    mutate: (plan, c) => {
      if (c.type !== "lot_received") throw new Error("expected a receipt");
      const open = lotById(plan, c.lotId).qtyOpen;
      return fc
        .oneof(fc.constant(1), fc.integer({ min: 1, max: 100 }))
        .map((extra): ResolvedChange => ({ ...c, qty: open + extra }));
    },
  },
  {
    what: "a quantity that is zero, negative or fractional",
    planArb: anyPlanArb,
    types: ["lot_split", "lot_qty", "lot_received", "new_lot", "build_racks"],
    mutate: (_plan, c) => {
      switch (c.type) {
        case "lot_split":
          return fc.record({ i: fc.nat({ max: c.splits.length - 1 }), qty: badQtyArb }).map(
            ({ i, qty }): ResolvedChange => ({
              ...c,
              splits: c.splits.map((s, k) => (k === i ? { ...s, qty } : { ...s })),
            }),
          );
        case "lot_qty":
          return badQtyArb.map((newQty): ResolvedChange => ({ ...c, newQty }));
        case "lot_received":
        case "new_lot":
          return badQtyArb.map((qty): ResolvedChange => ({ ...c, qty }));
        case "build_racks":
          return badQtyArb.map((racks): ResolvedChange => ({ ...c, racks }));
        default:
          throw new Error(`A ${c.type} change has no quantity`);
      }
    },
  },
];

// A plan, 0 to 4 valid changes, and one broken change put among them.
function arbBadSet(kind: BadKind): fc.Arbitrary<BadSet> {
  return kind.planArb.chain((gp) => {
    const lots = openLots(gp.plan);
    const types = typesFor(gp.plan, lots).filter((t) => kind.types.includes(t));
    return fc
      .constantFrom(...types)
      .chain((type) => arbChange(gp, type, lots))
      .chain((target) =>
        fc.record({
          bad: kind.mutate(gp.plan, target),
          others: arbChangeList(gp, 0, MAX - 1, lotIdOf(target)),
          pos: fc.nat({ max: MAX - 1 }),
          at: atArb(gp.asOf),
        }),
      )
      .map(({ bad, others, pos, at }): BadSet => {
        const index = pos % (others.length + 1);
        const changes = [...others];
        changes.splice(index, 0, bad);
        return { gp, changes, index, at };
      });
  });
}

// For each change of a valid set, the lots it names or creates.
function touchedLots(plan: Plan, changes: readonly ResolvedChange[], at: IsoDate): { k: number; lotId: string }[] {
  const out: { k: number; lotId: string }[] = [];
  oneAtATime(plan, changes, at).steps.forEach(({ before, change, result }, k) => {
    const named = lotIdOf(change);
    if (named !== null) out.push({ k, lotId: named });
    const beforeIds = new Set(before.lots.map((l) => l.id));
    for (const lot of result.plan.lots) if (!beforeIds.has(lot.id)) out.push({ k, lotId: lot.id });
  });
  return out;
}

// A valid set of 1 to 4 changes, and a date change put after a change that named or created its lot.
const sameLotTwiceArb: fc.Arbitrary<BadSet> = richPlanArb
  .chain((gp) =>
    fc
      .record({
        set: arbChangeList(gp, 1, MAX - 1),
        at: atArb(gp.asOf),
        pick: fc.nat(),
        posPick: fc.nat(),
        newDate: dateArb(gp.asOf),
      })
      .map((r) => ({ gp, ...r, touched: touchedLots(gp.plan, r.set, r.at) })),
  )
  .filter((x) => x.touched.length > 0)
  .map(({ gp, set, at, pick, posPick, newDate, touched }): BadSet => {
    const { k, lotId } = touched[pick % touched.length];
    const index = k + 1 + (posPick % (set.length - k));
    const changes = [...set];
    changes.splice(index, 0, { type: "lot_date", lotId, newDate });
    return { gp, changes, index, at };
  });

function expectThrowsAt({ gp, changes, index, at }: BadSet): void {
  const { frozen, snapshot } = frozenAndSnapshot(gp.plan);
  const error = thrown(() => applyChanges(frozen, changes, at));
  expect(error).toBeInstanceOf(ChangeError);
  expect((error as ChangeError).index).toBe(index);
  expect((error as ChangeError).message).not.toBe("");
  expect(frozen).toStrictEqual(snapshot);
}

// ---------------------------------------------------------------------------------------------------------------
// The properties
// ---------------------------------------------------------------------------------------------------------------

describe("Property 15: Applying changes is atomic and conserves quantities", () => {
  it("a valid set applied at once gives the same plan, history and receipts as one change at a time", () => {
    fc.assert(
      fc.property(validSetArb, ({ gp, changes, at }) => {
        const { frozen, snapshot } = frozenAndSnapshot(gp.plan);
        const all = applyChanges(frozen, changes, at);
        const folded = oneAtATime(frozen, changes, at);

        expect(all.plan).toStrictEqual(folded.plan);
        expect(all.history).toStrictEqual(folded.history);
        expect(all.receipts).toStrictEqual(folded.receipts);
        // One history event per date change and one per split row.
        const events = changes.reduce(
          (n, c) => n + (c.type === "lot_date" ? 1 : c.type === "lot_split" ? c.splits.length : 0),
          0,
        );
        expect(all.history).toHaveLength(events);
        expect(frozen).toStrictEqual(snapshot);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("each change does what its type says and leaves the rest of the plan as it was", () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(validSetArb, ({ gp, changes, at }) => {
        for (const step of oneAtATime(gp.plan, changes, at).steps) {
          seen.add(step.change.type);
          if (step.result.receipts.length > 0) seen.add("full supplier receipt");
          checkStep(step, at);
        }
      }),
      { numRuns: NUM_RUNS },
    );
    // The generator made every change type, and some receipts in full.
    expect([...seen].sort()).toEqual([...CHANGE_TYPES, "full supplier receipt"].sort());
  });

  it("lots and builds no change names are unchanged, and lot ids stay unique", () => {
    fc.assert(
      fc.property(validSetArb, ({ gp, changes, at }) => {
        const { plan } = gp;
        const result = applyChanges(plan, changes, at).plan;

        const namedLots = new Set(changes.map(lotIdOf).filter((id) => id !== null));
        const kept = plan.lots.filter((l) => !namedLots.has(l.id));
        const keptIds = new Set(kept.map((l) => l.id));
        expect(result.lots.filter((l) => keptIds.has(l.id))).toStrictEqual(kept);
        expectUniqueLotIds(result.lots);

        const namedBuilds = new Set(changes.map(buildIdOf).filter((id) => id !== null));
        expect(result.builds.map((b) => b.id)).toEqual(plan.builds.map((b) => b.id));
        result.builds.forEach((b, i) => {
          if (!namedBuilds.has(b.id)) expect(b).toStrictEqual(plan.builds[i]);
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  for (const kind of BAD_KINDS) {
    it(`a set with ${kind.what} throws a ChangeError at that change and leaves the plan unchanged`, () => {
      fc.assert(fc.property(arbBadSet(kind), expectThrowsAt), { numRuns: NUM_RUNS });
    });
  }

  it("a set that changes a lot an earlier change named or created throws at the later change", () => {
    fc.assert(fc.property(sameLotTwiceArb, expectThrowsAt), { numRuns: NUM_RUNS });
  });
});

describe("Property 15: Applying fix options", () => {
  const twoPartnerPlanArb = arbPlanWith({ minPartners: 2 });

  it("a transfer takes exactly its quantity off the sender's stock and adds one open transfer lot at the receiver", () => {
    const arb = twoPartnerPlanArb
      .filter((gp) => gp.plan.stock.some((s) => s.onHand > 0))
      .chain((gp) =>
        fc.constantFrom(...gp.plan.stock.filter((s) => s.onHand > 0)).chain((row) =>
          fc.record({
            gp: fc.constant(gp),
            row: fc.constant(row),
            to: fc.constantFrom(...gp.plan.partners.filter((p) => p.id !== row.partnerId)),
            // Often all of it.
            qty: fc.oneof(fc.constant(row.onHand), fc.integer({ min: 1, max: row.onHand })),
            arrivalDate: dateArb(gp.asOf),
          }),
        ),
      );
    fc.assert(
      fc.property(arb, ({ gp, row, to, qty, arrivalDate }) => {
        const { frozen, snapshot } = frozenAndSnapshot(gp.plan);
        const action: OptionAction = {
          type: "transfer",
          partId: row.partId,
          fromPartnerId: row.partnerId,
          toPartnerId: to.id,
          qty,
          arrivalDate,
        };
        const after = applyOption(frozen, action);

        // The sender's stock falls by exactly the quantity, and no other stock moves.
        expect(onHandOf(after, row.partnerId, row.partId)).toBe(row.onHand - qty);
        expect(after.stock).toStrictEqual(
          snapshot.stock.map((s) =>
            s.partnerId === row.partnerId && s.partId === row.partId ? { ...s, onHand: s.onHand - qty } : s,
          ),
        );

        // One new open transfer lot of the quantity at the receiver, TR-n with the next unused n, at the end.
        const id = `TR-${highestTransfer(snapshot.lots) + 1}`;
        expect(snapshot.lots.some((l) => l.id === id || l.po === id)).toBe(false);
        expect(after.lots).toStrictEqual([
          ...snapshot.lots,
          {
            id,
            po: id,
            kind: "transfer",
            supplierId: null,
            partId: row.partId,
            partnerId: to.id,
            qtyOpen: qty,
            date: arrivalDate,
            firstPromised: arrivalDate,
            status: "open",
          },
        ]);
        expectSameExcept(snapshot, after, ["stock", "lots"]);
        expect(frozen).toStrictEqual(snapshot);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("a transfer of more than the sender has on hand throws and leaves the plan unchanged", () => {
    const arb = twoPartnerPlanArb.chain((gp) =>
      fc.constantFrom(...gp.plan.partners).chain((from) =>
        fc.record({
          gp: fc.constant(gp),
          from: fc.constant(from),
          to: fc.constantFrom(...gp.plan.partners.filter((p) => p.id !== from.id)),
          part: fc.constantFrom(...gp.plan.parts),
          extra: fc.oneof(fc.constant(1), fc.integer({ min: 1, max: 100 })),
          arrivalDate: dateArb(gp.asOf),
        }),
      ),
    );
    fc.assert(
      fc.property(arb, ({ gp, from, to, part, extra, arrivalDate }) => {
        const { frozen, snapshot } = frozenAndSnapshot(gp.plan);
        const action: OptionAction = {
          type: "transfer",
          partId: part.id,
          fromPartnerId: from.id,
          toPartnerId: to.id,
          // A missing stock row means none on hand.
          qty: onHandOf(snapshot, from.id, part.id) + extra,
          arrivalDate,
        };
        const error = thrown(() => applyOption(frozen, action));
        expect(error).toBeInstanceOf(ChangeError);
        expect((error as ChangeError).index).toBe(0);
        expect(frozen).toStrictEqual(snapshot);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("a first-in-line option ranks its builds 1 to n for exactly its partner and part", () => {
    const arb = arbPlan.chain((gp) => {
      const { plan } = gp;
      const fromBuilds = fc
        .record({ build: fc.constantFrom(...plan.builds), part: fc.constantFrom(...plan.parts) })
        .map(({ build, part }) => ({ partnerId: build.partnerId, partId: part.id }));
      // Half the time a partner and part that already have ranks, so the option replaces them.
      const pair =
        plan.firstInLine.length > 0
          ? fc.oneof(
              fromBuilds,
              fc.constantFrom(...plan.firstInLine).map((f) => ({ partnerId: f.partnerId, partId: f.partId })),
            )
          : fromBuilds;
      return pair.chain((p) =>
        fc.record({
          gp: fc.constant(gp),
          pair: fc.constant(p),
          order: fc.shuffledSubarray(
            plan.builds.filter((b) => b.partnerId === p.partnerId).map((b) => b.id),
            { minLength: 1 },
          ),
        }),
      );
    });
    fc.assert(
      fc.property(arb, ({ gp, pair, order }) => {
        const { frozen, snapshot } = frozenAndSnapshot(gp.plan);
        const after = applyOption(frozen, { type: "first_in_line", ...pair, order });

        const isPair = (f: { partnerId: string; partId: string }) =>
          f.partnerId === pair.partnerId && f.partId === pair.partId;
        expect(after.firstInLine.filter(isPair)).toStrictEqual(
          order.map((buildId, k) => ({ partnerId: pair.partnerId, partId: pair.partId, buildId, rank: k + 1 })),
        );
        expect(after.firstInLine.filter((f) => !isPair(f))).toStrictEqual(snapshot.firstInLine.filter((f) => !isPair(f)));
        expectSameExcept(snapshot, after, ["firstInLine"]);
        expect(frozen).toStrictEqual(snapshot);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
