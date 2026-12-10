// Feature: clear-to-build, Property 20: Transfers ship the shortfall and harm nobody at the sender
//
// **Validates: Requirements 11.3, 11.4, 11.5, 11.7**
//
// For any plan and Short build X, with promised gating part P at partner S, every transfer option fixOptions offers:
//
// - ships exactly the shortfall q: the cumulative requirement of P through X in S's claim order, minus S's supply of
//   P that arrives on or before X's need date on promised dates;
// - comes from another partner T that has a lane to S and at least q of P on hand;
// - arrives on the as-of date plus the lane's days;
// - gives no build at T a later earliest start on promised or likely dates (a build that loses its supply counts as
//   later);
// - lowers X's promised days late (a build with no supply that gets a date counts as lower).
//
// The converse is checked too. For each other partner T, the test decides on its own whether T can ship: it needs a
// lane to S and q on hand, and the shipment, applied with applyOption and recalculated, must harm nobody at T and lower
// X's promised days late. A transfer from T is offered exactly when all of that holds, and it is then the action the
// test built.
//
// The shortfall is worked out here: the claim order comes from claimOrder, and S's supply by the need date is added up
// from the plan's stock rows and open lots, with a lot dated before the as-of date counted on the as-of date. Stock
// counts on the as-of date, so when X's need date is before the as-of date, nothing counts and q is the whole
// cumulative requirement.
//
// The generator makes at most one lane per pair of partners and at most one stock row per partner and part, so "the
// lane" and "the stock on hand" are unambiguous. Where the plan could have more, the test uses the fastest lane, as
// the design does for a lane per sending partner, and the first stock row, which is the one applyOption ships from.
//
// The checks run on the default plans and on plans with at least 2 partners and 3 to 8 builds, where lanes and
// competing builds are common. Each (Short build, other partner) pair is counted as one case: offered, dropped because
// the sender would be harmed, dropped because the sender lacks stock, dropped because it would not help, or no lane.
// On the plans with at least 2 partners, every case must occur. Over 8 runs of 500 such plans the counts were 74 to 89
// offered, 16 to 29 dropped for harm, 355 to 453 dropped for stock, 13 to 33 that would not help, and 1424 to 1584
// with no lane. The default plans often have one partner, so their counts are not checked.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyOption } from "../../src/engine/apply";
import { calculate, claimOrder, VIEWS } from "../../src/engine/calculate";
import type { OptionAction } from "../../src/engine/changes";
import { addDays, toDay } from "../../src/engine/dates";
import { fixOptions } from "../../src/engine/options";
import type { CalculatedResult, IsoDate, Plan } from "../../src/engine/types";
import { arbPlan, arbPlanWith, type GeneratedPlan } from "./support/arbitraries";

// A run takes well under a second, and the harm case comes up in only a few plans in a hundred, so the property runs
// on more plans than the usual 200.
const NUM_RUNS = 500;

// More than one partner, so lanes exist, and enough builds that builds are often Short.
const arbMultiPartnerPlan = arbPlanWith({ minPartners: 2, minBuilds: 3, maxBuilds: 8 });

/** What happened to each (Short build, other partner) pair. */
interface Cases {
  offered: number;
  droppedForHarm: number;
  droppedForStock: number;
  droppedNoHelp: number;
  noLane: number;
}

function noCases(): Cases {
  return { offered: 0, droppedForHarm: 0, droppedForStock: 0, droppedNoHelp: 0, noLane: 0 };
}

interface Generator {
  readonly name: string;
  readonly arb: fc.Arbitrary<GeneratedPlan>;
  /** True when every case must occur in a run. */
  readonly expectEveryCase: boolean;
}

const GENERATORS: readonly Generator[] = [
  { name: "default plans", arb: arbPlan, expectEveryCase: false },
  { name: "plans with at least 2 partners", arb: arbMultiPartnerPlan, expectEveryCase: true },
];

// ---------------------------------------------------------------------------------------------------------------
// Helpers worked out from the plan
// ---------------------------------------------------------------------------------------------------------------

// The shortfall of a part for a build at its partner, on promised dates.
function shortfallOf(plan: Plan, asOf: IsoDate, partnerId: string, partId: string, buildId: string): number {
  const claims = claimOrder(plan, partnerId, partId);
  const index = claims.findIndex((c) => c.buildId === buildId);
  expect(index, `${buildId} has a claim on ${partId} at ${partnerId}`).toBeGreaterThanOrEqual(0);
  const through = claims.slice(0, index + 1).reduce((sum, c) => sum + c.required, 0);

  const asOfDay = toDay(asOf);
  const needDay = toDay(claims[index].needDate);
  let supplied = 0;
  for (const row of plan.stock) {
    if (row.partnerId === partnerId && row.partId === partId && row.onHand > 0 && asOfDay <= needDay) {
      supplied += row.onHand;
    }
  }
  for (const lot of plan.lots) {
    if (lot.partnerId !== partnerId || lot.partId !== partId) continue;
    if (lot.status !== "open" || lot.qtyOpen <= 0) continue;
    if (Math.max(asOfDay, toDay(lot.date)) <= needDay) supplied += lot.qtyOpen;
  }
  return through - supplied;
}

// The days of the fastest lane from one partner to another, or null when there is none.
function laneDays(plan: Plan, from: string, to: string): number | null {
  let days: number | null = null;
  for (const lane of plan.lanes) {
    if (lane.from === from && lane.to === to && (days === null || lane.days < days)) days = lane.days;
  }
  return days;
}

// The partner's stock on hand of a part: the first stock row, the one applyOption ships from. None when there is no
// row.
function onHandOf(plan: Plan, partnerId: string, partId: string): number {
  return plan.stock.find((s) => s.partnerId === partnerId && s.partId === partId)?.onHand ?? 0;
}

// The builds at a partner whose earliest start is later after the change, in either view. Losing a date to no supply
// counts as later.
function startsLater(plan: Plan, before: CalculatedResult, after: CalculatedResult, partnerId: string): string[] {
  const later: string[] = [];
  for (const build of plan.builds) {
    if (build.partnerId !== partnerId) continue;
    for (const view of VIEWS) {
      const was = before.builds[build.id].views[view].earliestStart;
      const now = after.builds[build.id].views[view].earliestStart;
      if (was !== null && (now === null || toDay(now) > toDay(was))) {
        later.push(`${build.id} (${view})`);
      }
    }
  }
  return later;
}

// True when going from `before` to `after` promised days late is lower: fewer days, or a date where there was no
// supply.
function lowers(before: number | null, after: number | null): boolean {
  if (after === null) return false;
  return before === null || after < before;
}

// ---------------------------------------------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------------------------------------------

function checkTransfers({ plan, asOf }: GeneratedPlan, cases: Cases): void {
  const current = calculate(plan, asOf);

  for (const build of plan.builds) {
    const x = current.builds[build.id];
    if (x.status !== "Short") continue;
    const s = build.partnerId;
    const p = x.views.promised.gatingPart;
    const where = `${build.id} short on ${p} at ${s}`;

    // A Short build's gating part is covered after its need date or not at all, so it is always short of some.
    const q = shortfallOf(plan, asOf, s, p, build.id);
    expect(q, `the shortfall for ${where}`).toBeGreaterThan(0);

    const result = fixOptions(plan, asOf, build.id);
    const transfers = result.options.filter((o) => o.type === "transfer");
    const ids = transfers.map((o) => o.id);
    expect(new Set(ids).size, `transfer ids for ${where} are unique`).toBe(ids.length);

    // Every transfer offered follows the rules.
    for (const option of transfers) {
      const action = option.action;
      expect(action.type, option.id).toBe("transfer");
      if (action.type !== "transfer") continue;
      const from = action.fromPartnerId;
      const days = laneDays(plan, from, s);

      expect(option, option.id).toMatchObject({ buildId: build.id, partId: p, partnerId: s, shipment: true });
      expect(option.id).toBe(`transfer:${from}>${s}:${p}:${q}`);
      expect(action.partId, `${option.id} ships the gating part`).toBe(p);
      expect(action.toPartnerId, `${option.id} ships to the build's partner`).toBe(s);
      expect(action.qty, `${option.id} ships the shortfall`).toBe(q);
      expect(from, `${option.id} comes from another partner`).not.toBe(s);
      expect(plan.partners.some((t) => t.id === from), `${from} is in the plan`).toBe(true);
      expect(days, `${option.id} has a lane from ${from} to ${s}`).not.toBeNull();
      expect(onHandOf(plan, from, p), `${from} has the shortfall on hand`).toBeGreaterThanOrEqual(q);
      if (days !== null) expect(action.arrivalDate, `${option.id} arrival`).toBe(addDays(asOf, days));

      const after = calculate(applyOption(plan, action), asOf);
      expect(startsLater(plan, current, after, from), `builds at ${from} that ${option.id} delays`).toEqual([]);
      const beforeLate = x.views.promised.daysLate;
      const afterLate = after.builds[build.id].views.promised.daysLate;
      expect(lowers(beforeLate, afterLate), `${option.id} takes ${build.id} from ${beforeLate} to ${afterLate}`).toBe(
        true,
      );
    }

    // The converse: a transfer is offered from every other partner that can ship one, and from no other.
    for (const partner of plan.partners) {
      const t = partner.id;
      if (t === s) continue;
      const offered = transfers.filter((o) => o.action.type === "transfer" && o.action.fromPartnerId === t);
      const days = laneDays(plan, t, s);
      if (days === null) {
        cases.noLane += 1;
        expect(offered, `${t} has no lane to ${s}, for ${where}`).toEqual([]);
        continue;
      }
      if (onHandOf(plan, t, p) < q) {
        cases.droppedForStock += 1;
        expect(offered, `${t} has fewer than ${q} ${p} on hand, for ${where}`).toEqual([]);
        continue;
      }

      const action: OptionAction = {
        type: "transfer",
        partId: p,
        fromPartnerId: t,
        toPartnerId: s,
        qty: q,
        arrivalDate: addDays(asOf, days),
      };
      const after = calculate(applyOption(plan, action), asOf);
      const delayed = startsLater(plan, current, after, t);
      if (delayed.length > 0) {
        cases.droppedForHarm += 1;
        expect(offered, `shipping from ${t} delays ${delayed.join(", ")}, for ${where}`).toEqual([]);
        continue;
      }
      if (!lowers(x.views.promised.daysLate, after.builds[build.id].views.promised.daysLate)) {
        cases.droppedNoHelp += 1;
        expect(offered, `shipping from ${t} doesn't help, for ${where}`).toEqual([]);
        continue;
      }
      cases.offered += 1;
      expect(offered.map((o) => o.action), `a transfer from ${t} is offered, for ${where}`).toEqual([action]);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The property
// ---------------------------------------------------------------------------------------------------------------

describe("Property 20: Transfers ship the shortfall and harm nobody at the sender", () => {
  describe.each(GENERATORS)("on $name", ({ arb, expectEveryCase }) => {
    it("offers a transfer from exactly the partners that can ship the shortfall without harm, and it helps", () => {
      const cases = noCases();
      fc.assert(
        fc.property(arb, (generated) => checkTransfers(generated, cases)),
        { numRuns: NUM_RUNS },
      );
      if (expectEveryCase) {
        expect(cases.offered, "transfers offered").toBeGreaterThan(0);
        expect(cases.droppedForHarm, "transfers dropped for harm at the sender").toBeGreaterThan(0);
        expect(cases.droppedForStock, "transfers dropped for stock").toBeGreaterThan(0);
        expect(cases.droppedNoHelp, "transfers dropped because they would not help").toBeGreaterThan(0);
        expect(cases.noLane, "partners with no lane").toBeGreaterThan(0);
      }
    });
  });
});
