// The build calculation: when each build can start, which part holds it up, and its status.
//
// For each partner and part, the partner's supply is its stock on hand on the as-of date plus its open lots on their
// arrival dates. The partner's builds that need the part claim that supply in claim order. A build's part is covered
// on the first date the cumulative supply reaches the cumulative requirement of every build up to and including it.
// A build can start once its last part is covered and the partner has had its kit days to stage the parts.
//
// The calculation runs in two views: "promised", with supplier lots on their promised dates, and "likely", with them
// on their likely dates (see ./likely). Transfer lots keep their own date in both. A lot dated before the as-of date
// is past due: it counts as arriving on the as-of date, and the builds that need its part list it.
//
// Everything here is a pure function of the plan and the as-of date. Nothing reads a clock or a random source, and
// nothing changes the plan: every sort works on a new array, and every result object is new. Build ids are assumed
// unique within a plan.
//
// Missing references don't stop the calculation. A part id that isn't in `plan.parts` is used as given. A build whose
// rack type is unknown, or whose rack count is zero, needs nothing. A build whose partner is unknown has zero kit days.

import { toDay, toIso } from "./dates";
import { likelyDate } from "./likely";
import type {
  BomLine,
  Build,
  BuildResult,
  BuildView,
  CalculatedResult,
  CoveringSource,
  IsoDate,
  Lot,
  PartCoverage,
  Plan,
  Receipt,
  Status,
  View,
} from "./types";

/** The two views, in the order the engine calculates them. */
export const VIEWS: readonly View[] = ["promised", "likely"];

/** One build's claim on a partner's supply of one part. */
export interface Claim {
  readonly buildId: string;
  /** Racks times quantity per rack. Always above zero: a build that needs none of the part makes no claim. */
  readonly required: number;
  /** The build's planned start minus its partner's kit days. */
  readonly needDate: IsoDate;
  readonly priority: number;
  /** The build's first-in-line rank for this partner and part, or null when it has none. */
  readonly rank: number | null;
}

/** One arrival in a partner's supply of one part. */
export interface SupplyEvent {
  /** The arrival date. Stock and past-due lots arrive on the as-of date. */
  readonly date: IsoDate;
  readonly qty: number;
  /** The total of this arrival and every arrival before it. */
  readonly cumulative: number;
  readonly source: CoveringSource;
}

/** A partner's supply of one part in one view. */
export interface PartSupply {
  /** Arrivals by date. On the same date, stock comes first, then lots by id. */
  readonly events: readonly SupplyEvent[];
  /** Ids of the open lots whose date in this view is before the as-of date, in id order. */
  readonly pastDueLots: readonly string[];
}

// ---------------------------------------------------------------------------------------------------------------
// The calculation
// ---------------------------------------------------------------------------------------------------------------

/**
 * Calculates every build of the plan on the as-of date, in the promised and the likely view, and sets each build's
 * status. Throws if `asOf` or a date in the plan isn't a real "YYYY-MM-DD" date. The plan is not changed.
 */
export function calculate(plan: Plan, asOf: IsoDate): CalculatedResult {
  const asOfDay = toDay(asOf);
  const needs = buildNeeds(plan);
  const demand = collectDemand(plan, needs);
  const supply = collectSupply(plan);
  const receipts = receiptsBySupplier(plan.receipts);

  // Coverage of each part of each build, per view: build id -> part id -> coverage.
  const coverage: Record<View, Map<string, Map<string, PartCoverage>>> = { promised: new Map(), likely: new Map() };
  for (const [key, claims] of demand) {
    const raw = supply.get(key);
    for (const view of VIEWS) {
      const partSupply = buildSupply(raw, asOfDay, view, receipts);
      allocate(claims, partSupply, coverage[view]);
    }
  }

  const builds: Record<string, BuildResult> = {};
  for (const need of needs) {
    const id = need.build.id;
    const promised = deriveView(need, coverage.promised.get(id));
    const likely = deriveView(need, coverage.likely.get(id));
    builds[id] = { buildId: id, status: classifyStatus(promised, likely), views: { promised, likely } };
  }
  return { asOf, builds };
}

/**
 * A build's status from its two views. Short: late on promised dates, or a part has no supply. AtRisk: on time on
 * promised dates, but late (or without supply) on likely dates. Clear: on time in both views.
 */
export function classifyStatus(promised: BuildView, likely: BuildView): Status {
  if (promised.daysLate === null || promised.daysLate > 0) return "Short";
  if (likely.daysLate === null || likely.daysLate > 0) return "AtRisk";
  return "Clear";
}

/**
 * The builds at one partner that need one part, in claim order: first-in-line rank (ranked builds first, lowest rank
 * first), then need date, then priority (1 first), then build id. The plan is not changed.
 */
export function claimOrder(plan: Plan, partnerId: string, partId: string): Claim[] {
  const claims = collectDemand(plan, buildNeeds(plan)).get(pairKey(partnerId, partId)) ?? [];
  return claims.map((c) => ({
    buildId: c.need.build.id,
    required: c.required,
    needDate: c.need.needDate,
    priority: c.need.build.priority,
    rank: c.rank,
  }));
}

/**
 * A partner's supply of one part in one view: stock on hand on the as-of date, then each open lot on its date in the
 * view, with past-due lots moved to the as-of date. Throws if a date is invalid. The plan is not changed.
 */
export function supplyEvents(plan: Plan, asOf: IsoDate, partnerId: string, partId: string, view: View): PartSupply {
  const raw = collectSupply(plan).get(pairKey(partnerId, partId));
  return buildSupply(raw, toDay(asOf), view, receiptsBySupplier(plan.receipts));
}

// ---------------------------------------------------------------------------------------------------------------
// Demand: what each build needs, and the order builds claim supply in
// ---------------------------------------------------------------------------------------------------------------

// What one build needs. It is the same in both views.
interface BuildNeeds {
  build: Build;
  kitDays: number;
  needDay: number;
  needDate: IsoDate;
  // Required quantity of each part, in part id order. Only parts with a quantity above zero.
  required: Map<string, number>;
}

// One build's claim on one partner's supply of one part.
interface ClaimRow {
  need: BuildNeeds;
  partId: string;
  required: number;
  rank: number | null;
}

function buildNeeds(plan: Plan): BuildNeeds[] {
  const kitDays = new Map<string, number>();
  for (const partner of plan.partners) {
    if (!kitDays.has(partner.id)) kitDays.set(partner.id, partner.kitDays);
  }
  const boms = new Map<string, readonly BomLine[]>();
  for (const rackType of plan.rackTypes) {
    if (!boms.has(rackType.id)) boms.set(rackType.id, rackType.bom);
  }

  return plan.builds.map((build) => {
    // Add up the BOM lines, so a part listed twice is required once with the sum.
    const totals = new Map<string, number>();
    for (const line of boms.get(build.rackTypeId) ?? []) {
      totals.set(line.partId, (totals.get(line.partId) ?? 0) + build.racks * line.qtyPerRack);
    }
    const required = new Map<string, number>();
    for (const [partId, qty] of [...totals].sort(([a], [b]) => compareText(a, b))) {
      if (qty > 0) required.set(partId, qty);
    }
    const kit = kitDays.get(build.partnerId) ?? 0;
    const needDay = toDay(build.plannedStart) - kit;
    return { build, kitDays: kit, needDay, needDate: toIso(needDay), required };
  });
}

// Every claim, grouped by partner and part, each group in claim order.
function collectDemand(plan: Plan, needs: readonly BuildNeeds[]): Map<string, ClaimRow[]> {
  // A build's first-in-line rank for a partner and part. A decision only counts at the build's own partner. If a
  // build has more than one rank for the same part, the lowest one counts.
  const ranks = new Map<string, number>();
  for (const entry of plan.firstInLine) {
    const key = JSON.stringify([entry.partnerId, entry.partId, entry.buildId]);
    const known = ranks.get(key);
    if (known === undefined || entry.rank < known) ranks.set(key, entry.rank);
  }

  const demand = new Map<string, ClaimRow[]>();
  for (const need of needs) {
    const { partnerId, id } = need.build;
    for (const [partId, required] of need.required) {
      const rank = ranks.get(JSON.stringify([partnerId, partId, id])) ?? null;
      const claim: ClaimRow = { need, partId, required, rank };
      const key = pairKey(partnerId, partId);
      const claims = demand.get(key);
      if (claims === undefined) demand.set(key, [claim]);
      else claims.push(claim);
    }
  }
  for (const claims of demand.values()) claims.sort(byClaimOrder);
  return demand;
}

function byClaimOrder(a: ClaimRow, b: ClaimRow): number {
  // 1. Builds with a first-in-line rank come before builds without one, lowest rank first.
  if (a.rank !== b.rank) {
    if (a.rank === null) return 1;
    if (b.rank === null) return -1;
    return a.rank - b.rank;
  }
  // 2. The earlier need date first.
  if (a.need.needDay !== b.need.needDay) return a.need.needDay - b.need.needDay;
  // 3. The higher priority first. 1 is the highest.
  if (a.need.build.priority !== b.need.build.priority) return a.need.build.priority - b.need.build.priority;
  // 4. The build id, compared as plain text.
  return compareText(a.need.build.id, b.need.build.id);
}

// ---------------------------------------------------------------------------------------------------------------
// Supply: stock and open lots, per partner and part
// ---------------------------------------------------------------------------------------------------------------

// A partner's stock on hand and open lots of one part, before any view's dates are applied.
interface RawSupply {
  onHand: number;
  lots: Lot[];
}

function collectSupply(plan: Plan): Map<string, RawSupply> {
  const supply = new Map<string, RawSupply>();
  const slot = (partnerId: string, partId: string): RawSupply => {
    const key = pairKey(partnerId, partId);
    let raw = supply.get(key);
    if (raw === undefined) {
      raw = { onHand: 0, lots: [] };
      supply.set(key, raw);
    }
    return raw;
  };
  for (const row of plan.stock) {
    // A plan has one stock row per partner and part. If it has more, they add up. Nothing below zero counts.
    if (row.onHand > 0) slot(row.partnerId, row.partId).onHand += row.onHand;
  }
  for (const lot of plan.lots) {
    // Closed lots are already in stock, and an open lot with nothing left to deliver adds nothing.
    if (lot.status === "open" && lot.qtyOpen > 0) slot(lot.partnerId, lot.partId).lots.push(lot);
  }
  return supply;
}

// Each supplier's receipts, so a likely date only looks at its own supplier's record.
function receiptsBySupplier(receipts: readonly Receipt[]): Map<string, Receipt[]> {
  const bySupplier = new Map<string, Receipt[]>();
  for (const receipt of receipts) {
    const list = bySupplier.get(receipt.supplierId);
    if (list === undefined) bySupplier.set(receipt.supplierId, [receipt]);
    else list.push(receipt);
  }
  return bySupplier;
}

// A lot's arrival date in a view, before any past-due adjustment. Transfer lots keep their own date in both views.
function lotDate(lot: Lot, view: View, receipts: ReadonlyMap<string, readonly Receipt[]>): IsoDate {
  if (view === "promised" || lot.kind === "transfer") return lot.date;
  return likelyDate(lot, receipts.get(lot.supplierId) ?? []);
}

// One arrival before the running totals are added.
interface Arrival {
  day: number;
  qty: number;
  source: CoveringSource;
}

function buildSupply(
  raw: RawSupply | undefined,
  asOfDay: number,
  view: View,
  receipts: ReadonlyMap<string, readonly Receipt[]>,
): PartSupply {
  const arrivals: Arrival[] = [];
  const pastDueLots: string[] = [];
  if (raw !== undefined) {
    if (raw.onHand > 0) arrivals.push({ day: asOfDay, qty: raw.onHand, source: { kind: "stock" } });
    for (const lot of raw.lots) {
      const day = toDay(lotDate(lot, view, receipts));
      // A lot that should already have arrived counts as arriving on the as-of date.
      if (day < asOfDay) pastDueLots.push(lot.id);
      arrivals.push({
        day: Math.max(day, asOfDay),
        qty: lot.qtyOpen,
        source: { kind: "lot", lotId: lot.id, po: lot.po },
      });
    }
  }
  arrivals.sort(byArrival);

  let cumulative = 0;
  const events = arrivals.map((a): SupplyEvent => {
    cumulative += a.qty;
    return { date: toIso(a.day), qty: a.qty, cumulative, source: a.source };
  });
  return { events, pastDueLots: pastDueLots.sort(compareText) };
}

function byArrival(a: Arrival, b: Arrival): number {
  if (a.day !== b.day) return a.day - b.day;
  // On the same day, stock comes first, then lots by id.
  if (a.source.kind === "stock") return b.source.kind === "stock" ? 0 : -1;
  if (b.source.kind === "stock") return 1;
  return compareText(a.source.lotId, b.source.lotId);
}

// ---------------------------------------------------------------------------------------------------------------
// Covered dates and the build's derived fields
// ---------------------------------------------------------------------------------------------------------------

// Walks one partner's claims on one part in claim order, adding up what they need, and records for each build the
// first arrival whose cumulative supply reaches that running total. If no arrival reaches it, the part has no supply
// for that build, and for every build after it.
function allocate(
  claims: readonly ClaimRow[],
  supply: PartSupply,
  out: Map<string, Map<string, PartCoverage>>,
): void {
  const { events } = supply;
  let needed = 0;
  let next = 0;
  for (const claim of claims) {
    needed += claim.required;
    // The running total only grows, so the covering arrival never moves back down the list.
    while (next < events.length && events[next].cumulative < needed) next++;
    const covering = next < events.length ? events[next] : null;

    const buildId = claim.need.build.id;
    let parts = out.get(buildId);
    if (parts === undefined) {
      parts = new Map();
      out.set(buildId, parts);
    }
    // Every build gets its own copies, so no two results share an object.
    parts.set(claim.partId, {
      required: claim.required,
      needDate: claim.need.needDate,
      coveredDate: covering === null ? null : covering.date,
      coveringSource: covering === null ? null : copySource(covering.source),
      pastDueLots: [...supply.pastDueLots],
    });
  }
}

function copySource(source: CoveringSource): CoveringSource {
  return source.kind === "stock" ? { kind: "stock" } : { kind: "lot", lotId: source.lotId, po: source.po };
}

// A build's result in one view, from the coverage of each part it needs.
function deriveView(need: BuildNeeds, coverage: ReadonlyMap<string, PartCoverage> | undefined): BuildView {
  const { build, kitDays } = need;
  const parts: Record<string, PartCoverage> = {};
  // The gating part is the one with the latest covered date. A part with no supply counts as latest. Parts are
  // visited in id order and a later part replaces the gating part only when strictly later, so ties go to the
  // lowest part id. Empty when the build needs no parts.
  let gatingPart = "";
  let latestDay: number | null = null;
  let noSupply = false;
  for (const partId of need.required.keys()) {
    const part = coverage?.get(partId);
    if (part === undefined) throw new Error(`No coverage was calculated for ${partId} in build ${build.id}`);
    parts[partId] = part;
    if (part.coveredDate === null) {
      if (!noSupply) {
        noSupply = true;
        gatingPart = partId;
      }
    } else if (!noSupply) {
      const day = toDay(part.coveredDate);
      if (latestDay === null || day > latestDay) {
        latestDay = day;
        gatingPart = partId;
      }
    }
  }

  if (noSupply) return { earliestStart: null, daysLate: null, projectedSiteDate: null, gatingPart, parts };

  const startDay = toDay(build.plannedStart);
  // A build that needs no parts can start on its planned start.
  const readyDay = latestDay === null ? startDay : latestDay + kitDays;
  const earliestDay = Math.max(startDay, readyDay);
  const daysLate = earliestDay - startDay;
  return {
    earliestStart: toIso(earliestDay),
    daysLate,
    projectedSiteDate: toIso(toDay(build.siteDate) + daysLate),
    gatingPart,
    parts,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------

// A map key for a partner and a part. JSON keeps the two ids apart whatever characters they contain.
function pairKey(partnerId: string, partId: string): string {
  return JSON.stringify([partnerId, partId]);
}

// Plain text order by UTF-16 code units, the same on every machine and in every locale.
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
