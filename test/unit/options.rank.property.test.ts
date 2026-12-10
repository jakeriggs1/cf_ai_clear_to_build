// Feature: clear-to-build, Property 22: Options are ranked by the ranking key
//
// Validates: Requirements 11.8
//
// For any plan and Short build, the option list is sorted by: on time, then builds made later, then total days late,
// then no shipment first, then option id.
//
// The ranking key is written again below as `keyOrder`, apart from options.ts: each option becomes a list of four
// numbers (0 when on time, builds made later, total days late, 1 for a shipment) compared one by one, and then its id
// in plain text order (UTF-16 code units, which is what `<` compares). Two kinds of input are checked against it:
//
// - generated plans: for every Short build, the list fixOptions returns has unique ids and is strictly sorted by
//   `keyOrder`, and each option's key fields agree with its own type, effects and the current result;
// - synthetic options: FixOption objects built directly from small pools of key values and awkward ids, so ties are
//   common. compareOptions agrees with `keyOrder` in sign, is antisymmetric and transitive, and sorting with it gives
//   the same order. Pairs that tie on every key before one and differ on it, with every later key pointing the other
//   way, check that each key decides only when the earlier keys tie.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { calculate } from "../../src/engine/calculate";
import type { OptionAction } from "../../src/engine/changes";
import { compareOptions, fixOptions, NO_SUPPLY_DAYS_LATE, type FixOption } from "../../src/engine/options";
import type { CalculatedResult, IsoDate, Plan } from "../../src/engine/types";
import { arbPlanWith, type GeneratedPlan } from "./support/arbitraries";

const NUM_RUNS = 300;

// Plans drawn, with a fixed seed, to check what the generated plans cover.
const COVERAGE_SAMPLES = 1000;

// ---------------------------------------------------------------------------------------------------------------
// The ranking key, written here
// ---------------------------------------------------------------------------------------------------------------

/** The keys in ranking order. The first one that differs decides. */
const KEYS = ["selectedOnTime", "buildsMadeLater", "totalDaysLate", "shipment", "id"] as const;
type Key = (typeof KEYS)[number];

// The four number keys, smaller first: on time before late, fewer builds made later, fewer total days late, and no
// shipment before a shipment.
function numberKey(o: FixOption): readonly number[] {
  return [o.selectedOnTime ? 0 : 1, o.buildsMadeLater, o.totalDaysLate, o.shipment ? 1 : 0];
}

/** The first key on which a and b differ, or null when they are equal on every key. */
function decidingKey(a: FixOption, b: FixOption): Key | null {
  const x = numberKey(a);
  const y = numberKey(b);
  for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return KEYS[i];
  return a.id === b.id ? null : "id";
}

/** -1 when a ranks first, 1 when b ranks first, 0 when they tie on every key. */
function keyOrder(a: FixOption, b: FixOption): -1 | 0 | 1 {
  const x = numberKey(a);
  const y = numberKey(b);
  for (let i = 0; i < x.length; i += 1) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

// The sign of a comparator's answer, as -1, 0 or 1. A comparator must never answer NaN.
function sign(n: number): -1 | 0 | 1 {
  if (Number.isNaN(n)) throw new Error("the comparator returned NaN");
  return n < 0 ? -1 : n > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Generated plans
// ---------------------------------------------------------------------------------------------------------------

// Two or three partners, so a transfer can exist, and enough builds that some share a partner and part, so first in
// line can exist. Three partners allow two transfers into one partner.
const arbBasePlan = arbPlanWith({ minPartners: 2, minBuilds: 3, maxBuilds: 8 });

// Extra draws that make transfers likely: a lane for every pair of partners that has none, and spare stock on hand
// for some partner and part pairs. A Short build then often has another partner with a lane and enough stock to ship.
interface SpareSupply {
  laneDays: number[];
  spare: (number | null)[];
}

const arbSpareSupply: fc.Arbitrary<SpareSupply> = fc.record({
  laneDays: fc.array(fc.integer({ min: 1, max: 10 }), { minLength: 1, maxLength: 6 }),
  spare: fc.array(
    fc.oneof(
      { weight: 2, arbitrary: fc.constant(null) },
      { weight: 1, arbitrary: fc.integer({ min: 30, max: 200 }) },
    ),
    { minLength: 1, maxLength: 15 },
  ),
});

// The plan with the missing lanes added and the spare stock added to on hand. The k-th missing lane takes
// laneDays[k], and the k-th partner and part pair gets spare[k], each taken modulo the list's length. A pair keeps at
// most one stock row.
function withSpareSupply([{ plan, asOf }, extra]: [GeneratedPlan, SpareSupply]): GeneratedPlan {
  const lanes = [...plan.lanes];
  let added = 0;
  for (const from of plan.partners) {
    for (const to of plan.partners) {
      if (from.id === to.id || lanes.some((l) => l.from === from.id && l.to === to.id)) continue;
      lanes.push({ from: from.id, to: to.id, days: extra.laneDays[added % extra.laneDays.length] });
      added += 1;
    }
  }
  const stock = [...plan.stock];
  let k = 0;
  for (const partner of plan.partners) {
    for (const part of plan.parts) {
      const spare = extra.spare[k % extra.spare.length];
      k += 1;
      if (spare === null) continue;
      const i = stock.findIndex((s) => s.partnerId === partner.id && s.partId === part.id);
      if (i < 0) stock.push({ partnerId: partner.id, partId: part.id, onHand: spare });
      else stock[i] = { ...stock[i], onHand: stock[i].onHand + spare };
    }
  }
  return { plan: { ...plan, lanes, stock }, asOf };
}

const arbOptionPlan: fc.Arbitrary<GeneratedPlan> = fc.oneof(
  { weight: 1, arbitrary: arbBasePlan },
  { weight: 2, arbitrary: fc.tuple(arbBasePlan, arbSpareSupply).map(withSpareSupply) },
);

// The key fields the list is sorted by must be the ones the rule names: shipment means a transfer, on time means the
// selected build ends 0 days late, builds made later counts the effects that get later or lose their supply, and the
// total adds every build's promised days late with the option applied (a build with no supply counts as
// NO_SUPPLY_DAYS_LATE).
function checkKeyFields(o: FixOption, buildId: string, current: CalculatedResult): void {
  expect(o.buildId).toBe(buildId);
  expect(o.action.type).toBe(o.type);
  expect(o.shipment).toBe(o.type === "transfer");

  const selected = o.effects.find((e) => e.buildId === buildId);
  expect(selected).toBeDefined();
  expect(o.selectedOnTime).toBe(selected?.afterDaysLate === 0);

  const madeLater = o.effects.filter(
    (e) => e.beforeDaysLate !== null && (e.afterDaysLate === null || e.afterDaysLate > e.beforeDaysLate),
  );
  expect(o.buildsMadeLater).toBe(madeLater.length);

  const after = new Map(o.effects.map((e) => [e.buildId, e.afterDaysLate]));
  let total = 0;
  for (const [id, r] of Object.entries(current.builds)) {
    const days = after.has(id) ? (after.get(id) ?? null) : r.views.promised.daysLate;
    total += days ?? NO_SUPPLY_DAYS_LATE;
  }
  expect(o.totalDaysLate).toBe(total);
}

interface PlanCounts {
  /** Short builds whose fixOptions call was checked. */
  shortBuilds: number;
  /** Option lists with at least one option. */
  withOptions: number;
  /** Option lists with two or more options. */
  multiple: number;
  /** Neighboring options in a list, by the key that orders them. */
  decidedBy: Record<Key, number>;
}

function newCounts(): PlanCounts {
  return {
    shortBuilds: 0,
    withOptions: 0,
    multiple: 0,
    decidedBy: { selectedOnTime: 0, buildsMadeLater: 0, totalDaysLate: 0, shipment: 0, id: 0 },
  };
}

// Checks the option list of every Short build in the plan, and adds what it saw to the counts.
function checkPlan(plan: Plan, asOf: IsoDate, counts: PlanCounts): void {
  const current = calculate(plan, asOf);
  for (const build of plan.builds) {
    if (current.builds[build.id]?.status !== "Short") continue;
    counts.shortBuilds += 1;
    const { options } = fixOptions(plan, asOf, build.id);
    if (options.length > 0) counts.withOptions += 1;
    if (options.length > 1) counts.multiple += 1;

    expect(new Set(options.map((o) => o.id)).size).toBe(options.length);
    for (const o of options) checkKeyFields(o, build.id, current);
    // Ids are unique, so neighbors never tie and each one ranks strictly ahead of the next.
    for (let i = 0; i + 1 < options.length; i += 1) {
      expect(keyOrder(options[i], options[i + 1])).toBe(-1);
      const key = decidingKey(options[i], options[i + 1]);
      if (key !== null) counts.decidedBy[key] += 1;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Synthetic options
// ---------------------------------------------------------------------------------------------------------------

// Ids whose plain text order differs from a locale order or from a naive reading: upper case before lower case,
// "10" before "9", a prefix before the longer id, the empty id, an accented letter after "z", and a character outside
// the Basic Multilingual Plane. That last one is stored as a surrogate pair starting at U+D801, so it sorts before
// U+FF5E by code units, though its code point is larger.
const AWKWARD_IDS = [
  "first-in-line:P1:A:B01",
  "first-in-line:P1:A:B02",
  "transfer:P2>P1:A:10",
  "transfer:P2>P1:A:9",
  "transfer:P3>P1:A:10",
  "Transfer:P2>P1:A:10",
  "transfer",
  "",
  "z",
  "\u00e9",
  "\uff5e",
  "\u{10400}",
] as const;

const arbId: fc.Arbitrary<string> = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom<string>(...AWKWARD_IDS) },
  { weight: 1, arbitrary: fc.string({ unit: "binary", maxLength: 6 }) },
);

// Small pools, so two options often tie on a key, plus now and then any size.
const arbBuildsMadeLater = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 0, max: 2 }) },
  { weight: 1, arbitrary: fc.nat() },
);
const arbTotalDaysLate = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom(0, 1, 2, NO_SUPPLY_DAYS_LATE, NO_SUPPLY_DAYS_LATE + 1) },
  { weight: 1, arbitrary: fc.nat() },
);

interface RankFields {
  selectedOnTime: boolean;
  buildsMadeLater: number;
  totalDaysLate: number;
  shipment: boolean;
  id: string;
}

const arbRankFields: fc.Arbitrary<RankFields> = fc.record({
  selectedOnTime: fc.boolean(),
  buildsMadeLater: arbBuildsMadeLater,
  totalDaysLate: arbTotalDaysLate,
  shipment: fc.boolean(),
  id: arbId,
});

// A whole FixOption with the given key fields. The other fields are fixed and play no part in the ranking.
function toOption(f: RankFields): FixOption {
  const action: OptionAction = f.shipment
    ? { type: "transfer", partId: "A", fromPartnerId: "P2", toPartnerId: "P1", qty: 5, arrivalDate: "2026-12-17" }
    : { type: "first_in_line", partnerId: "P1", partId: "A", order: ["B01"] };
  return {
    id: f.id,
    type: action.type,
    buildId: "B01",
    partId: "A",
    partnerId: "P1",
    action,
    effects: [],
    selectedOnTime: f.selectedOnTime,
    buildsMadeLater: f.buildsMadeLater,
    totalDaysLate: f.totalDaysLate,
    shipment: f.shipment,
  };
}

const arbOption: fc.Arbitrary<FixOption> = arbRankFields.map(toOption);

// A list of options, often with ties and repeated ids.
const arbOptionList: fc.Arbitrary<FixOption[]> = fc.array(arbOption, { maxLength: 12 });

// Two different numbers, smaller first.
function arbLowHigh(low: fc.Arbitrary<number>): fc.Arbitrary<[number, number]> {
  return fc.tuple(low, fc.integer({ min: 1, max: 1000 })).map(([n, gap]): [number, number] => [n, n + gap]);
}

// Two different ids, the one that sorts first first.
const arbIdPair: fc.Arbitrary<[string, string]> = fc
  .uniqueArray(arbId, { minLength: 2, maxLength: 2 })
  .map(([x, y]): [string, string] => (x < y ? [x, y] : [y, x]));

interface DecidedPair {
  /** Ranks first. */
  winner: FixOption;
  /** Ranks second. */
  loser: FixOption;
}

// A pair that ties on every key before `key` and differs on `key`, where the winner has the better value. On every
// key after it the loser has the better value, so a comparator that read a later key first, or let a later key break
// the result, would put the loser first. For `shipment` that means the ids: the winner (no shipment) has the id that
// sorts second.
function arbDecidedPair(key: Key): fc.Arbitrary<DecidedPair> {
  const level = KEYS.indexOf(key);
  return fc
    .record({
      base: arbRankFields,
      later: arbLowHigh(fc.integer({ min: 0, max: 3 })),
      total: arbLowHigh(fc.constantFrom(0, 1, NO_SUPPLY_DAYS_LATE)),
      ids: arbIdPair,
    })
    .map(({ base, later, total, ids }) => {
      const better: RankFields = {
        selectedOnTime: true,
        buildsMadeLater: later[0],
        totalDaysLate: total[0],
        shipment: false,
        id: ids[0],
      };
      const worse: RankFields = {
        selectedOnTime: false,
        buildsMadeLater: later[1],
        totalDaysLate: total[1],
        shipment: true,
        id: ids[1],
      };
      const winner: RankFields = { ...base };
      const loser: RankFields = { ...base };
      for (const [i, k] of KEYS.entries()) {
        if (i < level) continue;
        const [w, l] = i === level ? [better, worse] : [worse, better];
        setKey(winner, k, w);
        setKey(loser, k, l);
      }
      return { winner: toOption(winner), loser: toOption(loser) };
    });
}

function setKey(target: RankFields, key: Key, from: RankFields): void {
  switch (key) {
    case "selectedOnTime":
      target.selectedOnTime = from.selectedOnTime;
      break;
    case "buildsMadeLater":
      target.buildsMadeLater = from.buildsMadeLater;
      break;
    case "totalDaysLate":
      target.totalDaysLate = from.totalDaysLate;
      break;
    case "shipment":
      target.shipment = from.shipment;
      break;
    case "id":
      target.id = from.id;
      break;
  }
}

// The positions of a list's items after a stable sort with the comparator. Two items that compare equal keep their
// order, so two comparators that agree in sign give the same positions.
function sortedPositions(list: readonly FixOption[], compare: (a: FixOption, b: FixOption) => number): number[] {
  return list.map((_, i) => i).sort((i, j) => compare(list[i], list[j]));
}

// ---------------------------------------------------------------------------------------------------------------
// The properties
// ---------------------------------------------------------------------------------------------------------------

describe("Property 22: Options are ranked by the ranking key, on generated plans", () => {
  it("every Short build's options have unique ids and are sorted by the ranking key", () => {
    const counts = newCounts();
    fc.assert(
      fc.property(arbOptionPlan, ({ plan, asOf }) => checkPlan(plan, asOf, counts)),
      { numRuns: NUM_RUNS },
    );
    // Lists with two or more options are what the order is about, so some must have come up.
    expect(counts.multiple).toBeGreaterThan(0);
  });

  it("the generated plans reach lists of two or more options, ordered by several keys", () => {
    const counts = newCounts();
    for (const { plan, asOf } of fc.sample(arbOptionPlan, { numRuns: COVERAGE_SAMPLES, seed: 22 })) {
      checkPlan(plan, asOf, counts);
    }
    // Measured with seed 22 over 1,000 plans: 2,296 Short builds, 711 lists with options and 145 with two or more.
    // Their neighbors were ordered by on time 9 times, builds made later 34, total days late 13, shipment 2 and id 93.
    // A tie on the first three keys between a transfer and first in line is rare in real plans, which is why the
    // synthetic pairs below check the shipment key on its own.
    expect(counts.withOptions).toBeGreaterThan(COVERAGE_SAMPLES / 5);
    expect(counts.multiple).toBeGreaterThan(50);
    expect(counts.decidedBy.selectedOnTime).toBeGreaterThan(0);
    expect(counts.decidedBy.buildsMadeLater).toBeGreaterThan(5);
    expect(counts.decidedBy.totalDaysLate).toBeGreaterThan(0);
    expect(counts.decidedBy.id).toBeGreaterThan(10);
  });
});

describe("Property 22: compareOptions is the ranking key, on synthetic options", () => {
  it("agrees in sign with the ranking key", () => {
    fc.assert(
      fc.property(arbOption, arbOption, (a, b) => {
        expect(sign(compareOptions(a, b))).toBe(keyOrder(a, b));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("is antisymmetric, and an option ties with itself", () => {
    fc.assert(
      fc.property(arbOption, arbOption, (a, b) => {
        expect(sign(compareOptions(a, b))).toBe(-sign(compareOptions(b, a)) || 0);
        expect(sign(compareOptions(a, a))).toBe(0);
        expect(sign(compareOptions(a, { ...a }))).toBe(0);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("is transitive over triples", () => {
    fc.assert(
      fc.property(arbOption, arbOption, arbOption, (a, b, c) => {
        // Every ordering of the three, so the premise holds for at least one of them.
        const orderings: [FixOption, FixOption, FixOption][] = [
          [a, b, c],
          [a, c, b],
          [b, a, c],
          [b, c, a],
          [c, a, b],
          [c, b, a],
        ];
        let premiseHeld = false;
        for (const [x, y, z] of orderings) {
          const xy = sign(compareOptions(x, y));
          const yz = sign(compareOptions(y, z));
          if (xy > 0 || yz > 0) continue;
          premiseHeld = true;
          const xz = sign(compareOptions(x, z));
          // x <= y and y <= z give x <= z, strictly when either step is strict.
          expect(xz).toBe(xy < 0 || yz < 0 ? -1 : 0);
        }
        expect(premiseHeld).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("sorts a list in the same order as the ranking key", () => {
    fc.assert(
      fc.property(arbOptionList, (list) => {
        const before = JSON.stringify(list);
        expect(sortedPositions(list, compareOptions)).toStrictEqual(sortedPositions(list, keyOrder));
        const sorted = [...list].sort(compareOptions);
        for (let i = 0; i + 1 < sorted.length; i += 1) expect(keyOrder(sorted[i], sorted[i + 1])).toBeLessThan(1);
        expect(JSON.stringify(list)).toBe(before);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it.each(KEYS)("%s decides when every earlier key ties, against every later key", (key) => {
    fc.assert(
      fc.property(arbDecidedPair(key), ({ winner, loser }) => {
        expect(decidingKey(winner, loser)).toBe(key);
        expect(keyOrder(winner, loser)).toBe(-1);
        expect(sign(compareOptions(winner, loser))).toBe(-1);
        expect(sign(compareOptions(loser, winner))).toBe(1);
        expect([loser, winner].sort(compareOptions)).toStrictEqual([winner, loser]);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
