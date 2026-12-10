// Feature: clear-to-build, Property 19: First in line is offered exactly when a lower-priority build is ahead
//
// Validates: Requirements 11.2
//
// For any plan and Short build X, with gating part P on promised dates at X's partner S, fixOptions produces a
// first-in-line candidate exactly when a build ahead of X in S's claim order for P has a higher priority number than
// X. In that candidate the builds ahead of X with an equal or better priority keep their order ahead of it.
//
// options.ts doesn't expose the candidate, and it offers the candidate only when it lowers X's promised days late
// (Requirement 11.7). So the test works out the candidate itself and checks the option list against it:
//
// (a) when no build ahead of X has a higher priority number, there is no first-in-line option;
// (b) a first-in-line option appears only when a lower-priority build is ahead (the same rule as (a), read the other
//     way);
// (c) the option's order is the builds ahead of X with a priority number at most X's, in claim order, then X, then
//     the builds behind X that already had a first-in-line rank for S and P, so that earlier decision stays in place.
//     In the plan with the option applied, the builds ahead of X are exactly the kept builds in their old order, every
//     lower-priority build that was ahead is now behind X, and the ranked builds behind X keep their ranks in order;
// (d) when a lower-priority build is ahead and the candidate lowers X's promised days late (worked out here with
//     applyOption and calculate), the option is offered, and when it doesn't lower it, the option isn't.
//
// The default generator gives fewer Short builds with a lower-priority build ahead, so a second run uses plans with 3
// to 8 builds at 1 or 2 partners sharing 1 to 3 parts, where builds compete for the same supply more often. Ranked
// builds come first in claim order, so a candidate lists a ranked build behind X only when X and a lower-priority
// build ahead of it are ranked too: 3 ranks for one partner and part. The shared generator makes at most 2, so a third
// run ranks 3 or more competing builds in a random order.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyOption } from "../../src/engine/apply";
import { calculate, claimOrder } from "../../src/engine/calculate";
import type { Claim } from "../../src/engine/calculate";
import type { OptionAction } from "../../src/engine/changes";
import { fixOptions } from "../../src/engine/options";
import { arbPlan, arbPlanWith } from "./support/arbitraries";
import type { GeneratedPlan } from "./support/arbitraries";

const NUM_RUNS = 300;

// Plans tuned so Short builds often have a lower-priority build ahead of them for their gating part.
const arbCompetingPlan: fc.Arbitrary<GeneratedPlan> = arbPlanWith({
  minBuilds: 3,
  maxBuilds: 8,
  maxPartners: 2,
  maxParts: 3,
});

// A competing plan where 3 or more builds that claim one part at one partner get first-in-line ranks, in a random
// order, in place of any ranks the plan had for that partner and part. Only then can a Short build have a
// lower-priority build ranked ahead of it and another ranked build behind it, which is when the candidate's order
// lists builds after X. The shared generator makes at most 2 ranks. Every ranked build claims the part at that
// partner, so the plan stays valid. A plan with no partner and part claimed by 3 builds is left as it is.
const arbRankedPlan: fc.Arbitrary<GeneratedPlan> = arbCompetingPlan.chain(({ plan, asOf }) => {
  const groups = plan.partners.flatMap((partner) =>
    plan.parts
      .map((part) => ({
        partnerId: partner.id,
        partId: part.id,
        buildIds: claimOrder(plan, partner.id, part.id).map((c) => c.buildId),
      }))
      .filter((g) => g.buildIds.length >= 3),
  );
  if (groups.length === 0) return fc.constant({ plan, asOf });
  return fc
    .constantFrom(...groups)
    .chain((g) =>
      fc.shuffledSubarray(g.buildIds, { minLength: 3 }).map((ranked): GeneratedPlan => {
        const others = plan.firstInLine.filter((f) => !(f.partnerId === g.partnerId && f.partId === g.partId));
        const firstInLine = [
          ...others,
          ...ranked.map((buildId, k) => ({ partnerId: g.partnerId, partId: g.partId, buildId, rank: k + 1 })),
        ];
        return { asOf, plan: { ...plan, firstInLine } };
      }),
    );
});

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------

// What a run saw, so a test can check that every branch of the rule came up.
interface Tally {
  shortBuilds: number;
  // (a) No build ahead of X has a higher priority number, so there is no candidate.
  noLowerAhead: number;
  // (d) A lower-priority build is ahead and the candidate lowers X's days late, so the option is offered.
  offered: number;
  // A lower-priority build is ahead, but the candidate doesn't lower X's days late, so it isn't offered.
  notLowering: number;
  // Offered options that keep at least one build ahead of X.
  keptAhead: number;
  // Offered options whose order lists builds that were already ranked behind X.
  rankedBehind: number;
}

function emptyTally(): Tally {
  return { shortBuilds: 0, noLowerAhead: 0, offered: 0, notLowering: 0, keptAhead: 0, rankedBehind: 0 };
}

// True when going from `before` to `after` promised days late is an improvement: fewer days, or a date where there
// was no supply (null).
function isLower(before: number | null, after: number | null): boolean {
  if (after === null) return false;
  return before === null || after < before;
}

// The candidate's order, from the rule in the design and task 5.3.
function candidateOrder(claims: readonly Claim[], index: number): string[] {
  const selected = claims[index];
  return [
    ...claims
      .slice(0, index)
      .filter((c) => c.priority <= selected.priority)
      .map((c) => c.buildId),
    selected.buildId,
    ...claims
      .slice(index + 1)
      .filter((c) => c.rank !== null)
      .map((c) => c.buildId),
  ];
}

// A short description of a claim order for failure messages: "B01 p2 r1, B03 p1, ...".
function describeClaims(claims: readonly Claim[]): string {
  return claims.map((c) => `${c.buildId} p${c.priority}${c.rank === null ? "" : ` r${c.rank}`}`).join(", ");
}

// ---------------------------------------------------------------------------------------------------------------
// The property
// ---------------------------------------------------------------------------------------------------------------

function checkPlan({ plan, asOf }: GeneratedPlan, tally: Tally): void {
  const current = calculate(plan, asOf);

  for (const build of plan.builds) {
    const x = current.builds[build.id];
    if (x.status !== "Short") continue;
    tally.shortBuilds += 1;

    const partnerId = build.partnerId;
    const partId = x.views.promised.gatingPart;
    const claims = claimOrder(plan, partnerId, partId);
    const index = claims.findIndex((c) => c.buildId === build.id);
    const where = `${build.id} at ${partnerId} for ${partId}, claim order: ${describeClaims(claims)}`;
    // A Short build's gating part is one it needs, so it makes a claim on it.
    expect(index, where).toBeGreaterThanOrEqual(0);
    const selected = claims[index];
    const ahead = claims.slice(0, index);
    const lowerAhead = ahead.some((c) => c.priority > selected.priority);

    const result = fixOptions(plan, asOf, build.id);
    expect(result.partId, where).toBe(partId);
    expect(result.partnerId, where).toBe(partnerId);
    const jumps = result.options.filter((o) => o.type === "first_in_line");
    expect(jumps.length, `${where}: at most one first-in-line option`).toBeLessThanOrEqual(1);
    const offered = jumps.at(0);

    // (a) and (b): no lower-priority build ahead, no first-in-line option.
    if (!lowerAhead) {
      expect(offered, `${where}: no lower-priority build is ahead, so no first-in-line option`).toBeUndefined();
      tally.noLowerAhead += 1;
      continue;
    }

    // The candidate, worked out here, and whether it lowers X's promised days late.
    const order = candidateOrder(claims, index);
    const action: OptionAction = { type: "first_in_line", partnerId, partId, order };
    const changed = applyOption(plan, action);
    const before = x.views.promised.daysLate;
    const after = calculate(changed, asOf).builds[build.id].views.promised.daysLate;

    // (d): offered exactly when the candidate lowers X's promised days late.
    if (!isLower(before, after)) {
      expect(offered, `${where}: the candidate leaves ${build.id} at ${after} days late (was ${before})`).toBeUndefined();
      tally.notLowering += 1;
      continue;
    }
    expect(offered, `${where}: the candidate takes ${build.id} from ${before} to ${after} days late`).toBeDefined();
    if (offered === undefined) continue;
    tally.offered += 1;

    // (c): the option is the candidate.
    expect(offered.id, where).toBe(`first-in-line:${partnerId}:${partId}:${build.id}`);
    expect(offered.buildId, where).toBe(build.id);
    expect(offered.partId, where).toBe(partId);
    expect(offered.partnerId, where).toBe(partnerId);
    expect(offered.shipment, where).toBe(false);
    expect(offered.action, where).toEqual(action);

    // In the plan with the offered option applied, the builds ahead of X with an equal or better priority are still
    // ahead of it in their old order, and nothing else is.
    const kept = ahead.filter((c) => c.priority <= selected.priority).map((c) => c.buildId);
    const jumped = ahead.filter((c) => c.priority > selected.priority).map((c) => c.buildId);
    const rankedBehind = claims
      .slice(index + 1)
      .filter((c) => c.rank !== null)
      .map((c) => c.buildId);
    const newClaims = claimOrder(applyOption(plan, offered.action), partnerId, partId);
    const newIndex = newClaims.findIndex((c) => c.buildId === build.id);
    const newAhead = newClaims.slice(0, newIndex).map((c) => c.buildId);
    const newBehind = newClaims.slice(newIndex + 1);
    expect(newAhead, `${where}: ahead after the jump`).toEqual(kept);
    for (const id of jumped) {
      expect(
        newBehind.some((c) => c.buildId === id),
        `${where}: ${id} has a higher priority number and is behind after the jump`,
      ).toBe(true);
    }
    // The builds already ranked behind X keep a rank, in the same order.
    expect(
      newBehind.filter((c) => c.rank !== null).map((c) => c.buildId),
      `${where}: ranked builds behind after the jump`,
    ).toEqual(rankedBehind);

    if (kept.length > 0) tally.keptAhead += 1;
    if (rankedBehind.length > 0) tally.rankedBehind += 1;
  }
}

describe("Property 19: First in line is offered exactly when a lower-priority build is ahead", () => {
  // The counts in the comments below are over 300 plans, measured with 5 or 6 random seeds. "Not lowered" is a
  // candidate that exists but doesn't lower X's days late.

  it("(a) on default generated plans", () => {
    const tally = emptyTally();
    fc.assert(
      fc.property(arbPlan, (generated) => checkPlan(generated, tally)),
      { numRuns: NUM_RUNS },
    );
    // About 500 Short builds: about 400 with no lower-priority build ahead, 22 to 49 offered and about 80 not
    // lowered. The shared generator makes at most 2 ranks, so no ranked build is ever behind X here.
    expect(tally.shortBuilds).toBeGreaterThan(0);
    expect(tally.noLowerAhead).toBeGreaterThan(0);
    expect(tally.offered).toBeGreaterThan(0);
    expect(tally.notLowering).toBeGreaterThan(0);
  });

  it("(b) on plans tuned so builds compete for one part", () => {
    const tally = emptyTally();
    fc.assert(
      fc.property(arbCompetingPlan, (generated) => checkPlan(generated, tally)),
      { numRuns: NUM_RUNS },
    );
    // About 650 Short builds: about 470 with no lower-priority build ahead, 62 to 101 offered (32 to 56 of them
    // keeping a build ahead of X) and about 115 not lowered.
    expect(tally.noLowerAhead).toBeGreaterThan(0);
    expect(tally.offered).toBeGreaterThan(0);
    expect(tally.notLowering).toBeGreaterThan(0);
    expect(tally.keptAhead).toBeGreaterThan(0);
  });

  it("(c) on competing plans with 3 or more ranked builds for one part", () => {
    const tally = emptyTally();
    fc.assert(
      fc.property(arbRankedPlan, (generated) => checkPlan(generated, tally)),
      { numRuns: NUM_RUNS },
    );
    // About 700 Short builds: about 420 with no lower-priority build ahead, 87 to 109 offered (48 to 69 keeping a
    // build ahead of X, 18 to 29 listing ranked builds behind X) and about 165 not lowered.
    expect(tally.noLowerAhead).toBeGreaterThan(0);
    expect(tally.offered).toBeGreaterThan(0);
    expect(tally.notLowering).toBeGreaterThan(0);
    expect(tally.keptAhead).toBeGreaterThan(0);
    expect(tally.rankedBehind).toBeGreaterThan(0);
  });
});
