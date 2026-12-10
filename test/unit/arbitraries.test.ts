// Checks the shared plan generator in ./support/arbitraries: every plan it makes is valid, its options are kept, and
// each case the engine properties need comes up in a fair share of plans.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { calculate } from "../../src/engine/calculate";
import { isIsoDate, toDay } from "../../src/engine/dates";
import type { IsoDate, Plan } from "../../src/engine/types";
import {
  arbIsoDate,
  arbPlan,
  arbPlanWith,
  FIRST_AS_OF,
  LAST_AS_OF,
  LOT_DATE_DAYS,
  PLANNED_START_DAYS,
  planFeatures,
  type PlanFeatures,
} from "./support/arbitraries";

const SAMPLE_SIZE = 200;

// ---------------------------------------------------------------------------------------------------------------
// What every generated plan must satisfy
// ---------------------------------------------------------------------------------------------------------------

// Every rule that holds for any plan the generator makes, whatever the options. Returns one line per broken rule.
function problems(plan: Plan, asOf: IsoDate): string[] {
  const out: string[] = [];
  const check = (ok: boolean, message: string): void => {
    if (!ok) out.push(message);
  };
  const whole = (n: number, min: number, max: number): boolean => Number.isInteger(n) && n >= min && n <= max;
  const unique = (what: string, keys: readonly string[]): void =>
    check(new Set(keys).size === keys.length, `${what} are not unique: ${keys.join(", ")}`);

  if (!isIsoDate(asOf)) return [`as-of ${asOf} is not a date`];
  const asOfDay = toDay(asOf);
  // Days from the as-of date, or NaN for an invalid date, which fails every range check.
  const offset = (d: IsoDate): number => (isIsoDate(d) ? toDay(d) - asOfDay : Number.NaN);
  const dateIn = (what: string, d: IsoDate, min: number, max: number): void =>
    check(offset(d) >= min && offset(d) <= max, `${what} ${d} is not a date ${min} to ${max} days from ${asOf}`);

  const partnerIds = new Set(plan.partners.map((p) => p.id));
  const supplierIds = new Set(plan.suppliers.map((s) => s.id));
  const partSupplier = new Map(plan.parts.map((p) => [p.id, p.supplierId]));
  const boms = new Map(plan.rackTypes.map((r) => [r.id, r.bom]));
  const builds = new Map(plan.builds.map((b) => [b.id, b]));

  unique("partner ids", plan.partners.map((p) => p.id));
  for (const p of plan.partners) {
    check(/^P\d$/.test(p.id), `partner id ${p.id}`);
    check(whole(p.kitDays, 0, 4), `partner ${p.id} kit days ${p.kitDays}`);
  }

  unique("lanes", plan.lanes.map((l) => `${l.from}>${l.to}`));
  for (const l of plan.lanes) {
    check(partnerIds.has(l.from) && partnerIds.has(l.to), `lane ${l.from} to ${l.to} names a missing partner`);
    check(l.from !== l.to, `lane from ${l.from} to itself`);
    check(whole(l.days, 1, 10), `lane ${l.from} to ${l.to} days ${l.days}`);
  }

  unique("supplier ids", plan.suppliers.map((s) => s.id));

  unique("part ids", plan.parts.map((p) => p.id));
  for (const p of plan.parts) {
    check(/^[A-Z]$/.test(p.id), `part id ${p.id}`);
    check(supplierIds.has(p.supplierId), `part ${p.id} has missing supplier ${p.supplierId}`);
  }

  unique("rack type ids", plan.rackTypes.map((r) => r.id));
  for (const r of plan.rackTypes) {
    check(r.bom.length >= 1 && r.bom.length <= 4, `rack type ${r.id} has ${r.bom.length} BOM lines`);
    unique(`BOM parts of ${r.id}`, r.bom.map((line) => line.partId));
    for (const line of r.bom) {
      check(partSupplier.has(line.partId), `rack type ${r.id} has missing part ${line.partId}`);
      check(whole(line.qtyPerRack, 1, 8), `rack type ${r.id} part ${line.partId} qty ${line.qtyPerRack}`);
    }
  }

  unique("build ids", plan.builds.map((b) => b.id));
  for (const b of plan.builds) {
    check(/^B\d\d$/.test(b.id), `build id ${b.id}`);
    check(partnerIds.has(b.partnerId), `build ${b.id} has missing partner ${b.partnerId}`);
    check(boms.has(b.rackTypeId), `build ${b.id} has missing rack type ${b.rackTypeId}`);
    check(whole(b.racks, 0, 4), `build ${b.id} racks ${b.racks}`);
    check(whole(b.priority, 1, 3), `build ${b.id} priority ${b.priority}`);
    dateIn(`build ${b.id} planned start`, b.plannedStart, PLANNED_START_DAYS.min, PLANNED_START_DAYS.max);
    const gap = offset(b.siteDate) - offset(b.plannedStart);
    check(whole(gap, 1, 30), `build ${b.id} site date ${b.siteDate} is not 1 to 30 days after ${b.plannedStart}`);
  }

  unique("stock pairs", plan.stock.map((s) => `${s.partnerId}/${s.partId}`));
  for (const s of plan.stock) {
    check(partnerIds.has(s.partnerId) && partSupplier.has(s.partId), `stock ${s.partnerId}/${s.partId} is missing`);
    check(whole(s.onHand, 0, 40), `stock ${s.partnerId}/${s.partId} on hand ${s.onHand}`);
  }

  unique("lot ids", plan.lots.map((l) => l.id));
  const rowsByPo = new Map<string, string[]>();
  for (const l of plan.lots) rowsByPo.set(l.po, [...(rowsByPo.get(l.po) ?? []), l.id]);
  for (const l of plan.lots) {
    check(partnerIds.has(l.partnerId), `lot ${l.id} has missing partner ${l.partnerId}`);
    check(partSupplier.has(l.partId), `lot ${l.id} has missing part ${l.partId}`);
    check(whole(l.qtyOpen, 1, 60), `lot ${l.id} quantity ${l.qtyOpen}`);
    check(l.status === "open" || l.status === "closed", `lot ${l.id} status ${l.status}`);
    dateIn(`lot ${l.id} date`, l.date, LOT_DATE_DAYS.min, LOT_DATE_DAYS.max);
    if (l.kind === "transfer") {
      check(l.supplierId === null, `transfer ${l.id} has a supplier`);
      check(/^TR-\d+$/.test(l.id) && l.po === l.id, `transfer id ${l.id} and po ${l.po}`);
      check(l.firstPromised === l.date, `transfer ${l.id} first promised ${l.firstPromised} is not its date`);
    } else {
      check(l.kind === "supplier", `lot ${l.id} kind ${String(l.kind)}`);
      check(l.supplierId === partSupplier.get(l.partId), `lot ${l.id} supplier ${l.supplierId} doesn't ship ${l.partId}`);
      check(/^PO-\d+$/.test(l.po), `lot ${l.id} po ${l.po}`);
      check(offset(l.firstPromised) <= offset(l.date), `lot ${l.id} first promised ${l.firstPromised} is after its date`);
      const rows = (rowsByPo.get(l.po) ?? []).slice().sort();
      const whole1 = rows.length === 1 && rows[0] === l.po;
      const split = rows.length === 2 && rows[0] === `${l.po}.1` && rows[1] === `${l.po}.2`;
      check(whole1 || split, `po ${l.po} has rows ${rows.join(", ")}`);
    }
  }

  unique("receipt lot references", plan.receipts.map((r) => r.lotRef));
  for (const r of plan.receipts) {
    check(supplierIds.has(r.supplierId), `receipt ${r.lotRef} has missing supplier ${r.supplierId}`);
    check(offset(r.receivedDate) < 0, `receipt ${r.lotRef} received ${r.receivedDate}, not before ${asOf}`);
    check(isIsoDate(r.firstPromised), `receipt ${r.lotRef} first promised ${r.firstPromised}`);
    const expected = Math.max(0, offset(r.receivedDate) - offset(r.firstPromised));
    check(r.daysLate === expected, `receipt ${r.lotRef} days late ${r.daysLate}, expected ${expected}`);
  }

  unique("first-in-line decisions", plan.firstInLine.map((f) => `${f.buildId}/${f.partId}`));
  for (const [i, f] of plan.firstInLine.entries()) {
    const build = builds.get(f.buildId);
    check(build !== undefined, `first in line names missing build ${f.buildId}`);
    check(build?.partnerId === f.partnerId, `first in line for ${f.buildId} is at ${f.partnerId}, not its partner`);
    const bom = build === undefined ? [] : (boms.get(build.rackTypeId) ?? []);
    check(bom.some((line) => line.partId === f.partId), `first in line for ${f.buildId} names ${f.partId}, not on its BOM`);
    check(f.rank === i + 1, `first in line ${i} has rank ${f.rank}`);
  }
  return out;
}

// The default counts, checked separately because arbPlanWith can change them.
function countProblems(plan: Plan): string[] {
  const out: string[] = [];
  const within = (what: string, n: number, min: number, max: number): void => {
    if (n < min || n > max) out.push(`${n} ${what}, expected ${min} to ${max}`);
  };
  within("partners", plan.partners.length, 1, 3);
  within("suppliers", plan.suppliers.length, 1, 3);
  within("parts", plan.parts.length, 1, 5);
  within("rack types", plan.rackTypes.length, 1, 3);
  within("builds", plan.builds.length, 1, 7);
  within("lot rows", plan.lots.length, 0, 8);
  within("first-in-line decisions", plan.firstInLine.length, 0, 2);
  for (const s of plan.suppliers) {
    within(`receipts of ${s.id}`, plan.receipts.filter((r) => r.supplierId === s.id).length, 0, 10);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// How often the interesting cases occur
// ---------------------------------------------------------------------------------------------------------------

// The plan's features, plus the statuses the engine gives its builds.
function planCases(plan: Plan, asOf: IsoDate): Record<Case, boolean> {
  const results = Object.values(calculate(plan, asOf).builds);
  return {
    ...planFeatures(plan, asOf),
    shortBuild: results.some((r) => r.status === "Short"),
    lateBuild: results.some((r) => (r.views.promised.daysLate ?? 0) > 0),
    noSupplyBuild: results.some((r) => r.views.promised.daysLate === null),
    atRiskBuild: results.some((r) => r.status === "AtRisk"),
    clearBuild: results.some((r) => r.status === "Clear"),
    pastDueFlag: results.some((r) => Object.values(r.views.promised.parts).some((p) => p.pastDueLots.length > 0)),
    twoPartners: plan.partners.length >= 2,
    lane: plan.lanes.length > 0,
  };
}

type Case =
  | keyof PlanFeatures
  | "shortBuild"
  | "lateBuild"
  | "noSupplyBuild"
  | "atRiskBuild"
  | "clearBuild"
  | "pastDueFlag"
  | "twoPartners"
  | "lane";

// The least share of plans each case must appear in. The comment on each line is the share measured over 3 runs of
// 200 plans. Each minimum is far enough below it that a random seed never makes the test fail, while a change to the
// generator that loses a case does.
const MINIMUM_SHARE: Record<Case, number> = {
  competingBuilds: 0.4, // 73%
  priorityTie: 0.3, // 55%
  needDateTie: 0.05, // 17%
  noSupplyPart: 0.1, // 26%
  demandOverStock: 0.4, // 78%
  pastDueLot: 0.15, // 38%
  lateSupplier: 0.35, // 69%
  lateSupplierLot: 0.2, // 47%
  splitLot: 0.2, // 44%
  transferLot: 0.15, // 32%
  closedLot: 0.2, // 42%
  firstInLine: 0.15, // 34%
  zeroRackBuild: 0.1, // 33%
  shortBuild: 0.3, // 62%
  lateBuild: 0.1, // 26%
  noSupplyBuild: 0.2, // 48%
  atRiskBuild: 0.01, // 8%
  clearBuild: 0.4, // 85%
  pastDueFlag: 0.15, // 35%
  twoPartners: 0.3, // 66%
  lane: 0.2, // 42%
};

// ---------------------------------------------------------------------------------------------------------------
// The tests
// ---------------------------------------------------------------------------------------------------------------

describe("the shared plan generator", () => {
  const sample = fc.sample(arbPlan, { numRuns: SAMPLE_SIZE });

  it("makes structurally valid plans", () => {
    expect(sample).toHaveLength(SAMPLE_SIZE);
    for (const { plan, asOf } of sample) {
      expect(asOf >= FIRST_AS_OF && asOf <= LAST_AS_OF, `as-of ${asOf}`).toBe(true);
      expect([...problems(plan, asOf), ...countProblems(plan)]).toEqual([]);
    }
  });

  it("makes plans the engine can calculate, and JSON keeps them whole", () => {
    for (const { plan, asOf } of sample) {
      expect(JSON.parse(JSON.stringify(plan))).toStrictEqual(plan);
      expect(Object.keys(calculate(plan, asOf).builds)).toHaveLength(plan.builds.length);
    }
  });

  it("makes each interesting case in a fair share of plans", () => {
    const counts = new Map<Case, number>();
    for (const { plan, asOf } of sample) {
      for (const [name, present] of Object.entries(planCases(plan, asOf)) as [Case, boolean][]) {
        counts.set(name, (counts.get(name) ?? 0) + (present ? 1 : 0));
      }
    }
    for (const name of Object.keys(MINIMUM_SHARE) as Case[]) {
      const n = counts.get(name) ?? 0;
      expect(n, `${name} occurred in ${n} of ${SAMPLE_SIZE} plans`).toBeGreaterThanOrEqual(
        Math.ceil(MINIMUM_SHARE[name] * SAMPLE_SIZE),
      );
    }
  });
});

describe("arbPlanWith", () => {
  it("keeps its options", () => {
    const arb = arbPlanWith({
      asOf: "2026-12-09",
      minPartners: 2,
      maxPartners: 2,
      minParts: 5,
      maxParts: 5,
      minBuilds: 4,
      maxBuilds: 7,
      minLots: 6,
      maxLots: 8,
      maxReceiptsPerSupplier: 3,
      firstInLine: false,
    });
    fc.assert(
      fc.property(arb, ({ plan, asOf }) => {
        expect(asOf).toBe("2026-12-09");
        expect(problems(plan, asOf)).toEqual([]);
        expect(plan.partners).toHaveLength(2);
        expect(plan.parts).toHaveLength(5);
        expect(plan.builds.length).toBeGreaterThanOrEqual(4);
        expect(plan.builds.length).toBeLessThanOrEqual(7);
        expect(plan.lots.length).toBeGreaterThanOrEqual(6);
        expect(plan.lots.length).toBeLessThanOrEqual(8);
        expect(plan.firstInLine).toEqual([]);
        for (const s of plan.suppliers) {
          expect(plan.receipts.filter((r) => r.supplierId === s.id).length).toBeLessThanOrEqual(3);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("makes valid plans with no builds", () => {
    fc.assert(
      fc.property(arbPlanWith({ minBuilds: 0, maxBuilds: 0 }), ({ plan, asOf }) => {
        expect(plan.builds).toEqual([]);
        expect(plan.firstInLine).toEqual([]);
        expect(problems(plan, asOf)).toEqual([]);
      }),
      { numRuns: 50 },
    );
  });

  it("rejects options outside their ranges", () => {
    expect(() => arbPlanWith({ minPartners: 0 })).toThrow(RangeError);
    expect(() => arbPlanWith({ minBuilds: 5, maxBuilds: 4 })).toThrow(RangeError);
    expect(() => arbPlanWith({ maxParts: 27 })).toThrow(RangeError);
    expect(() => arbPlanWith({ minLots: 1.5 })).toThrow(RangeError);
    expect(() => arbPlanWith({ asOf: "2026-02-30" })).toThrow();
  });
});

describe("arbIsoDate", () => {
  it("makes real dates within its range", () => {
    fc.assert(
      fc.property(arbIsoDate(), arbIsoDate({ min: "2024-02-27", max: "2024-03-01" }), (any, near) => {
        expect(isIsoDate(any) && any >= FIRST_AS_OF && any <= LAST_AS_OF).toBe(true);
        expect(["2024-02-27", "2024-02-28", "2024-02-29", "2024-03-01"]).toContain(near);
      }),
      { numRuns: 200 },
    );
  });
});
