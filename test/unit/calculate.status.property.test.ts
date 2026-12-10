// Feature: clear-to-build, Property 9: Status follows the two views
//
// Validates: Requirements 4.1, 4.4, 4.5, 4.6
//
// For any plan and as-of date, every build is calculated in both views, and its likely view is never earlier than its
// promised view:
//
// - for each part, the likely covered date is on or after the promised covered date when both exist, and a part with
//   no supply in the promised view has none in the likely view either;
// - the likely earliest start is on or after the promised earliest start, or the likely view has no supply.
//
// This holds because a likely date is a promised date plus a delay that is never negative, transfer lots and stock
// keep their dates, and the claim order uses need dates, which are the same in both views. So on every date the
// likely view has no more cumulative supply than the promised view, and each running requirement is reached no
// earlier.
//
// The build's status follows the two views. Short when the promised view is late or has no supply (days late null).
// At risk when the promised view is on time and the likely view is late or has no supply. Clear otherwise. Days late
// is null exactly when a part has no supply, so Clear means on time in both views with every part supplied. A build
// that needs no parts is Clear.
//
// At risk builds are rare in default plans (about 8% of plans have one), so a second run uses plans tuned toward
// them: 6 to 16 lot rows, and every supplier with 4 to 8 receipts that were all late, so every supplier lot is
// likely later than promised.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { calculate, classifyStatus } from "../../src/engine/calculate";
import { addDays, toDay } from "../../src/engine/dates";
import type { Build, BuildView, Plan, Receipt, Status } from "../../src/engine/types";
import { arbPlan, arbPlanWith, planFeatures } from "./support/arbitraries";
import type { GeneratedPlan } from "./support/arbitraries";

const NUM_RUNS = 300;

// ---------------------------------------------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------------------------------------------

// A generated plan with more lots, whose supplier records are replaced so that every supplier has 4 to 8 receipts,
// each 1 to 12 days late. Every supplier's likely delay is then 1 to 12 days, so every open supplier lot is likely
// later than promised. The receipts are 10, 20, 30 and so on days before the as-of date, each with its own lot
// reference, so the plan stays valid.
const arbLateSupplierPlan: fc.Arbitrary<GeneratedPlan> = arbPlanWith({ minLots: 6, maxLots: 16 }).chain(
  ({ plan, asOf }) =>
    fc
      .array(fc.array(fc.integer({ min: 1, max: 12 }), { minLength: 4, maxLength: 8 }), {
        minLength: plan.suppliers.length,
        maxLength: plan.suppliers.length,
      })
      .map((records): GeneratedPlan => {
        const receipts: Receipt[] = plan.suppliers.flatMap((supplier, i) =>
          records[i].map((daysLate, k): Receipt => {
            const receivedDate = addDays(asOf, -10 * (k + 1));
            return {
              supplierId: supplier.id,
              lotRef: `${supplier.id}-L${k + 1}`,
              firstPromised: addDays(receivedDate, -daysLate),
              receivedDate,
              daysLate,
            };
          }),
        );
        return { asOf, plan: { ...plan, receipts } };
      }),
);

// ---------------------------------------------------------------------------------------------------------------
// The expected status
// ---------------------------------------------------------------------------------------------------------------

// The status rule, written here from the requirements rather than taken from the engine.
function expectedStatus(promised: BuildView, likely: BuildView): Status {
  if (promised.daysLate === null || promised.daysLate > 0) return "Short";
  if (likely.daysLate === null || likely.daysLate > 0) return "AtRisk";
  return "Clear";
}

// The parts a build needs, worked out from the plan: racks times quantity per rack above zero, with a part listed on
// more than one BOM line added up. In id order. None when the build has zero racks.
function neededParts(plan: Plan, build: Build): string[] {
  const totals = new Map<string, number>();
  for (const line of plan.rackTypes.find((r) => r.id === build.rackTypeId)?.bom ?? []) {
    totals.set(line.partId, (totals.get(line.partId) ?? 0) + build.racks * line.qtyPerRack);
  }
  return [...totals]
    .filter(([, qty]) => qty > 0)
    .map(([partId]) => partId)
    .sort();
}

// ---------------------------------------------------------------------------------------------------------------
// The property
// ---------------------------------------------------------------------------------------------------------------

// What a run saw, so a test can check that every branch of the status rule came up.
interface Tally {
  clear: number;
  atRisk: number;
  short: number;
  // Builds that need no parts.
  noParts: number;
  // Parts whose likely covered date is strictly later than the promised one, so the date comparison isn't idle.
  likelyLater: number;
}

function emptyTally(): Tally {
  return { clear: 0, atRisk: 0, short: 0, noParts: 0, likelyLater: 0 };
}

function checkPlan({ plan, asOf }: GeneratedPlan, tally: Tally): void {
  const result = calculate(plan, asOf);
  expect(Object.keys(result.builds).sort()).toEqual(plan.builds.map((b) => b.id).sort());

  for (const build of plan.builds) {
    const b = result.builds[build.id];
    const { promised, likely } = b.views;
    const needed = neededParts(plan, build);

    // Requirement 4.1: the build is calculated in both views, over the same parts.
    expect(Object.keys(promised.parts).sort(), `${build.id} promised parts`).toEqual(needed);
    expect(Object.keys(likely.parts).sort(), `${build.id} likely parts`).toEqual(needed);

    // The likely view is never earlier than the promised view, part by part.
    for (const partId of needed) {
      const p = promised.parts[partId].coveredDate;
      const l = likely.parts[partId].coveredDate;
      const where = `${build.id} part ${partId}: promised ${p}, likely ${l}`;
      if (p === null) {
        expect(l, where).toBeNull();
      } else if (l !== null) {
        expect(toDay(l), where).toBeGreaterThanOrEqual(toDay(p));
        if (toDay(l) > toDay(p)) tally.likelyLater += 1;
      }
    }

    // And for the earliest start: a likely start needs a promised start on or before it.
    if (likely.earliestStart !== null) {
      const where = `${build.id}: promised start ${promised.earliestStart}, likely ${likely.earliestStart}`;
      expect(promised.earliestStart, where).not.toBeNull();
      if (promised.earliestStart !== null) {
        expect(toDay(likely.earliestStart), where).toBeGreaterThanOrEqual(toDay(promised.earliestStart));
      }
    }

    // Days late is null exactly when a part has no supply, so the status rule below covers "a part has no supply"
    // (Requirement 4.4) and "every part has supply" (Requirement 4.6).
    for (const [name, view] of [["promised", promised], ["likely", likely]] as const) {
      const noSupply = Object.values(view.parts).some((part) => part.coveredDate === null);
      expect(view.daysLate === null, `${build.id} ${name}: days late null when a part has no supply`).toBe(noSupply);
    }

    // Requirements 4.4 to 4.6: the status follows the two views, by the rule above and by the engine's classifier.
    const where = `${build.id}: promised ${promised.daysLate} days late, likely ${likely.daysLate}`;
    expect(b.status, where).toBe(expectedStatus(promised, likely));
    expect(b.status, where).toBe(classifyStatus(promised, likely));

    // A build that needs no parts is Clear.
    if (needed.length === 0) {
      expect(b.status, `${build.id} needs no parts`).toBe("Clear");
      tally.noParts += 1;
    }

    if (b.status === "Clear") tally.clear += 1;
    else if (b.status === "AtRisk") tally.atRisk += 1;
    else tally.short += 1;
  }
}

describe("Property 9: Status follows the two views", () => {
  it("(a) on default generated plans", () => {
    const tally = emptyTally();
    fc.assert(
      fc.property(arbPlan, (generated) => checkPlan(generated, tally)),
      { numRuns: NUM_RUNS },
    );
    // Over 300 plans, the default generator gives about 600 Clear, 500 Short and 13 to 31 At risk builds (measured
    // with 5 seeds). Zero-rack builds come up in about a third of plans.
    expect(tally.clear).toBeGreaterThan(0);
    expect(tally.short).toBeGreaterThan(0);
    expect(tally.noParts).toBeGreaterThan(0);
    expect(tally.likelyLater).toBeGreaterThan(0);
  });

  it("(b) on plans with more lots and late suppliers, tuned toward At risk builds", () => {
    const tally = emptyTally();
    fc.assert(
      fc.property(arbLateSupplierPlan, (generated) => {
        // The tuning took: the plan has a supplier with a positive likely delay. (Every supplier has one here.)
        expect(planFeatures(generated.plan, generated.asOf).lateSupplier).toBe(true);
        checkPlan(generated, tally);
      }),
      { numRuns: NUM_RUNS },
    );
    // Over 300 plans, this generator gave 78 to 101 At risk builds, in 64 to 82 plans (measured with 5 seeds).
    expect(tally.atRisk).toBeGreaterThan(0);
    expect(tally.clear).toBeGreaterThan(0);
    expect(tally.short).toBeGreaterThan(0);
    expect(tally.noParts).toBeGreaterThan(0);
    expect(tally.likelyLater).toBeGreaterThan(0);
  });
});
