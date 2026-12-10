// Feature: clear-to-build, Property 23: The diff lists exactly the builds that changed
//
// Validates: Requirements 12.5, 13.6
//
// For any result r, diff(r, r) is empty. For any two results a and b, diff(a, b) lists exactly the builds whose
// headline status or days late differ, or whose gating part differs while the build is At risk or Short in a or b,
// with a's values as "before" and b's as "after".
//
// The pairs come from two generators:
// - calculated pairs: `calculate` on a generated plan and on a copy with one to three small edits (a lot's date or
//   quantity, a stock row, a build's planned start or racks, an added build or a removed one);
// - synthetic pairs: results built directly from small pools of values, so every combination of status, days late
//   and gating part changes occurs, including results the engine never gives (such as a Clear build that is late).
// The oracle below is written here, apart from diff.ts: it reads each build's headline view itself and works out the
// expected entries. The last two tests check that both generators reach the cases the property is about.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { calculate } from "../../src/engine/calculate";
import { addDays } from "../../src/engine/dates";
import { diff, headline, type BuildDiff, type Headline, type HeadlineField } from "../../src/engine/diff";
import type {
  Build,
  BuildResult,
  BuildView,
  CalculatedResult,
  IsoDate,
  PartCoverage,
  Plan,
  Status,
  View,
} from "../../src/engine/types";
import { arbPlan, arbPlanWith } from "./support/arbitraries";

const NUM_RUNS = 300;

// Pairs drawn, with a fixed seed, to check what the calculated pairs cover.
const COVERAGE_SAMPLES = 1000;

interface ResultPair {
  readonly a: CalculatedResult;
  readonly b: CalculatedResult;
}

// ---------------------------------------------------------------------------------------------------------------
// The oracle
// ---------------------------------------------------------------------------------------------------------------

// A build's headline, read straight from its result: the likely view when it is At risk, the promised view otherwise.
function oracleHeadline(b: BuildResult): Headline {
  const view: View = b.status === "AtRisk" ? "likely" : "promised";
  const v = b.views[view];
  return {
    status: b.status,
    view,
    daysLate: v.daysLate,
    gatingPart: v.gatingPart,
    earliestStart: v.earliestStart,
    projectedSiteDate: v.projectedSiteDate,
  };
}

// The headline fields that count as changed, in the order status, days late, gating part. A gating part change counts
// only when the build is At risk or Short on at least one side.
function expectedChanged(before: BuildResult, after: BuildResult): HeadlineField[] {
  const x = oracleHeadline(before);
  const y = oracleHeadline(after);
  const notClear = (s: Status): boolean => s === "AtRisk" || s === "Short";
  const fields: HeadlineField[] = [];
  if (x.status !== y.status) fields.push("status");
  if (x.daysLate !== y.daysLate) fields.push("daysLate");
  if (x.gatingPart !== y.gatingPart && (notClear(before.status) || notClear(after.status))) fields.push("gatingPart");
  return fields;
}

// The entries diff(a, b) should return, sorted by build id. The default array sort compares strings by UTF-16 code
// units, the plain text order the diff promises.
function expectedDiff({ a, b }: ResultPair): BuildDiff[] {
  const ids = [...new Set([...Object.keys(a.builds), ...Object.keys(b.builds)])].sort();
  const entries: BuildDiff[] = [];
  for (const id of ids) {
    const inA = Object.hasOwn(a.builds, id);
    const inB = Object.hasOwn(b.builds, id);
    if (!inA) {
      entries.push({ buildId: id, before: null, after: headline(b.builds[id]), changed: ["added"] });
    } else if (!inB) {
      entries.push({ buildId: id, before: headline(a.builds[id]), after: null, changed: ["removed"] });
    } else {
      const changed = expectedChanged(a.builds[id], b.builds[id]);
      if (changed.length > 0) {
        entries.push({ buildId: id, before: headline(a.builds[id]), after: headline(b.builds[id]), changed });
      }
    }
  }
  return entries;
}

function checkAgainstOracle(pair: ResultPair): void {
  // The entries' before and after are headline() values, so headline() must read the right view.
  for (const r of [pair.a, pair.b]) {
    for (const build of Object.values(r.builds)) expect(headline(build)).toStrictEqual(oracleHeadline(build));
  }
  expect(diff(pair.a, pair.b)).toStrictEqual(expectedDiff(pair));
}

function checkSwapped({ a, b }: ResultPair): void {
  const forward = diff(a, b);
  const backward = diff(b, a);
  expect(backward.map((e) => e.buildId)).toStrictEqual(forward.map((e) => e.buildId));
  for (const [i, f] of forward.entries()) {
    const r = backward[i];
    expect(r.before).toStrictEqual(f.after);
    expect(r.after).toStrictEqual(f.before);
    const swapped = f.changed[0] === "added" ? ["removed"] : f.changed[0] === "removed" ? ["added"] : f.changed;
    expect(r.changed).toStrictEqual(swapped);
  }
}

function checkEmptyOnItself(r: CalculatedResult): void {
  expect(diff(r, r)).toStrictEqual([]);
  // An equal result that shares no object with r.
  expect(diff(r, structuredClone(r))).toStrictEqual([]);
}

// ---------------------------------------------------------------------------------------------------------------
// Calculated pairs: a generated plan and an edited copy
// ---------------------------------------------------------------------------------------------------------------

// One small edit to a plan. Each `pick`, `partner`, `part` and `rackType` is an index into the matching list, taken
// modulo its length.
type Edit =
  | { kind: "lotDate"; pick: number; shift: number }
  | { kind: "lotQty"; pick: number; qty: number }
  | { kind: "stock"; partner: number; part: number; onHand: number | null }
  | { kind: "plannedStart"; pick: number; shift: number }
  | { kind: "racks"; pick: number; racks: number }
  | { kind: "addBuild"; partner: number; rackType: number; racks: number; start: number; priority: number }
  | { kind: "removeBuild"; pick: number };

const index = fc.nat({ max: 99 });
const shift = fc.integer({ min: -12, max: 12 }).filter((n) => n !== 0);

const arbEdit: fc.Arbitrary<Edit> = fc.oneof(
  fc.record({ kind: fc.constant("lotDate" as const), pick: index, shift }),
  fc.record({ kind: fc.constant("lotQty" as const), pick: index, qty: fc.integer({ min: 1, max: 60 }) }),
  // A null on hand removes the partner's stock row for the part. A number sets it, adding the row if it is missing.
  fc.record({
    kind: fc.constant("stock" as const),
    partner: index,
    part: index,
    onHand: fc.option(fc.integer({ min: 0, max: 40 }), { nil: null }),
  }),
  fc.record({ kind: fc.constant("plannedStart" as const), pick: index, shift }),
  fc.record({ kind: fc.constant("racks" as const), pick: index, racks: fc.integer({ min: 0, max: 4 }) }),
  fc.record({
    kind: fc.constant("addBuild" as const),
    partner: index,
    rackType: index,
    racks: fc.integer({ min: 1, max: 4 }),
    start: fc.integer({ min: 0, max: 90 }),
    priority: fc.integer({ min: 1, max: 3 }),
  }),
  fc.record({ kind: fc.constant("removeBuild" as const), pick: index }),
);

function nth<T>(list: readonly T[], i: number): T | undefined {
  return list.length === 0 ? undefined : list[i % list.length];
}

// A copy of the plan with one edit made. The k-th edit of a list adds build "B9k", so added ids never clash with the
// generated ones (B01 to B10). An edit that needs a row the plan doesn't have changes nothing.
function applyEdit(plan: Plan, asOf: IsoDate, edit: Edit, k: number): Plan {
  switch (edit.kind) {
    case "lotDate": {
      const lot = nth(plan.lots, edit.pick);
      if (lot === undefined) return plan;
      return { ...plan, lots: plan.lots.map((l) => (l === lot ? { ...l, date: addDays(l.date, edit.shift) } : l)) };
    }
    case "lotQty": {
      const lot = nth(plan.lots, edit.pick);
      if (lot === undefined) return plan;
      return { ...plan, lots: plan.lots.map((l) => (l === lot ? { ...l, qtyOpen: edit.qty } : l)) };
    }
    case "stock": {
      const partner = nth(plan.partners, edit.partner);
      const part = nth(plan.parts, edit.part);
      if (partner === undefined || part === undefined) return plan;
      const others = plan.stock.filter((s) => !(s.partnerId === partner.id && s.partId === part.id));
      const row = edit.onHand === null ? [] : [{ partnerId: partner.id, partId: part.id, onHand: edit.onHand }];
      return { ...plan, stock: [...others, ...row] };
    }
    case "plannedStart": {
      const build = nth(plan.builds, edit.pick);
      if (build === undefined) return plan;
      const moved = { ...build, plannedStart: addDays(build.plannedStart, edit.shift) };
      return { ...plan, builds: plan.builds.map((b) => (b === build ? moved : b)) };
    }
    case "racks": {
      const build = nth(plan.builds, edit.pick);
      if (build === undefined) return plan;
      return { ...plan, builds: plan.builds.map((b) => (b === build ? { ...b, racks: edit.racks } : b)) };
    }
    case "addBuild": {
      const partner = nth(plan.partners, edit.partner);
      const rackType = nth(plan.rackTypes, edit.rackType);
      if (partner === undefined || rackType === undefined) return plan;
      const plannedStart = addDays(asOf, edit.start);
      const added: Build = {
        id: `B9${k}`,
        partnerId: partner.id,
        rackTypeId: rackType.id,
        racks: edit.racks,
        plannedStart,
        destSite: "SITE-9",
        siteDate: addDays(plannedStart, 10),
        priority: edit.priority,
        label: "Added",
      };
      return { ...plan, builds: [...plan.builds, added] };
    }
    case "removeBuild": {
      const build = nth(plan.builds, edit.pick);
      if (build === undefined) return plan;
      return {
        ...plan,
        builds: plan.builds.filter((b) => b !== build),
        firstInLine: plan.firstInLine.filter((f) => f.buildId !== build.id),
      };
    }
  }
}

// The default plans, and larger ones where more builds share a partner, so one edit moves several builds.
const arbGeneratedPlan = fc.oneof(arbPlan, arbPlanWith({ minBuilds: 4, maxBuilds: 10, maxLots: 12 }));

const arbCalculatedPair: fc.Arbitrary<ResultPair> = arbGeneratedPlan.chain(({ plan, asOf }) =>
  fc.array(arbEdit, { minLength: 1, maxLength: 3 }).map((edits) => {
    const edited = edits.reduce((p, edit, k) => applyEdit(p, asOf, edit, k), plan);
    return { a: calculate(plan, asOf), b: calculate(edited, asOf) };
  }),
);

// ---------------------------------------------------------------------------------------------------------------
// Synthetic pairs: results built directly
// ---------------------------------------------------------------------------------------------------------------

// Ids that sort differently as text and as numbers, and in upper and lower case.
const SYNTHETIC_IDS = ["B01", "B02", "B1", "B10", "B2", "b01", "RNO-1044", "VNL-2073"] as const;
const STATUSES: readonly Status[] = ["Clear", "AtRisk", "Short"];

const arbStatus = fc.constantFrom(...STATUSES);
const arbDaysLate = fc.constantFrom<number | null>(null, 0, 3, 5);
const arbGatingPart = fc.constantFrom("", "CBL-DAC", "OPT-SR8", "PDU-3P");
const arbDate = fc.constantFrom<IsoDate | null>(null, "2026-12-20", "2026-12-27");

const arbView: fc.Arbitrary<BuildView> = fc.record({
  earliestStart: arbDate,
  daysLate: arbDaysLate,
  projectedSiteDate: arbDate,
  gatingPart: arbGatingPart,
  // A new empty object each time, so no two views share one.
  parts: fc.constant(null).map((): Record<string, PartCoverage> => ({})),
});

interface BuildBody {
  status: Status;
  views: Record<View, BuildView>;
}

const arbBody: fc.Arbitrary<BuildBody> = fc.record({
  status: arbStatus,
  views: fc.record({ promised: arbView, likely: arbView }),
});

// Changes to some of a build's fields. A field left undefined keeps its value.
interface Tweak {
  status: Status | undefined;
  daysLate: number | null | undefined;
  gatingPart: string | undefined;
  dates: [IsoDate | null, IsoDate | null] | undefined;
  otherView: BuildView | undefined;
}

// Undefined two times in three.
function maybe<T>(arb: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> {
  return fc.oneof({ weight: 2, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: arb });
}

const arbTweak: fc.Arbitrary<Tweak> = fc.record({
  status: maybe(arbStatus),
  daysLate: maybe(arbDaysLate),
  gatingPart: maybe(arbGatingPart),
  dates: maybe(fc.tuple(arbDate, arbDate)),
  otherView: maybe(arbView),
});

// A copy of the build with the tweak made. Days late, gating part and dates go into the copy's headline view, and
// `otherView` replaces the view that is not its headline.
function applyTweak(a: BuildBody, t: Tweak): BuildBody {
  const b = structuredClone(a);
  if (t.status !== undefined) b.status = t.status;
  const main: View = b.status === "AtRisk" ? "likely" : "promised";
  const other: View = main === "likely" ? "promised" : "likely";
  if (t.otherView !== undefined) b.views[other] = structuredClone(t.otherView);
  if (t.daysLate !== undefined) b.views[main].daysLate = t.daysLate;
  if (t.gatingPart !== undefined) b.views[main].gatingPart = t.gatingPart;
  if (t.dates !== undefined) [b.views[main].earliestStart, b.views[main].projectedSiteDate] = t.dates;
  return b;
}

// One id's builds in a and b: in neither, in one only, drawn on their own, or b made from a by a tweak.
interface Slot {
  a?: BuildBody;
  b?: BuildBody;
}

const arbSlot: fc.Arbitrary<Slot> = fc.oneof(
  { weight: 1, arbitrary: fc.constant<Slot>({}) },
  { weight: 1, arbitrary: arbBody.map((a): Slot => ({ a })) },
  { weight: 1, arbitrary: arbBody.map((b): Slot => ({ b })) },
  { weight: 2, arbitrary: fc.tuple(arbBody, arbBody).map(([a, b]): Slot => ({ a, b })) },
  { weight: 4, arbitrary: fc.tuple(arbBody, arbTweak).map(([a, t]): Slot => ({ a, b: applyTweak(a, t) })) },
);

// The ids in a random order, so the results' keys are not always inserted in id order.
const arbIdOrder = fc.shuffledSubarray([...SYNTHETIC_IDS], {
  minLength: SYNTHETIC_IDS.length,
  maxLength: SYNTHETIC_IDS.length,
});

const arbSyntheticPair: fc.Arbitrary<ResultPair> = fc
  .record({
    slots: fc.array(arbSlot, { minLength: SYNTHETIC_IDS.length, maxLength: SYNTHETIC_IDS.length }),
    orderA: arbIdOrder,
    orderB: arbIdOrder,
  })
  .map(({ slots, orderA, orderB }) => {
    const slotOf = new Map(SYNTHETIC_IDS.map((id, i): [string, Slot] => [id, slots[i]]));
    const result = (asOf: IsoDate, order: readonly string[], side: "a" | "b"): CalculatedResult => {
      const builds: Record<string, BuildResult> = {};
      for (const id of order) {
        const body = slotOf.get(id)?.[side];
        if (body !== undefined) builds[id] = { buildId: id, ...body };
      }
      return { asOf, builds };
    };
    // Different as-of dates, like the baseline and today. The diff doesn't read them.
    return { a: result("2026-12-02", orderA, "a"), b: result("2026-12-09", orderB, "b") };
  });

// ---------------------------------------------------------------------------------------------------------------
// The properties
// ---------------------------------------------------------------------------------------------------------------

describe("Property 23: The diff lists exactly the builds that changed", () => {
  it("diff(r, r) is empty for a calculated result", () => {
    fc.assert(
      fc.property(arbGeneratedPlan, ({ plan, asOf }) => checkEmptyOnItself(calculate(plan, asOf))),
      { numRuns: NUM_RUNS },
    );
  });

  it("diff(r, r) is empty for a synthetic result", () => {
    fc.assert(
      fc.property(arbSyntheticPair, ({ a, b }) => {
        checkEmptyOnItself(a);
        checkEmptyOnItself(b);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("diff(a, b) matches the oracle for a plan and an edited copy", () => {
    fc.assert(fc.property(arbCalculatedPair, checkAgainstOracle), { numRuns: NUM_RUNS });
  });

  it("diff(a, b) matches the oracle for synthetic results", () => {
    fc.assert(fc.property(arbSyntheticPair, checkAgainstOracle), { numRuns: NUM_RUNS });
  });

  it("diff(b, a) lists the same builds with before and after swapped, for a plan and an edited copy", () => {
    fc.assert(fc.property(arbCalculatedPair, checkSwapped), { numRuns: NUM_RUNS });
  });

  it("diff(b, a) lists the same builds with before and after swapped, for synthetic results", () => {
    fc.assert(fc.property(arbSyntheticPair, checkSwapped), { numRuns: NUM_RUNS });
  });
});

describe("Property 23: the generators reach the cases that matter", () => {
  // Every pair of statuses, with days late and gating part each the same or different: 9 x 2 x 2 = 36 combinations.
  it("synthetic pairs give every combination of headline changes", () => {
    const expected = STATUSES.flatMap((x) =>
      STATUSES.flatMap((y) =>
        [false, true].flatMap((dl) => [false, true].map((gp) => `${x}>${y} daysLate:${dl} gatingPart:${gp}`)),
      ),
    );
    const seen = new Set<string>();
    let otherFieldsOnly = 0;
    for (const { a, b } of fc.sample(arbSyntheticPair, { numRuns: NUM_RUNS, seed: 23 })) {
      for (const id of Object.keys(a.builds)) {
        if (!Object.hasOwn(b.builds, id)) continue;
        const x = oracleHeadline(a.builds[id]);
        const y = oracleHeadline(b.builds[id]);
        const dl = x.daysLate !== y.daysLate;
        const gp = x.gatingPart !== y.gatingPart;
        seen.add(`${x.status}>${y.status} daysLate:${dl} gatingPart:${gp}`);
        const sameHeadlineFields = x.status === y.status && !dl && !gp;
        if (sameHeadlineFields && JSON.stringify(a.builds[id]) !== JSON.stringify(b.builds[id])) otherFieldsOnly += 1;
      }
    }
    // Measured with seed 23 over 300 pairs: all 36 combinations, and 275 builds where only other fields differ.
    expect([...seen].sort()).toStrictEqual([...expected].sort());
    expect(otherFieldsOnly).toBeGreaterThan(20);
  });

  it("calculated pairs give added, removed and changed builds, including gating part only changes", () => {
    const counts = {
      pairsWithChanges: 0,
      added: 0,
      removed: 0,
      status: 0,
      daysLate: 0,
      gatingOnlyListed: 0,
      gatingOnlyClear: 0,
    };
    for (const pair of fc.sample(arbCalculatedPair, { numRuns: COVERAGE_SAMPLES, seed: 23 })) {
      const entries = diff(pair.a, pair.b);
      if (entries.length > 0) counts.pairsWithChanges += 1;
      for (const e of entries) {
        if (e.changed[0] === "added") counts.added += 1;
        if (e.changed[0] === "removed") counts.removed += 1;
        if (e.changed.includes("status")) counts.status += 1;
        if (e.changed.includes("daysLate")) counts.daysLate += 1;
        if (e.changed.length === 1 && e.changed[0] === "gatingPart") counts.gatingOnlyListed += 1;
      }
      for (const id of Object.keys(pair.a.builds)) {
        if (!Object.hasOwn(pair.b.builds, id)) continue;
        const x = oracleHeadline(pair.a.builds[id]);
        const y = oracleHeadline(pair.b.builds[id]);
        if (x.status === "Clear" && y.status === "Clear" && x.gatingPart !== y.gatingPart) counts.gatingOnlyClear += 1;
      }
    }
    // Measured with seed 23 over 1,000 pairs: 603 pairs with changes, 296 added, 266 removed, 268 status and 356 days
    // late changes, 33 listed gating part only changes, and 54 ignored ones on builds Clear on both sides.
    expect(counts.pairsWithChanges).toBeGreaterThan(COVERAGE_SAMPLES / 3);
    expect(counts.added).toBeGreaterThan(50);
    expect(counts.removed).toBeGreaterThan(50);
    expect(counts.status).toBeGreaterThan(50);
    expect(counts.daysLate).toBeGreaterThan(50);
    expect(counts.gatingOnlyListed).toBeGreaterThan(10);
    expect(counts.gatingOnlyClear).toBeGreaterThan(20);
  });
});
