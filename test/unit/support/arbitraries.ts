// A shared fast-check generator of small, valid, varied plans for the Planning_Engine property tests.
//
// `arbPlan` makes `{ plan, asOf }` with an as-of date from 2020-01-01 to 2035-12-31. Every date in the plan is a
// whole number of days from the as-of date, so the plan is valid whatever the as-of date is. A plan has:
//
// - 1 to 3 partners (P1 to P3) with 0 to 4 kit days, and transfer lanes of 1 to 10 days between some pairs of them;
// - 1 to 3 suppliers (S1 to S3) and 1 to 5 parts (A to E), each part shipped by one supplier;
// - 1 to 3 rack types (R1 to R3), each with a BOM of 1 to 4 different parts at 1 to 8 per rack;
// - 1 to 7 builds (B01 to B07) at any partner and rack type, with 0 to 4 racks, a planned start 0 to 90 days after
//   the as-of date, a site date 1 to 30 days after the planned start, and priority 1 to 3;
// - stock rows of 0 to 40 on hand for some partner and part pairs, at most one row per pair;
// - 0 to 8 lot rows of 1 to 60 each, dated from 20 days before the as-of date to 90 days after it: whole supplier
//   lots ("PO-4401"), split lots (two rows "PO-4402.1" and "PO-4402.2" on PO "PO-4402"), transfer lots ("TR-1",
//   supplierId null, first promised date equal to its date), and some closed lots;
// - 0 to 10 receipts per supplier, all received before the as-of date, with days late equal to
//   max(0, received date - first promised date) and distinct lot references;
// - sometimes 1 or 2 first-in-line decisions (ranks 1 and 2), each for a build and a part on its BOM, at the build's
//   own partner.
//
// The draws are weighted so the cases the properties care about come up often: builds at one partner competing for
// one part, shortages, parts with no supply, past-due lots, and suppliers with 4 or more receipts and a positive
// median delay. In particular:
//
// - a third of builds go to P1, so builds often share a partner;
// - two BOMs in three have 1 or 2 lines, so many builds are fully supplied and can be on time or At risk;
// - 9 lots in 10 go to a partner and part some build needs, and 3 in 4 of those land from 6 days before to 3 days
//   after that build's need date, where a supplier's delay decides between on time and late;
// - a third of the other lot dates are before the as-of date;
// - 7 suppliers in 10 are usually late, and 2 in 3 have 4 or more receipts;
// - a third of planned starts fall on one of two shared dates and priorities often tie, so every claim-order
//   tie-break gets used.
//
// `planFeatures` reports which of these cases a plan has. test/unit/arbitraries.test.ts checks that every plan is
// valid and that each case occurs in a fair share of plans, and lists the measured shares.
//
// The generator first draws small numbers and indices and then turns them into a plan, so fast-check shrinks a
// failing plan toward fewer rows, smaller numbers and the first partner, part and rack type.

import fc from "fast-check";
import { toDay, toIso } from "../../../src/engine/dates";
import { likelyDelay } from "../../../src/engine/likely";
import type {
  BomLine,
  Build,
  FirstInLine,
  IsoDate,
  Lane,
  Lot,
  Part,
  Partner,
  Plan,
  RackType,
  Receipt,
  Stock,
  Supplier,
} from "../../../src/engine/types";

/** The first and last as-of dates `arbPlan` draws. */
export const FIRST_AS_OF: IsoDate = "2020-01-01";
export const LAST_AS_OF: IsoDate = "2035-12-31";

/** Planned starts are this many days after the as-of date. */
export const PLANNED_START_DAYS = { min: 0, max: 90 } as const;

/** Lot dates are this many days from the as-of date. A negative offset is a past-due lot when the lot is open. */
export const LOT_DATE_DAYS = { min: -20, max: 90 } as const;

/** A generated plan and the as-of date to calculate it on. */
export interface GeneratedPlan {
  readonly plan: Plan;
  readonly asOf: IsoDate;
}

/** Options for `arbPlanWith`. Every count is a whole number; leave a field out to keep its default. */
export interface PlanOptions {
  /** A fixed as-of date. By default it is drawn from 2020-01-01 to 2035-12-31. */
  readonly asOf?: IsoDate;
  /** Partners per plan. Default 1 to 3, allowed 1 to 9. */
  readonly minPartners?: number;
  readonly maxPartners?: number;
  /** Parts per plan. Default 1 to 5, allowed 1 to 26. */
  readonly minParts?: number;
  readonly maxParts?: number;
  /** Builds per plan. Default 1 to 7, allowed 0 to 99. */
  readonly minBuilds?: number;
  readonly maxBuilds?: number;
  /** Lot rows per plan, where a split lot is two rows. Default 0 to 8, allowed 0 to 99. */
  readonly minLots?: number;
  readonly maxLots?: number;
  /** The most receipts one supplier can have. Default 10, allowed 0 to 50. */
  readonly maxReceiptsPerSupplier?: number;
  /** False for plans with no first-in-line decisions. Default true: about a third of plans have 1 or 2. */
  readonly firstInLine?: boolean;
}

/** A date drawn uniformly from `min` to `max`, both included. Defaults to 2020-01-01 to 2035-12-31. */
export function arbIsoDate(range: { min?: IsoDate; max?: IsoDate } = {}): fc.Arbitrary<IsoDate> {
  const min = toDay(range.min ?? FIRST_AS_OF);
  const max = toDay(range.max ?? LAST_AS_OF);
  if (min > max) throw new RangeError(`arbIsoDate: min ${range.min} is after max ${range.max}`);
  return fc.integer({ min, max }).map(toIso);
}

/** A plan with some counts or the as-of date fixed. Throws a RangeError for an option outside its allowed range. */
export function arbPlanWith(options: PlanOptions = {}): fc.Arbitrary<GeneratedPlan> {
  const partners = countRange("partners", options.minPartners ?? 1, options.maxPartners ?? 3, 1, 9);
  const parts = countRange("parts", options.minParts ?? 1, options.maxParts ?? 5, 1, PART_IDS.length);
  const builds = countRange("builds", options.minBuilds ?? 1, options.maxBuilds ?? 7, 0, 99);
  const lots = countRange("lots", options.minLots ?? 0, options.maxLots ?? 8, 0, 99);
  const maxReceipts = countRange("receipts", 0, options.maxReceiptsPerSupplier ?? 10, 0, 50).max;
  const withFirstInLine = options.firstInLine ?? true;
  if (options.asOf !== undefined) toDay(options.asOf); // Throws for an invalid date.

  const raw: fc.Arbitrary<RawPlan> = fc.record({
    asOf: options.asOf === undefined ? arbIsoDate() : fc.constant(options.asOf),
    partners: fc.array(fc.integer({ min: 0, max: 4 }), { minLength: partners.min, maxLength: partners.max }),
    lanes: fc.array(rawLane, { maxLength: 4 }),
    suppliers: fc.array(rawSupplier(maxReceipts), { minLength: 1, maxLength: 3 }),
    parts: fc.array(index, { minLength: parts.min, maxLength: parts.max }),
    rackTypes: fc.array(rawBom, { minLength: 1, maxLength: 3 }),
    builds: fc.array(rawBuild, { minLength: builds.min, maxLength: builds.max }),
    stock: fc.array(rawStock, { maxLength: 10 }),
    lots: fc.array(rawLot, { minLength: lots.min, maxLength: lots.max }),
    firstInLine: withFirstInLine
      ? fc.oneof(
          { weight: 2, arbitrary: fc.constant<RawFirstInLine[]>([]) },
          { weight: 1, arbitrary: fc.array(rawFirstInLine, { minLength: 1, maxLength: 2 }) },
        )
      : fc.constant<RawFirstInLine[]>([]),
  });
  return raw.map(toPlan);
}

// ---------------------------------------------------------------------------------------------------------------
// Features: which interesting cases a plan has
// ---------------------------------------------------------------------------------------------------------------

/** The cases the engine properties want to see. Each is true when the plan has at least one of them. */
export interface PlanFeatures {
  /** Two builds at one partner need the same part (both with racks above zero). */
  readonly competingBuilds: boolean;
  /** Two of those competing builds have the same priority. */
  readonly priorityTie: boolean;
  /** Two of those competing builds have the same need date. */
  readonly needDateTie: boolean;
  /** A build needs a part its partner has no stock of and no open lot of. */
  readonly noSupplyPart: boolean;
  /** For some partner and part, the builds need more than the stock on hand. */
  readonly demandOverStock: boolean;
  /** An open lot is dated before the as-of date. */
  readonly pastDueLot: boolean;
  /** A supplier with 4 or more receipts has a positive likely delay (median days late above zero). */
  readonly lateSupplier: boolean;
  /** An open supplier lot comes from a supplier with a positive likely delay. */
  readonly lateSupplierLot: boolean;
  readonly splitLot: boolean;
  readonly transferLot: boolean;
  readonly closedLot: boolean;
  readonly firstInLine: boolean;
  /** A build with zero racks, which needs nothing. */
  readonly zeroRackBuild: boolean;
}

/** Which interesting cases a plan has. Doesn't change the plan. */
export function planFeatures(plan: Plan, asOf: IsoDate): PlanFeatures {
  const kitDays = new Map(plan.partners.map((p) => [p.id, p.kitDays]));
  const boms = new Map(plan.rackTypes.map((r) => [r.id, r.bom]));

  // The builds that need each partner and part, with what they need.
  const demand = new Map<string, { build: Build; qty: number }[]>();
  for (const build of plan.builds) {
    for (const line of boms.get(build.rackTypeId) ?? []) {
      const qty = build.racks * line.qtyPerRack;
      if (qty <= 0) continue;
      const key = pairKey(build.partnerId, line.partId);
      demand.set(key, [...(demand.get(key) ?? []), { build, qty }]);
    }
  }
  const onHand = new Map<string, number>();
  for (const s of plan.stock) {
    const key = pairKey(s.partnerId, s.partId);
    onHand.set(key, (onHand.get(key) ?? 0) + s.onHand);
  }
  const openLots = plan.lots.filter((l) => l.status === "open" && l.qtyOpen > 0);
  const lotPairs = new Set(openLots.map((l) => pairKey(l.partnerId, l.partId)));

  const groups = [...demand.values()];
  const competing = groups.filter((g) => g.length >= 2);
  const hasTie = (g: { build: Build }[], value: (b: Build) => number) =>
    new Set(g.map((c) => value(c.build))).size < g.length;
  const needDay = (b: Build) => toDay(b.plannedStart) - (kitDays.get(b.partnerId) ?? 0);

  const late = new Set(plan.suppliers.map((s) => s.id).filter((id) => likelyDelay(plan.receipts, id) > 0));
  const asOfDay = toDay(asOf);
  const poCounts = new Map<string, number>();
  for (const lot of plan.lots) poCounts.set(lot.po, (poCounts.get(lot.po) ?? 0) + 1);

  return {
    competingBuilds: competing.length > 0,
    priorityTie: competing.some((g) => hasTie(g, (b) => b.priority)),
    needDateTie: competing.some((g) => hasTie(g, needDay)),
    noSupplyPart: [...demand.keys()].some((key) => (onHand.get(key) ?? 0) <= 0 && !lotPairs.has(key)),
    demandOverStock: [...demand].some(([key, g]) => g.reduce((sum, c) => sum + c.qty, 0) > (onHand.get(key) ?? 0)),
    pastDueLot: openLots.some((l) => toDay(l.date) < asOfDay),
    lateSupplier: late.size > 0,
    lateSupplierLot: openLots.some((l) => l.kind === "supplier" && late.has(l.supplierId)),
    splitLot: [...poCounts.values()].some((n) => n >= 2),
    transferLot: plan.lots.some((l) => l.kind === "transfer"),
    closedLot: plan.lots.some((l) => l.status === "closed"),
    firstInLine: plan.firstInLine.length > 0,
    zeroRackBuild: plan.builds.some((b) => b.racks === 0),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The raw draws
// ---------------------------------------------------------------------------------------------------------------

const PART_IDS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
const CITIES = ["Reno", "Dublin", "Osaka", "Austin", "Lyon", "Perth", "Quito", "Tampa", "Oslo"];
const SITES = ["SITE-1", "SITE-2", "SITE-3"];
const LABELS = ["Customer launch", "Growth", "Refresh"];
const FIRST_PO = 4401;

// An index into a list, taken modulo the list's length when the plan is built. Shrinks toward the first item.
const index = fc.nat({ max: 99 });

// True about `p` percent of the time. Shrinks toward false.
function percent(p: number): fc.Arbitrary<boolean> {
  return fc.oneof({ weight: 100 - p, arbitrary: fc.constant(false) }, { weight: p, arbitrary: fc.constant(true) });
}

interface RawLane {
  from: number;
  to: number;
  days: number;
}

const rawLane: fc.Arbitrary<RawLane> = fc.record({ from: index, to: index, days: fc.integer({ min: 1, max: 10 }) });

interface RawReceipt {
  // Days before the as-of date the lot was received.
  ago: number;
  // Days late when the receipt is late.
  late: number;
  // 0 flips the supplier's usual behavior for this receipt: a late supplier was on time, a reliable one was late.
  roll: number;
  // How many days early an on-time lot came.
  earlyBy: number;
}

const rawReceipt: fc.Arbitrary<RawReceipt> = fc.record({
  ago: fc.integer({ min: 1, max: 180 }),
  late: fc.integer({ min: 1, max: 12 }),
  roll: fc.integer({ min: 0, max: 3 }),
  earlyBy: fc.integer({ min: 0, max: 5 }),
});

interface RawSupplier {
  // A late supplier is usually late, so with 4 or more receipts its median delay is usually positive.
  late: boolean;
  receipts: RawReceipt[];
}

function rawSupplier(maxReceipts: number): fc.Arbitrary<RawSupplier> {
  // Two thirds of the time a supplier has at least 4 receipts, so its record moves likely dates.
  const receipts =
    maxReceipts >= 4
      ? fc.oneof(
          { weight: 1, arbitrary: fc.array(rawReceipt, { maxLength: 3 }) },
          { weight: 2, arbitrary: fc.array(rawReceipt, { minLength: 4, maxLength: maxReceipts }) },
        )
      : fc.array(rawReceipt, { maxLength: maxReceipts });
  return fc.record({ late: percent(70), receipts });
}

interface RawBomLine {
  part: number;
  qty: number;
}

const rawBomLine: fc.Arbitrary<RawBomLine> = fc.record({ part: index, qty: fc.integer({ min: 1, max: 8 }) });

// Two BOMs in three have 1 or 2 lines. A build with fewer parts is more often supplied on time in the promised view,
// which a build must be before a late supplier can make it At risk.
const rawBom: fc.Arbitrary<RawBomLine[]> = fc.oneof(
  { weight: 2, arbitrary: fc.array(rawBomLine, { minLength: 1, maxLength: 2 }) },
  { weight: 1, arbitrary: fc.array(rawBomLine, { minLength: 3, maxLength: 4 }) },
);

interface RawBuild {
  partner: number;
  rackType: number;
  racks: number;
  start: number;
  siteGap: number;
  priority: number;
}

const rawBuild: fc.Arbitrary<RawBuild> = fc.record({
  // A third of builds go to the first partner, so builds often share a partner and compete for its supply.
  partner: fc.oneof({ weight: 1, arbitrary: fc.constant(0) }, { weight: 2, arbitrary: index }),
  rackType: index,
  racks: fc.oneof({ weight: 1, arbitrary: fc.constant(0) }, { weight: 9, arbitrary: fc.integer({ min: 1, max: 4 }) }),
  // A third of planned starts fall on one of two shared dates, so need dates often tie.
  start: fc.oneof(
    { weight: 2, arbitrary: fc.integer(PLANNED_START_DAYS) },
    { weight: 1, arbitrary: fc.constantFrom(21, 35) },
  ),
  siteGap: fc.integer({ min: 1, max: 30 }),
  priority: fc.integer({ min: 1, max: 3 }),
});

// Where a stock row or lot goes: usually a partner and part some build needs, so it matters, and otherwise any
// partner and part.
interface RawTarget {
  fromBuild: boolean;
  build: number;
  line: number;
  partner: number;
  part: number;
}

function rawTarget(fromBuildPercent: number): fc.Arbitrary<RawTarget> {
  return fc.record({ fromBuild: percent(fromBuildPercent), build: index, line: index, partner: index, part: index });
}

interface RawStock {
  target: RawTarget;
  onHand: number;
}

const rawStock: fc.Arbitrary<RawStock> = fc.record({
  target: rawTarget(75),
  onHand: fc.integer({ min: 0, max: 40 }),
});

type LotShape = "whole" | "split" | "transfer";

interface RawLot {
  shape: LotShape;
  target: RawTarget;
  // When true and the target is a build, the lot lands `near` days from that build's need date.
  nearNeed: boolean;
  offset: number;
  near: number;
  // Days from the first split row's date to the second's.
  gap: number;
  // Days the lot's date has moved from its first promised date.
  slip: number;
  qty: number;
  qty2: number;
  closed: boolean;
  closed2: boolean;
}

const rawLot: fc.Arbitrary<RawLot> = fc.record({
  shape: fc.oneof(
    { weight: 5, arbitrary: fc.constant<LotShape>("whole") },
    { weight: 2, arbitrary: fc.constant<LotShape>("split") },
    { weight: 1, arbitrary: fc.constant<LotShape>("transfer") },
  ),
  target: rawTarget(90),
  nearNeed: percent(75),
  // A third of these dates are before the as-of date, so open lots are often past due.
  offset: fc.oneof(
    { weight: 2, arbitrary: fc.integer(LOT_DATE_DAYS) },
    { weight: 1, arbitrary: fc.integer({ min: LOT_DATE_DAYS.min, max: -1 }) },
  ),
  near: fc.integer({ min: -6, max: 3 }),
  gap: fc.integer({ min: 0, max: 20 }),
  slip: fc.oneof({ weight: 2, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: 15 }) }),
  qty: fc.integer({ min: 1, max: 60 }),
  qty2: fc.integer({ min: 1, max: 60 }),
  closed: percent(15),
  closed2: percent(15),
});

interface RawFirstInLine {
  pick: number;
  // For the second decision: when possible, rank another build that needs the same part at the same partner.
  follow: boolean;
}

const rawFirstInLine: fc.Arbitrary<RawFirstInLine> = fc.record({ pick: index, follow: percent(60) });

interface RawPlan {
  asOf: IsoDate;
  partners: number[];
  lanes: RawLane[];
  suppliers: RawSupplier[];
  parts: number[];
  rackTypes: RawBomLine[][];
  builds: RawBuild[];
  stock: RawStock[];
  lots: RawLot[];
  firstInLine: RawFirstInLine[];
}

// ---------------------------------------------------------------------------------------------------------------
// Turning the draws into a plan
// ---------------------------------------------------------------------------------------------------------------

function toPlan(raw: RawPlan): GeneratedPlan {
  const asOfDay = toDay(raw.asOf);
  const day = (offset: number): IsoDate => toIso(asOfDay + offset);
  const pick = <T>(list: readonly T[], i: number): T => list[i % list.length];

  const partners: Partner[] = raw.partners.map((kitDays, i) => ({
    id: `P${i + 1}`,
    name: `Partner ${i + 1}`,
    city: CITIES[i % CITIES.length],
    kitDays,
  }));

  const lanes: Lane[] = [];
  for (const l of raw.lanes) {
    const from = pick(partners, l.from).id;
    const to = pick(partners, l.to).id;
    if (from === to || lanes.some((x) => x.from === from && x.to === to)) continue;
    lanes.push({ from, to, days: l.days });
  }

  const suppliers: Supplier[] = raw.suppliers.map((_, i) => ({ id: `S${i + 1}`, name: `Supplier ${i + 1}` }));

  const parts: Part[] = raw.parts.map((s, i) => ({
    id: PART_IDS[i],
    description: `Part ${PART_IDS[i]}`,
    supplierId: pick(suppliers, s).id,
  }));
  const supplierOf = new Map(parts.map((p) => [p.id, p.supplierId]));

  const rackTypes: RackType[] = raw.rackTypes.map((lines, i) => {
    const bom: BomLine[] = [];
    for (const line of lines) {
      const partId = pick(parts, line.part).id;
      if (!bom.some((b) => b.partId === partId)) bom.push({ partId, qtyPerRack: line.qty });
    }
    return { id: `R${i + 1}`, name: `Rack type ${i + 1}`, bom };
  });

  const builds: Build[] = raw.builds.map((b, i) => ({
    id: `B${String(i + 1).padStart(2, "0")}`,
    partnerId: pick(partners, b.partner).id,
    rackTypeId: pick(rackTypes, b.rackType).id,
    racks: b.racks,
    plannedStart: day(b.start),
    destSite: SITES[i % SITES.length],
    siteDate: day(b.start + b.siteGap),
    priority: b.priority,
    label: LABELS[b.priority - 1],
  }));
  const bomOf = (b: Build): readonly BomLine[] => rackTypes.find((r) => r.id === b.rackTypeId)?.bom ?? [];
  const kitDaysOf = (partnerId: string): number => partners.find((p) => p.id === partnerId)?.kitDays ?? 0;

  // A partner and part, and the need date offset of the build it came from, if any.
  const resolve = (t: RawTarget): { partnerId: string; partId: string; needOffset: number | null } => {
    if (t.fromBuild && builds.length > 0) {
      const i = t.build % builds.length;
      const build = builds[i];
      return {
        partnerId: build.partnerId,
        partId: pick(bomOf(build), t.line).partId,
        needOffset: raw.builds[i].start - kitDaysOf(build.partnerId),
      };
    }
    return { partnerId: pick(partners, t.partner).id, partId: pick(parts, t.part).id, needOffset: null };
  };

  const stock: Stock[] = [];
  for (const s of raw.stock) {
    const { partnerId, partId } = resolve(s.target);
    if (stock.some((x) => x.partnerId === partnerId && x.partId === partId)) continue;
    stock.push({ partnerId, partId, onHand: s.onHand });
  }

  const lots: Lot[] = [];
  let transfers = 0;
  for (const [i, l] of raw.lots.entries()) {
    const rowsLeft = raw.lots.length - lots.length;
    if (rowsLeft <= 0) break;
    const { partnerId, partId, needOffset } = resolve(l.target);
    const offset = clampLotOffset(l.nearNeed && needOffset !== null ? needOffset + l.near : l.offset);
    const status = (closed: boolean): Lot["status"] => (closed ? "closed" : "open");

    if (l.shape === "transfer") {
      transfers += 1;
      const id = `TR-${transfers}`;
      const date = day(offset);
      lots.push({
        id,
        po: id,
        kind: "transfer",
        supplierId: null,
        partId,
        partnerId,
        qtyOpen: l.qty,
        date,
        firstPromised: date,
        status: status(l.closed),
      });
      continue;
    }

    const po = `PO-${FIRST_PO + i}`;
    const supplierId = supplierOf.get(partId) ?? suppliers[0].id;
    const firstPromised = day(offset - l.slip);
    const row = (id: string, rowOffset: number, qty: number, closed: boolean): Lot => ({
      id,
      po,
      kind: "supplier",
      supplierId,
      partId,
      partnerId,
      qtyOpen: qty,
      date: day(rowOffset),
      firstPromised,
      status: status(closed),
    });
    // A split takes two rows, so it becomes a whole lot when only one row is left.
    if (l.shape === "split" && rowsLeft >= 2) {
      lots.push(row(`${po}.1`, offset, l.qty, l.closed));
      lots.push(row(`${po}.2`, clampLotOffset(offset + l.gap), l.qty2, l.closed2));
    } else {
      lots.push(row(po, offset, l.qty, l.closed));
    }
  }

  const receipts: Receipt[] = [];
  for (const [i, s] of raw.suppliers.entries()) {
    const supplierId = suppliers[i].id;
    for (const [k, r] of s.receipts.entries()) {
      const received = asOfDay - r.ago;
      const flipped = r.roll === 0;
      const late = s.late !== flipped ? r.late : 0;
      const firstPromised = late > 0 ? received - late : received + r.earlyBy;
      receipts.push({
        supplierId,
        lotRef: `${supplierId}-H${k + 1}`,
        firstPromised: toIso(firstPromised),
        receivedDate: toIso(received),
        daysLate: Math.max(0, received - firstPromised),
      });
    }
  }

  // Every build and part pair a decision could name: a part on the build's BOM, at the build's partner.
  const pairs = builds.flatMap((b) =>
    bomOf(b).map((line) => ({ partnerId: b.partnerId, partId: line.partId, buildId: b.id })),
  );
  const firstInLine: FirstInLine[] = [];
  for (const f of raw.firstInLine) {
    if (pairs.length === 0) break;
    let chosen = pick(pairs, f.pick);
    const first = firstInLine[0];
    if (first !== undefined && f.follow) {
      const rivals = pairs.filter(
        (p) => p.partnerId === first.partnerId && p.partId === first.partId && p.buildId !== first.buildId,
      );
      if (rivals.length > 0) chosen = pick(rivals, f.pick);
    }
    if (firstInLine.some((x) => x.buildId === chosen.buildId && x.partId === chosen.partId)) continue;
    firstInLine.push({ ...chosen, rank: firstInLine.length + 1 });
  }

  return {
    asOf: raw.asOf,
    plan: { partners, lanes, suppliers, parts, rackTypes, builds, stock, lots, receipts, firstInLine },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------

function clampLotOffset(offset: number): number {
  return Math.min(LOT_DATE_DAYS.max, Math.max(LOT_DATE_DAYS.min, offset));
}

function countRange(name: string, min: number, max: number, lowest: number, highest: number) {
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < lowest || max > highest || min > max) {
    throw new RangeError(`arbPlanWith: ${name} must be whole numbers from ${lowest} to ${highest}, got ${min} to ${max}`);
  }
  return { min, max };
}

function pairKey(partnerId: string, partId: string): string {
  return JSON.stringify([partnerId, partId]);
}

// ---------------------------------------------------------------------------------------------------------------
// The default generator. It is defined last because it uses the constants above when it is created.
// ---------------------------------------------------------------------------------------------------------------

/** A plan with the default shape described at the top of this file. */
export const arbPlan: fc.Arbitrary<GeneratedPlan> = arbPlanWith();
