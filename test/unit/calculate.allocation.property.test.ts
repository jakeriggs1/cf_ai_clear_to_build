// Feature: clear-to-build, Property 6: Allocations never exceed supply
//
// Validates: Requirements 3.13
//
// For any plan, partner, part, view and date, the builds whose covered date is on or before that date need no more of
// the part, together, than the partner's cumulative supply of it on that date. A build with no supply (covered date
// null) is not allocated anything, so it is left out of the sum.
//
// The supply and the required quantities are worked out here from the plan, not read from the engine. Stock on hand
// counts on the as-of date. Each open lot with something left to deliver counts on its date in the view, moved to the
// as-of date when it is earlier: a supplier lot's likely date comes from likelyDate, and a transfer lot keeps its own
// date. Required quantities come from the BOMs, and the engine's parts must match them, so an engine that understated
// a requirement or dropped a claim could not hide an over-allocation.
//
// A second check covers the claim order. At one partner and for one part, a build earlier in claimOrder is never
// covered later than a build after it, and once a build has no supply, every build after it has none either.
//
// Each check runs on the default plans and on crowded plans, with more builds and lots on at most two partners, where
// builds compete harder for the same supply.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { calculate, claimOrder } from "../../src/engine/calculate";
import { toDay, toIso } from "../../src/engine/dates";
import { likelyDate } from "../../src/engine/likely";
import type { CalculatedResult, IsoDate, Plan, View } from "../../src/engine/types";
import { arbPlan, arbPlanWith, type GeneratedPlan } from "./support/arbitraries";

const NUM_RUNS = 300;

const VIEW_NAMES: readonly View[] = ["promised", "likely"];

// More builds and lots on at most two partners, so several builds often claim the same part at one partner.
const arbCrowdedPlan = arbPlanWith({ minBuilds: 4, maxBuilds: 10, maxPartners: 2, maxLots: 12 });

// Each generator, with the fewest plans out of 200 that must show each case for the checks to mean something. The
// measured counts were about 126 and 34 for the default plans and 179 and 90 for the crowded plans, so these minimums
// sit well below what a run gives.
interface Generator {
  readonly name: string;
  readonly arb: fc.Arbitrary<GeneratedPlan>;
  /** Plans where two or more builds at one partner are both covered for the same part. */
  readonly minCompeting: number;
  /** Plans where one partner and part has both a covered build and a build with no supply. */
  readonly minShort: number;
}

const GENERATORS: readonly Generator[] = [
  { name: "default plans", arb: arbPlan, minCompeting: 80, minShort: 12 },
  { name: "crowded plans", arb: arbCrowdedPlan, minCompeting: 130, minShort: 50 },
];

// ---------------------------------------------------------------------------------------------------------------
// Demand and supply, worked out from the plan
// ---------------------------------------------------------------------------------------------------------------

// What the builds at one partner need of one part. Each build appears once, with racks times quantity per rack,
// summed over its BOM lines for the part. Builds that need none of the part are left out.
interface PairDemand {
  readonly partnerId: string;
  readonly partId: string;
  readonly required: Map<string, number>;
}

function demandOf(plan: Plan): PairDemand[] {
  const boms = new Map(plan.rackTypes.map((r) => [r.id, r.bom]));
  const pairs = new Map<string, PairDemand>();
  for (const build of plan.builds) {
    const totals = new Map<string, number>();
    for (const line of boms.get(build.rackTypeId) ?? []) {
      totals.set(line.partId, (totals.get(line.partId) ?? 0) + build.racks * line.qtyPerRack);
    }
    for (const [partId, qty] of totals) {
      if (qty <= 0) continue;
      const key = JSON.stringify([build.partnerId, partId]);
      let pair = pairs.get(key);
      if (pair === undefined) {
        pair = { partnerId: build.partnerId, partId, required: new Map() };
        pairs.set(key, pair);
      }
      pair.required.set(build.id, qty);
    }
  }
  return [...pairs.values()];
}

// One arrival of a part at a partner, on a day number.
interface Arrival {
  readonly day: number;
  readonly qty: number;
}

// A partner's arrivals of one part in one view: stock on hand on the as-of date, and each open lot with something
// left to deliver on max(as-of date, its date in the view).
function arrivalsOf(plan: Plan, asOf: IsoDate, partnerId: string, partId: string, view: View): Arrival[] {
  const asOfDay = toDay(asOf);
  const arrivals: Arrival[] = [];
  for (const row of plan.stock) {
    if (row.partnerId === partnerId && row.partId === partId && row.onHand > 0) {
      arrivals.push({ day: asOfDay, qty: row.onHand });
    }
  }
  for (const lot of plan.lots) {
    if (lot.partnerId !== partnerId || lot.partId !== partId) continue;
    if (lot.status !== "open" || lot.qtyOpen <= 0) continue;
    const date = view === "likely" ? likelyDate(lot, plan.receipts) : lot.date;
    arrivals.push({ day: Math.max(asOfDay, toDay(date)), qty: lot.qtyOpen });
  }
  return arrivals;
}

// The partner's cumulative supply on a day: everything that has arrived on or before it.
function suppliedBy(arrivals: readonly Arrival[], day: number): number {
  let total = 0;
  for (const a of arrivals) if (a.day <= day) total += a.qty;
  return total;
}

// ---------------------------------------------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------------------------------------------

function coveredDateOf(result: CalculatedResult, buildId: string, view: View, partId: string): IsoDate | null {
  const part = result.builds[buildId]?.views[view].parts[partId];
  expect(part, `${buildId} has no ${partId} coverage in the ${view} view`).toBeDefined();
  return part?.coveredDate ?? null;
}

// Every allocation the engine makes stays within the supply that has arrived by its covered date.
function checkAllocations({ plan, asOf }: GeneratedPlan): void {
  const result = calculate(plan, asOf);
  const demand = demandOf(plan);

  // The engine's parts for each build are exactly the parts worked out here, with the same quantities, so the sums
  // below see every allocation it makes.
  for (const build of plan.builds) {
    const expected: Record<string, number> = {};
    for (const pair of demand) {
      const qty = pair.required.get(build.id);
      if (pair.partnerId === build.partnerId && qty !== undefined) expected[pair.partId] = qty;
    }
    for (const view of VIEW_NAMES) {
      const parts = result.builds[build.id].views[view].parts;
      const actual = Object.fromEntries(Object.entries(parts).map(([partId, p]) => [partId, p.required]));
      expect(actual, `${build.id} parts in the ${view} view`).toEqual(expected);
    }
  }

  for (const { partnerId, partId, required } of demand) {
    for (const view of VIEW_NAMES) {
      const where = `${partId} at ${partnerId} in the ${view} view`;
      const arrivals = arrivalsOf(plan, asOf, partnerId, partId, view);
      const total = suppliedBy(arrivals, Number.POSITIVE_INFINITY);

      // The covered builds and their covered days. A build with no supply is not allocated anything.
      const covered: { buildId: string; qty: number; day: number }[] = [];
      for (const [buildId, qty] of required) {
        const date = coveredDateOf(result, buildId, view, partId);
        if (date === null) continue;
        expect(qty, `${buildId} needs more ${where} than the partner ever gets`).toBeLessThanOrEqual(total);
        covered.push({ buildId, qty, day: toDay(date) });
      }

      // Cumulative supply only steps up on an arrival day and the allocated sum only steps up on a covered day, so
      // checking those days (and the as-of date) checks every date.
      const days = new Set([toDay(asOf), ...arrivals.map((a) => a.day), ...covered.map((c) => c.day)]);
      for (const day of days) {
        let allocated = 0;
        for (const c of covered) if (c.day <= day) allocated += c.qty;
        expect(allocated, `allocated ${where} by ${toIso(day)}`).toBeLessThanOrEqual(suppliedBy(arrivals, day));
      }
    }
  }
}

// Builds earlier in claim order are covered no later than builds after them.
function checkClaimOrder({ plan, asOf }: GeneratedPlan): void {
  const result = calculate(plan, asOf);
  for (const { partnerId, partId, required } of demandOf(plan)) {
    const order = claimOrder(plan, partnerId, partId);
    const where = `${partId} at ${partnerId}`;

    // The claim order lists every build that needs the part at the partner once, with its required quantity.
    expect(order.map((c) => c.buildId).sort(), `claim order for ${where}`).toEqual([...required.keys()].sort());
    for (const claim of order) expect(claim.required).toBe(required.get(claim.buildId));

    // Neighbors are enough: when every build with supply comes right after a build with supply that is covered no
    // later, the same holds for any two builds in the order.
    for (const view of VIEW_NAMES) {
      const dates = order.map((c) => coveredDateOf(result, c.buildId, view, partId));
      for (let i = 1; i < dates.length; i++) {
        const earlier = dates[i - 1];
        const later = dates[i];
        if (later === null) continue;
        const pairText = `${order[i - 1].buildId} before ${order[i].buildId} for ${where} in the ${view} view`;
        expect(earlier, `${pairText}: the earlier build has no supply`).not.toBeNull();
        if (earlier !== null) expect(toDay(earlier), pairText).toBeLessThanOrEqual(toDay(later));
      }
    }
  }
}

// Which cases a plan shows: two or more covered builds competing for one part at one partner, and a partner and part
// with both a covered build and a build with no supply.
function coverageCases({ plan, asOf }: GeneratedPlan): { competing: boolean; short: boolean } {
  const result = calculate(plan, asOf);
  let competing = false;
  let short = false;
  for (const { partId, required } of demandOf(plan)) {
    const ids = [...required.keys()];
    for (const view of VIEW_NAMES) {
      const covered = ids.filter((id) => (result.builds[id]?.views[view].parts[partId]?.coveredDate ?? null) !== null);
      if (covered.length >= 2) competing = true;
      if (covered.length >= 1 && covered.length < ids.length) short = true;
    }
  }
  return { competing, short };
}

// ---------------------------------------------------------------------------------------------------------------
// The properties
// ---------------------------------------------------------------------------------------------------------------

describe("Property 6: Allocations never exceed supply", () => {
  describe.each(GENERATORS)("on $name", ({ arb, minCompeting, minShort }) => {
    it("the builds covered by each date need no more than the supply that has arrived by that date", () => {
      fc.assert(fc.property(arb, checkAllocations), { numRuns: NUM_RUNS });
    });

    it("a build earlier in claim order is never covered later than a build after it", () => {
      fc.assert(fc.property(arb, checkClaimOrder), { numRuns: NUM_RUNS });
    });

    it("the plans often have competing builds and shortages, so the checks above aren't empty", () => {
      const cases = fc.sample(arb, { numRuns: 200 }).map(coverageCases);
      expect(cases.filter((c) => c.competing).length).toBeGreaterThanOrEqual(minCompeting);
      expect(cases.filter((c) => c.short).length).toBeGreaterThanOrEqual(minShort);
    });
  });
});
