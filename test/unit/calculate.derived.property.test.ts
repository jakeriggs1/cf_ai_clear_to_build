// Feature: clear-to-build, Property 3: The derived build fields follow their formulas
//
// Validates: Requirements 3.10, 3.11
//
// For any plan and as-of date, in both views, each build's earliest start, days late, projected site date and gating
// part follow from the coverage the engine reports for the build's parts:
//
// - if a part has no supply (covered date null), the three dates and days late are null, and the gating part is the
//   lowest id among the parts with no supply;
// - otherwise earliest start = max(planned start, latest covered date + kit days), days late = earliest start -
//   planned start (never negative), projected site date = site date + days late, and the gating part is the lowest id
//   among the parts with the latest covered date;
// - a build that needs no parts (zero racks, or a rack type the plan doesn't have) has no parts, an empty gating
//   part, its planned start as its earliest start and 0 days late.
//
// Kit days come from the build's partner, and are 0 when the plan has no partner with that id. The test reads the
// engine's own part coverage, so it checks only the build-level formulas; the covered dates themselves are checked
// against a reference model in Property 2.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { calculate } from "../../src/engine/calculate";
import { addDays, daysBetween, maxDate, toDay } from "../../src/engine/dates";
import type { Build, BuildView, IsoDate, Plan, View } from "../../src/engine/types";
import { arbPlan, arbPlanWith, type GeneratedPlan } from "./support/arbitraries";

const NUM_RUNS = 300;

const VIEWS: readonly View[] = ["promised", "likely"];

// A rack type id no generated plan has.
const MISSING_RACK_TYPE = "R-MISSING";

// ---------------------------------------------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------------------------------------------

// Plans with more builds and parts at fewer partners, so builds compete harder and ties in covered dates and in
// no-supply parts come up more often.
const arbCrowdedPlan: fc.Arbitrary<GeneratedPlan> = arbPlanWith({
  maxPartners: 2,
  minParts: 2,
  minBuilds: 4,
  maxBuilds: 12,
  maxLots: 12,
});

// A generated plan with some missing references. About 1 build in 4 points at a rack type the plan doesn't have, and
// half the time the first partner is taken out of the partner list while its builds, stock and lots stay, so its
// builds still have supply but get zero kit days.
const arbPlanWithMissingRefs: fc.Arbitrary<GeneratedPlan> = arbPlan.chain(({ plan, asOf }) =>
  fc
    .record({
      dropFirstPartner: fc.boolean(),
      missingRackType: fc.array(
        fc.integer({ min: 0, max: 3 }).map((n) => n === 0),
        { minLength: plan.builds.length, maxLength: plan.builds.length },
      ),
    })
    .map(({ dropFirstPartner, missingRackType }): GeneratedPlan => {
      const builds = plan.builds.map(
        (b, i): Build => (missingRackType[i] ? { ...b, rackTypeId: MISSING_RACK_TYPE } : b),
      );
      const partners = dropFirstPartner ? plan.partners.slice(1) : plan.partners;
      return { asOf, plan: { ...plan, builds, partners } };
    }),
);

// ---------------------------------------------------------------------------------------------------------------
// The expected build-level fields
// ---------------------------------------------------------------------------------------------------------------

interface Derived {
  earliestStart: IsoDate | null;
  daysLate: number | null;
  projectedSiteDate: IsoDate | null;
  gatingPart: string;
}

function derivedOf(view: BuildView): Derived {
  const { earliestStart, daysLate, projectedSiteDate, gatingPart } = view;
  return { earliestStart, daysLate, projectedSiteDate, gatingPart };
}

// The parts a build needs, in id order: every part on its rack type's BOM with racks x quantity per rack above zero.
// None when the build has zero racks or its rack type isn't in the plan.
function neededParts(plan: Plan, build: Build): string[] {
  const rackType = plan.rackTypes.find((r) => r.id === build.rackTypeId);
  const totals = new Map<string, number>();
  for (const line of rackType?.bom ?? []) {
    totals.set(line.partId, (totals.get(line.partId) ?? 0) + build.racks * line.qtyPerRack);
  }
  return [...totals]
    .filter(([, qty]) => qty > 0)
    .map(([partId]) => partId)
    .sort();
}

// The build's partner's kit days, or 0 when the plan has no partner with that id.
function kitDaysOf(plan: Plan, build: Build): number {
  return plan.partners.find((p) => p.id === build.partnerId)?.kitDays ?? 0;
}

// The lowest id in plain text order (UTF-16 code units, which is what the default sort uses).
function lowest(ids: readonly string[]): string {
  return [...ids].sort()[0];
}

// The fields the formulas give for a build, from the coverage of its parts in one view.
function expectedDerived(build: Build, kitDays: number, parts: BuildView["parts"]): Derived {
  const entries = Object.entries(parts);
  if (entries.length === 0) {
    return { earliestStart: build.plannedStart, daysLate: 0, projectedSiteDate: build.siteDate, gatingPart: "" };
  }

  const noSupply = entries.filter(([, p]) => p.coveredDate === null).map(([partId]) => partId);
  if (noSupply.length > 0) {
    return { earliestStart: null, daysLate: null, projectedSiteDate: null, gatingPart: lowest(noSupply) };
  }

  const covered: [string, IsoDate][] = [];
  for (const [partId, p] of entries) if (p.coveredDate !== null) covered.push([partId, p.coveredDate]);
  const [first, ...rest] = covered.map(([, date]) => date);
  const latest = maxDate(first, ...rest);
  const earliestStart = maxDate(build.plannedStart, addDays(latest, kitDays));
  const daysLate = daysBetween(build.plannedStart, earliestStart);
  return {
    earliestStart,
    daysLate,
    projectedSiteDate: addDays(build.siteDate, daysLate),
    gatingPart: lowest(covered.filter(([, date]) => toDay(date) === toDay(latest)).map(([partId]) => partId)),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The property
// ---------------------------------------------------------------------------------------------------------------

function checkPlan({ plan, asOf }: GeneratedPlan): void {
  const result = calculate(plan, asOf);
  expect(Object.keys(result.builds).sort()).toEqual(plan.builds.map((b) => b.id).sort());

  for (const build of plan.builds) {
    const kitDays = kitDaysOf(plan, build);
    const needed = neededParts(plan, build);
    for (const view of VIEWS) {
      const v = result.builds[build.id].views[view];
      const where = `${build.id}, ${view} view`;
      expect(Object.keys(v.parts).sort(), where).toEqual(needed);
      expect(derivedOf(v), where).toEqual(expectedDerived(build, kitDays, v.parts));
      if (v.daysLate !== null) expect(v.daysLate, where).toBeGreaterThanOrEqual(0);
    }
  }
}

describe("Property 3: The derived build fields follow their formulas", () => {
  it("(a) on default generated plans", () => {
    fc.assert(fc.property(arbPlan, checkPlan), { numRuns: NUM_RUNS });
  });

  it("(b) on crowded plans with more builds and parts at fewer partners", () => {
    fc.assert(fc.property(arbCrowdedPlan, checkPlan), { numRuns: NUM_RUNS });
  });

  it("(c) on plans with unknown rack types and a missing partner", () => {
    fc.assert(fc.property(arbPlanWithMissingRefs, checkPlan), { numRuns: NUM_RUNS });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The cases the property covers
// ---------------------------------------------------------------------------------------------------------------

type Case =
  // The build needs no parts.
  | "noParts"
  // A part has no supply.
  | "noSupply"
  // Two or more parts have no supply, so the lowest-id tie-break among them decides the gating part.
  | "noSupplyTie"
  // A part with no supply gates over a dated part with a lower id.
  | "noSupplyOverDated"
  // Every part is covered and the build is on time.
  | "onTime"
  // Every part is covered and the build is late.
  | "late"
  // Late only because of kit days: the latest covered date is on or before the planned start.
  | "lateByKitDays"
  // Two or more parts share the latest covered date.
  | "coveredTie"
  // Every part is covered at a build whose partner isn't in the plan, so kit days are 0.
  | "missingPartnerCovered";

function casesOf(plan: Plan, build: Build, view: BuildView): Case[] {
  const entries = Object.entries(view.parts);
  if (entries.length === 0) return ["noParts"];
  const out: Case[] = [];
  const noSupply = entries.filter(([, p]) => p.coveredDate === null).map(([partId]) => partId);
  if (noSupply.length > 0) {
    out.push("noSupply");
    if (noSupply.length >= 2) out.push("noSupplyTie");
    if (entries.some(([partId, p]) => p.coveredDate !== null && partId < lowest(noSupply))) {
      out.push("noSupplyOverDated");
    }
    return out;
  }
  const days = entries.map(([, p]) => toDay(p.coveredDate as IsoDate));
  const latest = Math.max(...days);
  const late = (view.daysLate ?? 0) > 0;
  out.push(late ? "late" : "onTime");
  if (late && latest <= toDay(build.plannedStart)) out.push("lateByKitDays");
  if (days.filter((d) => d === latest).length >= 2) out.push("coveredTie");
  if (!plan.partners.some((p) => p.id === build.partnerId)) out.push("missingPartnerCovered");
  return out;
}

// The least number of build views (both views of every build, over SAMPLE_SIZE plans drawn with a fixed seed) each
// case must appear in for each generator. The comment on each line is the count measured with that seed. The
// minimums are about a third of it, so a small change to the generator doesn't fail the test, while losing a case
// does.
const SAMPLE_SIZE = 300;
const SEED = 3;

const MINIMUM_VIEWS: Record<"default" | "crowded" | "missingRefs", Partial<Record<Case, number>>> = {
  default: {
    noParts: 70, // 220
    noSupply: 250, // 816
    noSupplyTie: 70, // 216
    noSupplyOverDated: 50, // 152
    onTime: 300, // 1046
    late: 90, // 272
    lateByKitDays: 25, // 77
    coveredTie: 45, // 139
  },
  crowded: {
    noParts: 150, // 486
    noSupply: 600, // 2008
    noSupplyTie: 200, // 694
    noSupplyOverDated: 150, // 510
    onTime: 500, // 1513
    late: 200, // 701
    lateByKitDays: 35, // 114
    coveredTie: 90, // 273
  },
  missingRefs: {
    noParts: 250, // 842
    noSupply: 150, // 524
    noSupplyTie: 35, // 108
    noSupplyOverDated: 30, // 100
    onTime: 250, // 817
    late: 50, // 171
    lateByKitDays: 12, // 39
    coveredTie: 40, // 119
    missingPartnerCovered: 120, // 394
  },
};

describe("Property 3: the generators reach every case the formulas have", () => {
  const generators: [keyof typeof MINIMUM_VIEWS, fc.Arbitrary<GeneratedPlan>][] = [
    ["default", arbPlan],
    ["crowded", arbCrowdedPlan],
    ["missingRefs", arbPlanWithMissingRefs],
  ];

  it.each(generators)("%s plans", (name, arb) => {
    const counts = new Map<Case, number>();
    for (const { plan, asOf } of fc.sample(arb, { numRuns: SAMPLE_SIZE, seed: SEED })) {
      const result = calculate(plan, asOf);
      for (const build of plan.builds) {
        for (const view of VIEWS) {
          for (const c of casesOf(plan, build, result.builds[build.id].views[view])) {
            counts.set(c, (counts.get(c) ?? 0) + 1);
          }
        }
      }
    }
    for (const [c, min] of Object.entries(MINIMUM_VIEWS[name]) as [Case, number][]) {
      const n = counts.get(c) ?? 0;
      expect(n, `${c} occurred in ${n} build views`).toBeGreaterThanOrEqual(min);
    }
  });
});
