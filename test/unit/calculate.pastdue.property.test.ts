// Feature: clear-to-build, Property 5: Past-due lots arrive on the as-of date
//
// Validates: Requirements 3.12
//
// For any plan, moving every open lot whose promised date is before the as-of date to exactly the as-of date leaves
// every build's promised view unchanged, except that the moved lots are no longer flagged past due. Transfer lots keep
// their own date in both views, so for them the same holds in the likely view as well.
//
// The likely view is left out for supplier lots. A supplier lot's likely date is its promised date plus its
// supplier's likely delay, so moving the promised date moves the likely date too. Example (d) shows a case.
//
// The engine flags past-due lots in each view by that view's date for the lot. In the likely view, a supplier lot is
// flagged only when its likely date is before the as-of date.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { calculate, VIEWS } from "../../src/engine/calculate";
import { addDays, toDay } from "../../src/engine/dates";
import { likelyDate, likelyDelay } from "../../src/engine/likely";
import type {
  Build,
  BuildView,
  CalculatedResult,
  IsoDate,
  Lot,
  Plan,
  Receipt,
  SupplierLot,
  View,
} from "../../src/engine/types";
import { arbPlan, arbPlanWith } from "./support/arbitraries";

const NUM_RUNS = 300;

// A lot that counts as supply: open, with something left to deliver. The engine ignores every other lot.
function isOpen(lot: Lot): boolean {
  return lot.status === "open" && lot.qtyOpen > 0;
}

function isPastDue(lot: Lot, asOf: IsoDate): boolean {
  return isOpen(lot) && toDay(lot.date) < toDay(asOf);
}

// A copy of the plan in which every past-due lot that `pick` accepts is dated on the as-of date, with the ids of the
// lots that moved. A transfer lot's first promised date always equals its date, so it moves with it. The input plan is
// not changed.
function movePastDue(
  plan: Plan,
  asOf: IsoDate,
  pick: (lot: Lot) => boolean = () => true,
): { moved: Plan; ids: string[] } {
  const ids: string[] = [];
  const lots = plan.lots.map((lot): Lot => {
    if (!isPastDue(lot, asOf) || !pick(lot)) return lot;
    ids.push(lot.id);
    return lot.kind === "transfer" ? { ...lot, date: asOf, firstPromised: asOf } : { ...lot, date: asOf };
  });
  return { moved: { ...plan, lots }, ids };
}

// Every build's result in one view with every past-due list emptied, so two results can be compared on everything
// else.
function stripped(result: CalculatedResult, view: View): Record<string, BuildView> {
  const out: Record<string, BuildView> = {};
  for (const [buildId, b] of Object.entries(result.builds)) {
    const v = b.views[view];
    const parts: BuildView["parts"] = {};
    for (const [partId, coverage] of Object.entries(v.parts)) parts[partId] = { ...coverage, pastDueLots: [] };
    out[buildId] = { ...v, parts };
  }
  return out;
}

// Every past-due list in one view, by build id and part id, leaving out the ids in `drop`.
function flagLists(
  result: CalculatedResult,
  view: View,
  drop: ReadonlySet<string> = new Set(),
): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  for (const [buildId, b] of Object.entries(result.builds)) {
    out[buildId] = {};
    for (const [partId, coverage] of Object.entries(b.views[view].parts)) {
      out[buildId][partId] = coverage.pastDueLots.filter((id) => !drop.has(id));
    }
  }
  return out;
}

// Every lot id flagged past due anywhere in one view.
function flagsIn(result: CalculatedResult, view: View): string[] {
  return Object.values(result.builds).flatMap((b) => Object.values(b.views[view].parts).flatMap((p) => p.pastDueLots));
}

// The parts a build needs, worked out from the plan: racks times quantity per rack above zero, with a part listed on
// more than one BOM line added up. In id order.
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

describe("Property 5: Past-due lots arrive on the as-of date", () => {
  it("(a) moving past-due lots to the as-of date leaves the promised view unchanged apart from their flags", () => {
    let checked = 0;
    // Runs where a build listed a moved lot before the move, so the move touched a result.
    let flagged = 0;
    // Runs where a moved lot was the lot that covered a build's part.
    let covering = 0;
    fc.assert(
      fc.property(arbPlan, ({ plan, asOf }) => {
        fc.pre(plan.lots.some((lot) => isPastDue(lot, asOf)));
        const { moved, ids } = movePastDue(plan, asOf);
        const before = calculate(plan, asOf);
        const after = calculate(moved, asOf);

        expect(stripped(after, "promised")).toEqual(stripped(before, "promised"));
        // The moved copy flags none of the moved lots. Every past-due lot moved, so it flags nothing at all.
        expect(flagsIn(after, "promised")).toEqual([]);

        checked += 1;
        const movedIds = new Set(ids);
        if (flagsIn(before, "promised").some((id) => movedIds.has(id))) flagged += 1;
        const covers = Object.values(before.builds).some((b) =>
          Object.values(b.views.promised.parts).some(
            (p) => p.coveringSource?.kind === "lot" && movedIds.has(p.coveringSource.lotId),
          ),
        );
        if (covers) covering += 1;
      }),
      { numRuns: NUM_RUNS },
    );
    // fast-check doesn't count the runs that fc.pre skips, so every counted run had a past-due lot. In one measured
    // run, 500 plans were skipped to get 300 with one, 268 of the 300 flagged a moved lot and 169 had a moved lot
    // covering a part.
    expect(checked).toBe(NUM_RUNS);
    expect(flagged).toBeGreaterThan(NUM_RUNS / 2);
    expect(covering).toBeGreaterThan(NUM_RUNS / 10);
  });

  it("(b) each promised past-due list holds exactly the open lots of that part at that partner dated before the as-of date", () => {
    let withFlags = 0;
    fc.assert(
      fc.property(arbPlan, ({ plan, asOf }) => {
        const result = calculate(plan, asOf);
        let any = false;
        for (const build of plan.builds) {
          const parts = result.builds[build.id].views.promised.parts;
          const needed = neededParts(plan, build);
          // Every part the build needs has a list, so every build that needs a part is checked below.
          expect(Object.keys(parts).sort()).toEqual(needed);
          for (const partId of needed) {
            const expected = plan.lots
              .filter((lot) => lot.partnerId === build.partnerId && lot.partId === partId && isPastDue(lot, asOf))
              .map((lot) => lot.id)
              .sort();
            // Sorted copies: the same ids, each once.
            expect([...parts[partId].pastDueLots].sort()).toEqual(expected);
            if (expected.length > 0) any = true;
          }
        }
        if (any) withFlags += 1;
      }),
      { numRuns: NUM_RUNS },
    );
    // In one measured run, 111 of the 300 plans had a non-empty list.
    expect(withFlags).toBeGreaterThan(NUM_RUNS / 10);
  });

  it("(c) moving past-due transfer lots to the as-of date leaves both views unchanged apart from their flags", () => {
    let checked = 0;
    // Plans with at least 4 lot rows, so a past-due transfer lot comes up more often.
    fc.assert(
      fc.property(arbPlanWith({ minLots: 4 }), ({ plan, asOf }) => {
        fc.pre(plan.lots.some((lot) => lot.kind === "transfer" && isPastDue(lot, asOf)));
        const { moved, ids } = movePastDue(plan, asOf, (lot) => lot.kind === "transfer");
        const before = calculate(plan, asOf);
        const after = calculate(moved, asOf);
        const movedIds = new Set(ids);

        for (const view of VIEWS) {
          expect(stripped(after, view)).toEqual(stripped(before, view));
          // The moved transfer lots are no longer flagged. Past-due supplier lots didn't move and keep their flags.
          expect(flagLists(after, view)).toEqual(flagLists(before, view, movedIds));
        }
        checked += 1;
      }),
      { numRuns: NUM_RUNS },
    );
    // In one measured run, 3,199 plans were skipped to get 300 with a past-due transfer lot, about 11 skips per run,
    // well under fast-check's limit of 100.
    expect(checked).toBe(NUM_RUNS);
  });
});

describe("Property 5: why the likely view is left out for supplier lots", () => {
  it("(d) a supplier lot promised before the as-of date, from a supplier 9 days late, is still likely after it", () => {
    const asOf: IsoDate = "2026-12-09";
    const d = (n: number): IsoDate => addDays(asOf, n);
    // Supplier S1's last 4 receipts were each 9 days late, so its likely delay is 9 days.
    const receipts: Receipt[] = [1, 2, 3, 4].map((k) => ({
      supplierId: "S1",
      lotRef: `S1-H${k}`,
      firstPromised: d(-10 * k - 9),
      receivedDate: d(-10 * k),
      daysLate: 9,
    }));
    const lot: SupplierLot = {
      id: "PO-4401",
      po: "PO-4401",
      kind: "supplier",
      supplierId: "S1",
      partId: "A",
      partnerId: "P1",
      qtyOpen: 8,
      date: d(-3),
      firstPromised: d(-3),
      status: "open",
    };
    // One rack needing 8 of part A, starting D+20 at a partner with 2 kit days. The lot is its only supply.
    const plan: Plan = {
      partners: [{ id: "P1", name: "Partner 1", city: "Reno", kitDays: 2 }],
      lanes: [],
      suppliers: [{ id: "S1", name: "Supplier 1" }],
      parts: [{ id: "A", description: "Part A", supplierId: "S1" }],
      rackTypes: [{ id: "R1", name: "Rack type 1", bom: [{ partId: "A", qtyPerRack: 8 }] }],
      builds: [
        {
          id: "B01",
          partnerId: "P1",
          rackTypeId: "R1",
          racks: 1,
          plannedStart: d(20),
          destSite: "SITE-1",
          siteDate: d(30),
          priority: 1,
          label: "Growth",
        },
      ],
      stock: [],
      lots: [lot],
      receipts,
      firstInLine: [],
    };

    expect(likelyDelay(receipts, "S1")).toBe(9);
    // Promised D-3, so likely D-3 + 9 = D+6, which is after the as-of date: the lot is still late in the likely view.
    expect(likelyDate(lot, receipts)).toBe(d(6));

    const before = calculate(plan, asOf).builds.B01.views;
    expect(before.promised.parts.A).toMatchObject({ coveredDate: asOf, pastDueLots: ["PO-4401"] });
    // The likely view uses the likely date, D+6, which is not before the as-of date, so it doesn't flag the lot.
    expect(before.likely.parts.A).toMatchObject({ coveredDate: d(6), pastDueLots: [] });

    // Moving the promised date to the as-of date moves the likely date to D+9. The promised view keeps its covered
    // date and loses only the flag, but the likely view's covered date moves from D+6 to D+9.
    const { moved, ids } = movePastDue(plan, asOf);
    expect(ids).toEqual(["PO-4401"]);
    expect(likelyDate(moved.lots[0], receipts)).toBe(d(9));
    const after = calculate(moved, asOf).builds.B01.views;
    expect(after.promised.parts.A).toMatchObject({ coveredDate: asOf, pastDueLots: [] });
    expect(after.likely.parts.A.coveredDate).toBe(d(9));
    expect(after.likely).not.toEqual(before.likely);
  });
});
