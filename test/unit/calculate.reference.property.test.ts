// Feature: clear-to-build, Property 2: The engine matches a reference model
//
// Validates: Requirements 3.3, 3.4, 3.5, 3.7, 3.8, 3.9
//
// For any plan and as-of date, the required quantities, need dates, covered dates, no-supply flags and claim order
// that `calculate` and `claimOrder` return equal those of the reference model below. The model also derives each
// build's earliest start and days late from its own covered dates, and those must match too.
//
// The reference model is written the slow, obvious way, straight from the glossary in requirements.md, and shares no
// code with src/engine/calculate.ts. It uses only the date helpers in src/engine/dates.ts and `likelyDate` from
// src/engine/likely.ts. For each view, partner and part it counts the supply available by each day, one day at a
// time, from the as-of date to the day after the latest lot arrives. It lists the builds at that partner that need
// the part in claim order, and gives each build the first day on which the supply by that day reaches the cumulative
// requirement through that build. A build whose part never gets there has no supply for that part.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { calculate, claimOrder } from "../../src/engine/calculate";
import { addDays, toDay, toIso } from "../../src/engine/dates";
import { likelyDate } from "../../src/engine/likely";
import type { Build, IsoDate, Lot, Plan, View } from "../../src/engine/types";
import { arbPlan, arbPlanWith, planFeatures } from "./support/arbitraries";

const NUM_RUNS = 300;
const HEAVY_NUM_RUNS = 200;

const VIEW_NAMES: readonly View[] = ["promised", "likely"];

// Plans where many builds at few partners compete for few parts, fed by many lots.
const arbHeavyCompetition = arbPlanWith({
  maxPartners: 2,
  maxParts: 3,
  minBuilds: 4,
  maxBuilds: 10,
  minLots: 2,
  maxLots: 16,
});

// ---------------------------------------------------------------------------------------------------------------
// The reference model
// ---------------------------------------------------------------------------------------------------------------

/** One build's claim, in the same shape as the engine's `Claim`. */
interface RefClaim {
  buildId: string;
  required: number;
  needDate: IsoDate;
  priority: number;
  rank: number | null;
}

/** One part of one build in one view. */
interface RefPart {
  required: number;
  needDate: IsoDate;
  /** Null when the part has no supply. */
  coveredDate: IsoDate | null;
}

/** One build in one view. */
interface RefView {
  earliestStart: IsoDate | null;
  daysLate: number | null;
  parts: Record<string, RefPart>;
}

// Required quantity of each part: racks times quantity per rack, added up over the BOM lines. Only parts with a
// quantity above zero. A build with an unknown rack type needs nothing.
function refRequired(plan: Plan, build: Build): Map<string, number> {
  const rackType = plan.rackTypes.find((r) => r.id === build.rackTypeId);
  const totals = new Map<string, number>();
  for (const line of rackType?.bom ?? []) {
    totals.set(line.partId, (totals.get(line.partId) ?? 0) + build.racks * line.qtyPerRack);
  }
  return new Map([...totals].filter(([, qty]) => qty > 0));
}

// The partner's kit days, or zero for an unknown partner.
function refKitDays(plan: Plan, build: Build): number {
  return plan.partners.find((p) => p.id === build.partnerId)?.kitDays ?? 0;
}

// Need date: planned start minus the partner's kit days.
function refNeedDate(plan: Plan, build: Build): IsoDate {
  return addDays(build.plannedStart, -refKitDays(plan, build));
}

// The build's first-in-line rank for this part at its own partner, or null. If it has several, the lowest counts.
function refRank(plan: Plan, build: Build, partId: string): number | null {
  const ranks = plan.firstInLine
    .filter((f) => f.partnerId === build.partnerId && f.partId === partId && f.buildId === build.id)
    .map((f) => f.rank);
  return ranks.length === 0 ? null : Math.min(...ranks);
}

// Compares two lists of numbers and strings item by item. Strings compare as plain code units.
function compareKeys(a: readonly (number | string)[], b: readonly (number | string)[]): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

// The claim-order key from the glossary: ranked builds first (lowest rank first), then need date, then priority
// (1 first), then build id.
function claimKey(c: RefClaim): (number | string)[] {
  return [c.rank === null ? 1 : 0, c.rank ?? 0, toDay(c.needDate), c.priority, c.buildId];
}

// The builds at a partner that need a part, in claim order.
function refClaimOrder(plan: Plan, partnerId: string, partId: string): RefClaim[] {
  const claims: RefClaim[] = [];
  for (const build of plan.builds) {
    if (build.partnerId !== partnerId) continue;
    const required = refRequired(plan, build).get(partId);
    if (required === undefined) continue;
    claims.push({
      buildId: build.id,
      required,
      needDate: refNeedDate(plan, build),
      priority: build.priority,
      rank: refRank(plan, build, partId),
    });
  }
  return claims.sort((a, b) => compareKeys(claimKey(a), claimKey(b)));
}

// A lot's date in a view: the promised date, or the likely date. A transfer keeps its own date in both.
function refViewDate(plan: Plan, lot: Lot, view: View): IsoDate {
  return view === "promised" ? lot.date : likelyDate(lot, plan.receipts);
}

// The day-by-day supply of one part at one partner in one view: stock on hand plus the open lots, each arriving on
// the later of the as-of date and its date in the view.
function refSupply(plan: Plan, asOf: IsoDate, view: View, partnerId: string, partId: string) {
  const asOfDay = toDay(asOf);
  const onHand = plan.stock
    .filter((s) => s.partnerId === partnerId && s.partId === partId)
    .reduce((sum, s) => sum + s.onHand, 0);
  const lots = plan.lots
    .filter((l) => l.partnerId === partnerId && l.partId === partId && l.status === "open" && l.qtyOpen > 0)
    .map((l) => ({ day: Math.max(asOfDay, toDay(refViewDate(plan, l, view))), qty: l.qtyOpen }));
  const lastDay = Math.max(asOfDay, ...lots.map((l) => l.day)) + 1;
  // The total supply available by day d: stock plus every lot that has arrived on or before d.
  const supplyBy = (d: number): number =>
    onHand + lots.filter((l) => l.day <= d).reduce((sum, l) => sum + l.qty, 0);
  return { firstDay: asOfDay, lastDay, supplyBy };
}

// The covered date of a part for a build: the first day the supply by that day reaches the cumulative requirement
// of every build up to and including this one in claim order. Null when that day never comes.
function refCoveredDate(plan: Plan, asOf: IsoDate, view: View, build: Build, partId: string): IsoDate | null {
  const claims = refClaimOrder(plan, build.partnerId, partId);
  const position = claims.findIndex((c) => c.buildId === build.id);
  const cumulative = claims.slice(0, position + 1).reduce((sum, c) => sum + c.required, 0);
  const { firstDay, lastDay, supplyBy } = refSupply(plan, asOf, view, build.partnerId, partId);
  for (let d = firstDay; d <= lastDay; d++) {
    if (supplyBy(d) >= cumulative) return toIso(d);
  }
  return null;
}

// One build in one view: each part it needs, then the earliest start and days late from the glossary.
function refView(plan: Plan, asOf: IsoDate, view: View, build: Build): RefView {
  const parts: Record<string, RefPart> = {};
  for (const [partId, required] of refRequired(plan, build)) {
    parts[partId] = {
      required,
      needDate: refNeedDate(plan, build),
      coveredDate: refCoveredDate(plan, asOf, view, build, partId),
    };
  }
  const covered = Object.values(parts).map((p) => p.coveredDate);
  if (covered.includes(null)) return { earliestStart: null, daysLate: null, parts };

  const plannedDay = toDay(build.plannedStart);
  // A build that needs no parts starts on its planned start.
  const readyDay =
    covered.length === 0 ? plannedDay : Math.max(...covered.map((d) => toDay(d as IsoDate))) + refKitDays(plan, build);
  const earliestDay = Math.max(plannedDay, readyDay);
  return { earliestStart: toIso(earliestDay), daysLate: earliestDay - plannedDay, parts };
}

// Every partner and part pair worth asking about: each listed partner with each listed part, plus each pair a build
// needs.
function pairsOf(plan: Plan): [string, string][] {
  const partners = new Set([...plan.partners.map((p) => p.id), ...plan.builds.map((b) => b.partnerId)]);
  const parts = new Set([...plan.parts.map((p) => p.id), ...plan.rackTypes.flatMap((r) => r.bom.map((l) => l.partId))]);
  return [...partners].flatMap((partnerId) => [...parts].map((partId): [string, string] => [partnerId, partId]));
}

// The reference answer for a whole plan, in the same shape as `engineSummary`.
function referenceSummary(plan: Plan, asOf: IsoDate) {
  const builds: Record<string, Record<View, RefView>> = {};
  for (const build of plan.builds) {
    builds[build.id] = {
      promised: refView(plan, asOf, "promised", build),
      likely: refView(plan, asOf, "likely", build),
    };
  }
  const claims: Record<string, RefClaim[]> = {};
  for (const [partnerId, partId] of pairsOf(plan)) {
    claims[`${partnerId} ${partId}`] = refClaimOrder(plan, partnerId, partId);
  }
  return { builds, claims };
}

// ---------------------------------------------------------------------------------------------------------------
// The engine's answer, cut down to the fields the reference model covers
// ---------------------------------------------------------------------------------------------------------------

function engineSummary(plan: Plan, asOf: IsoDate) {
  const result = calculate(plan, asOf);
  const builds: Record<string, Record<View, RefView>> = {};
  for (const [id, build] of Object.entries(result.builds)) {
    const views = {} as Record<View, RefView>;
    for (const view of VIEW_NAMES) {
      const got = build.views[view];
      const parts: Record<string, RefPart> = {};
      for (const [partId, part] of Object.entries(got.parts)) {
        parts[partId] = { required: part.required, needDate: part.needDate, coveredDate: part.coveredDate };
      }
      views[view] = { earliestStart: got.earliestStart, daysLate: got.daysLate, parts };
    }
    builds[id] = views;
  }
  const claims: Record<string, RefClaim[]> = {};
  for (const [partnerId, partId] of pairsOf(plan)) {
    claims[`${partnerId} ${partId}`] = claimOrder(plan, partnerId, partId).map((c) => ({
      buildId: c.buildId,
      required: c.required,
      needDate: c.needDate,
      priority: c.priority,
      rank: c.rank,
    }));
  }
  return { builds, claims };
}

// ---------------------------------------------------------------------------------------------------------------
// The properties
// ---------------------------------------------------------------------------------------------------------------

describe("Property 2: The engine matches a reference model", () => {
  it("matches on the shared generator's plans", () => {
    fc.assert(
      fc.property(arbPlan, ({ plan, asOf }) => {
        expect(engineSummary(plan, asOf)).toEqual(referenceSummary(plan, asOf));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("matches on plans with heavy competition: up to 10 builds and 16 lots at 1 or 2 partners", () => {
    fc.assert(
      fc.property(arbHeavyCompetition, ({ plan, asOf }) => {
        expect(engineSummary(plan, asOf)).toEqual(referenceSummary(plan, asOf));
      }),
      { numRuns: HEAVY_NUM_RUNS },
    );
  });

  it("the heavy-competition plans have the cases the comparison needs, so it isn't empty", () => {
    const sample = fc.sample(arbHeavyCompetition, { numRuns: 200 });
    const count = (has: (plan: Plan, asOf: IsoDate) => boolean): number =>
      sample.filter(({ plan, asOf }) => has(plan, asOf)).length;
    const feature = (name: keyof ReturnType<typeof planFeatures>) => (plan: Plan, asOf: IsoDate) =>
      planFeatures(plan, asOf)[name];

    // Each minimum is far below the count measured over 3 samples of 200 plans (in the comment), so a random seed
    // never fails the test, while a generator change that loses a case does.
    expect(count(feature("competingBuilds"))).toBeGreaterThan(150); // 197 to 200
    expect(count(feature("priorityTie"))).toBeGreaterThan(100); // 187 to 192
    expect(count(feature("needDateTie"))).toBeGreaterThan(60); // 89 to 92
    expect(count(feature("demandOverStock"))).toBeGreaterThan(100); // 187 to 190
    expect(count(feature("noSupplyPart"))).toBeGreaterThan(5); // 24 to 33
    expect(count(feature("pastDueLot"))).toBeGreaterThan(60); // 107 to 133
    expect(count(feature("lateSupplierLot"))).toBeGreaterThan(40); // 101 to 112
    expect(count(feature("firstInLine"))).toBeGreaterThan(20); // 60 to 68

    // Some build has a part covered by a lot that arrives after the as-of date, so the day-by-day walk matters.
    const coveredLater = (plan: Plan, asOf: IsoDate): boolean =>
      Object.values(referenceSummary(plan, asOf).builds).some((views) =>
        VIEW_NAMES.some((view) =>
          Object.values(views[view].parts).some((p) => p.coveredDate !== null && toDay(p.coveredDate) > toDay(asOf)),
        ),
      );
    expect(count(coveredLater)).toBeGreaterThan(100); // 140 to 159

    // Some build has a part with no supply on promised dates, so the no-supply flag is compared too.
    const noSupply = (plan: Plan, asOf: IsoDate): boolean =>
      Object.values(referenceSummary(plan, asOf).builds).some((views) =>
        Object.values(views.promised.parts).some((p) => p.coveredDate === null),
      );
    expect(count(noSupply)).toBeGreaterThan(40); // 79 to 93
  });
});
