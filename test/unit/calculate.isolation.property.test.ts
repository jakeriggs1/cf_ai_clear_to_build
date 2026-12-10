// Feature: clear-to-build, Property 4: Partners are isolated
//
// Validates: Requirements 3.6
//
// For any plan with at least two partners, one to four changes at a single partner P (to its stock, its lots or its
// first-in-line decisions) leave the result of every build at every other partner unchanged: the status and both
// views, down to each part's covered date, covering source and past-due lots.
//
// The changes are aimed where a leak would show. Half pick a part that builds at the other partners need, and the
// rest pick a part that P's own builds need or any part. Receipts are never changed, because a supplier's record is
// shared by every partner and rightly moves likely dates everywhere.
//
// A second check keeps the property from passing for nothing: across the runs, the changes must change some result
// at P, and there must be builds at the other partners to compare.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { calculate } from "../../src/engine/calculate";
import { isIsoDate, toDay, toIso } from "../../src/engine/dates";
import type { BuildResult, CalculatedResult, FirstInLine, IsoDate, Lot, Plan, Stock } from "../../src/engine/types";
import { arbPlanWith, type GeneratedPlan } from "./support/arbitraries";

const NUM_RUNS = 300;

// ---------------------------------------------------------------------------------------------------------------
// The changes at one partner, drawn as small numbers and indices and resolved against the plan when applied
// ---------------------------------------------------------------------------------------------------------------

// Where a change finds its part: a part that builds at the other partners need, a part that P's own builds need, or
// any part of the plan. An empty pool falls back to any part.
type PartPool = "others" | "own" | "any";

interface RawPart {
  pool: PartPool;
  i: number;
}

type RawChange =
  // Set P's on-hand of a part, adding a stock row when P has none for it.
  | { kind: "stock"; part: RawPart; onHand: number }
  // Add a lot at P with a new id.
  | {
      kind: "addLot";
      lotKind: "supplier" | "transfer";
      part: RawPart;
      qty: number;
      offset: number;
      slip: number;
      closed: boolean;
    }
  // Change the quantity, date or status of one of P's lots, or remove it. `lot` indexes P's lots at that moment.
  | { kind: "lotQty"; lot: number; qty: number }
  | { kind: "lotDate"; lot: number; offset: number }
  | { kind: "lotStatus"; lot: number }
  | { kind: "removeLot"; lot: number }
  // Give a build at P a first-in-line rank for a part on its BOM, replacing any rank it has for that part.
  | { kind: "firstInLine"; build: number; line: number; rank: number };

interface Scenario extends GeneratedPlan {
  // Index of the changed partner, taken modulo the partner count.
  partner: number;
  changes: RawChange[];
}

const index = fc.nat({ max: 99 });

const arbPart: fc.Arbitrary<RawPart> = fc.record({
  pool: fc.oneof(
    { weight: 3, arbitrary: fc.constant<PartPool>("others") },
    { weight: 2, arbitrary: fc.constant<PartPool>("own") },
    { weight: 1, arbitrary: fc.constant<PartPool>("any") },
  ),
  i: index,
});

// Lot dates from 30 days before the as-of date (past due when open) to 120 days after it.
const arbOffset = fc.integer({ min: -30, max: 120 });
const arbQty = fc.integer({ min: 1, max: 80 });

const arbChange: fc.Arbitrary<RawChange> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("stock" as const),
      part: arbPart,
      onHand: fc.integer({ min: 0, max: 80 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("addLot" as const),
      lotKind: fc.constantFrom("supplier" as const, "transfer" as const),
      part: arbPart,
      qty: arbQty,
      offset: arbOffset,
      slip: fc.integer({ min: 0, max: 15 }),
      closed: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("lotQty" as const), lot: index, qty: arbQty }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("lotDate" as const), lot: index, offset: arbOffset }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("lotStatus" as const), lot: index }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("removeLot" as const), lot: index }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("firstInLine" as const),
      build: index,
      line: index,
      rank: fc.integer({ min: 1, max: 3 }),
    }),
  },
);

const arbScenario: fc.Arbitrary<Scenario> = fc
  .record({
    generated: arbPlanWith({ minPartners: 2 }),
    partner: index,
    changes: fc.array(arbChange, { minLength: 1, maxLength: 4 }),
  })
  .map(({ generated, partner, changes }) => ({ ...generated, partner, changes }));

// ---------------------------------------------------------------------------------------------------------------
// Applying the changes
// ---------------------------------------------------------------------------------------------------------------

// The part ids each pool holds for partner P, in id order.
function partPools(plan: Plan, partnerId: string): Record<PartPool, string[]> {
  const boms = new Map(plan.rackTypes.map((r) => [r.id, r.bom]));
  const own = new Set<string>();
  const others = new Set<string>();
  for (const build of plan.builds) {
    if (build.racks <= 0) continue;
    for (const line of boms.get(build.rackTypeId) ?? []) {
      (build.partnerId === partnerId ? own : others).add(line.partId);
    }
  }
  return { own: [...own].sort(), others: [...others].sort(), any: plan.parts.map((p) => p.id) };
}

// A copy of the plan with the changes applied at partner P, in order. A change that finds nothing to work on (no lot
// at P, no build at P) is skipped. Rows of the other partners and the receipts are copied as they are.
function applyAtPartner(plan: Plan, asOf: IsoDate, partnerId: string, changes: readonly RawChange[]): Plan {
  const asOfDay = toDay(asOf);
  const day = (offset: number): IsoDate => toIso(asOfDay + offset);
  const pools = partPools(plan, partnerId);
  const partOf = (p: RawPart): string => {
    const pool = pools[p.pool].length > 0 ? pools[p.pool] : pools.any;
    return pool[p.i % pool.length];
  };
  const supplierOf = new Map(plan.parts.map((p) => [p.id, p.supplierId]));
  const boms = new Map(plan.rackTypes.map((r) => [r.id, r.bom]));
  const buildsAtP = plan.builds.filter((b) => b.partnerId === partnerId);

  let stock: Stock[] = plan.stock.map((s) => ({ ...s }));
  let lots: Lot[] = plan.lots.map((l) => ({ ...l }));
  let firstInLine: FirstInLine[] = plan.firstInLine.map((f) => ({ ...f }));

  // New lot ids that no generated lot uses ("PO-4401" up and "TR-1" up), checked against every id in use.
  let nextNumber = 9001;
  const newId = (prefix: "PO" | "TR"): string => {
    let id = `${prefix}-${nextNumber}`;
    while (lots.some((l) => l.id === id || l.po === id)) id = `${prefix}-${++nextNumber}`;
    nextNumber += 1;
    return id;
  };
  // The position in `lots` of one of P's lots, or null when P has none.
  const lotAtP = (i: number): number | null => {
    const positions = lots.flatMap((l, k) => (l.partnerId === partnerId ? [k] : []));
    return positions.length === 0 ? null : positions[i % positions.length];
  };
  const replaceLot = (k: number, lot: Lot): void => {
    lots = lots.map((l, j) => (j === k ? lot : l));
  };

  for (const change of changes) {
    switch (change.kind) {
      case "stock": {
        const partId = partOf(change.part);
        const row: Stock = { partnerId, partId, onHand: change.onHand };
        const has = stock.some((s) => s.partnerId === partnerId && s.partId === partId);
        stock = has
          ? stock.map((s) => (s.partnerId === partnerId && s.partId === partId ? row : s))
          : [...stock, row];
        break;
      }
      case "addLot": {
        const partId = partOf(change.part);
        const date = day(change.offset);
        const status = change.closed ? "closed" : "open";
        if (change.lotKind === "transfer") {
          const id = newId("TR");
          lots = [
            ...lots,
            {
              id,
              po: id,
              kind: "transfer",
              supplierId: null,
              partId,
              partnerId,
              qtyOpen: change.qty,
              date,
              firstPromised: date,
              status,
            },
          ];
        } else {
          const id = newId("PO");
          const supplierId = supplierOf.get(partId) ?? plan.suppliers[0].id;
          lots = [
            ...lots,
            {
              id,
              po: id,
              kind: "supplier",
              supplierId,
              partId,
              partnerId,
              qtyOpen: change.qty,
              date,
              firstPromised: day(change.offset - change.slip),
              status,
            },
          ];
        }
        break;
      }
      case "lotQty": {
        const k = lotAtP(change.lot);
        if (k !== null) replaceLot(k, { ...lots[k], qtyOpen: change.qty });
        break;
      }
      case "lotDate": {
        const k = lotAtP(change.lot);
        if (k === null) break;
        const date = day(change.offset);
        const lot = lots[k];
        // A transfer lot's first promised date is its date. A supplier lot keeps its first promised date.
        replaceLot(k, lot.kind === "transfer" ? { ...lot, date, firstPromised: date } : { ...lot, date });
        break;
      }
      case "lotStatus": {
        const k = lotAtP(change.lot);
        if (k !== null) replaceLot(k, { ...lots[k], status: lots[k].status === "open" ? "closed" : "open" });
        break;
      }
      case "removeLot": {
        const k = lotAtP(change.lot);
        if (k !== null) lots = lots.filter((_, j) => j !== k);
        break;
      }
      case "firstInLine": {
        if (buildsAtP.length === 0) break;
        const build = buildsAtP[change.build % buildsAtP.length];
        const bom = boms.get(build.rackTypeId) ?? [];
        if (bom.length === 0) break;
        const partId = bom[change.line % bom.length].partId;
        const same = (f: FirstInLine): boolean =>
          f.partnerId === partnerId && f.partId === partId && f.buildId === build.id;
        const entry: FirstInLine = { partnerId, partId, buildId: build.id, rank: change.rank };
        firstInLine = [...firstInLine.filter((f) => !same(f)), entry];
        break;
      }
    }
  }

  return { ...structuredClone(plan), stock, lots, firstInLine };
}

// ---------------------------------------------------------------------------------------------------------------
// Checks on the changed plan, so a failure points at the engine and not at the test
// ---------------------------------------------------------------------------------------------------------------

// The rows that belong to partners other than P, and the receipts. The changes must leave all of them alone.
function rowsOutside(plan: Plan, partnerId: string) {
  return {
    stock: plan.stock.filter((s) => s.partnerId !== partnerId),
    lots: plan.lots.filter((l) => l.partnerId !== partnerId),
    firstInLine: plan.firstInLine.filter((f) => f.partnerId !== partnerId),
    receipts: plan.receipts,
    partners: plan.partners,
    builds: plan.builds,
    rackTypes: plan.rackTypes,
    parts: plan.parts,
  };
}

// Lots stay valid: unique ids, positive whole quantities and real dates.
function lotProblems(plan: Plan): string[] {
  const out: string[] = [];
  const ids = plan.lots.map((l) => l.id);
  if (new Set(ids).size !== ids.length) out.push(`lot ids are not unique: ${ids.join(", ")}`);
  for (const lot of plan.lots) {
    if (!Number.isInteger(lot.qtyOpen) || lot.qtyOpen <= 0) out.push(`lot ${lot.id} quantity ${lot.qtyOpen}`);
    if (!isIsoDate(lot.date) || !isIsoDate(lot.firstPromised)) out.push(`lot ${lot.id} has a bad date`);
  }
  return out;
}

// The results of the builds whose ids are listed.
function resultsOf(result: CalculatedResult, ids: readonly string[]): Record<string, BuildResult> {
  return Object.fromEntries(ids.map((id) => [id, result.builds[id]]));
}

// ---------------------------------------------------------------------------------------------------------------
// The property
// ---------------------------------------------------------------------------------------------------------------

describe("Property 4: Partners are isolated", () => {
  it("changes to one partner's stock, lots and first-in-line ranks leave every other partner's builds unchanged", () => {
    // Runs with at least one build at another partner, and runs where the changes moved some result at P.
    let compared = 0;
    let changedAtP = 0;

    fc.assert(
      fc.property(arbScenario, ({ plan, asOf, partner, changes }) => {
        const partnerId = plan.partners[partner % plan.partners.length].id;
        const changed = applyAtPartner(plan, asOf, partnerId, changes);

        // The test's own changes are valid and touched only P.
        expect(lotProblems(changed)).toEqual([]);
        expect(rowsOutside(changed, partnerId)).toEqual(rowsOutside(plan, partnerId));

        const before = calculate(plan, asOf);
        const after = calculate(changed, asOf);
        expect(Object.keys(after.builds).sort()).toEqual(Object.keys(before.builds).sort());

        const otherIds = plan.builds.filter((b) => b.partnerId !== partnerId).map((b) => b.id);
        const ownIds = plan.builds.filter((b) => b.partnerId === partnerId).map((b) => b.id);
        expect(resultsOf(after, otherIds)).toEqual(resultsOf(before, otherIds));

        if (otherIds.length > 0) compared += 1;
        if (JSON.stringify(resultsOf(after, ownIds)) !== JSON.stringify(resultsOf(before, ownIds))) changedAtP += 1;
      }),
      { numRuns: NUM_RUNS },
    );

    // Not a rule for every run: across the runs, there were other builds to compare, and the changes did move
    // results at P, so the equality above was tested against changes that matter. Measured over 300 runs: about 260
    // runs had builds at another partner and about 110 changed a result at P. The floors sit far below both.
    expect(compared).toBeGreaterThan(NUM_RUNS / 2);
    expect(changedAtP).toBeGreaterThan(NUM_RUNS / 10);
  });
});
