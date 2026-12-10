// Feature: clear-to-build, Property 16: Lookup ids are filtered against the plan
//
// Validates: Requirements 9.3
//
// For any plan and any lookup list, filterLookup keeps exactly the ids that exist in the plan and reports every other
// entry under not_in_plan (its `notInPlan` list).
//
// The test has its own reader of lookup entries to compare against. It follows the rules written on filterLookup with
// its own code:
// - text is compared in lower case, with the spaces around it dropped and runs of spaces made single;
// - a build or part entry names the build or part with that id;
// - a supplier entry names the suppliers whose id or name it is, or else, when there are none, every supplier whose
//   name starts with the entry's whole words ("Kestrand" names "Kestrand Power", "Kes" names nothing);
// - a PO entry names the PO number it is, or else the PO number of the lot whose id it is;
// - each list keeps the ids it names once each, in the order first named, and blank entries are skipped;
// - every other entry goes to not_in_plan as written, once each: builds first, then suppliers, parts and POs.
//
// Plans come from the shared generator. Its suppliers are all named "Supplier n", so most plans swap those names for
// a set of one to three word names, some sharing their leading words ("Kestrand Power", "Kestrand Power Systems").
// Lookup lists stay within the schema's limits and mix:
// - the plan's own ids, supplier names and leading words of names, PO numbers and lot ids, in random letter case and
//   with extra spaces;
// - repeats of earlier entries, as written or spelled another way;
// - blanks;
// - near misses ("B09", "Kes", "PO 4401", "PO-4402.3") and ids of the wrong kind;
// - a few unknown strings that recur across lists, and random text.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LOOKUP_LIMITS, filterLookup, type FilteredLookup, type LookupIds } from "../../src/ai/prompts";
import type { Plan } from "../../src/engine/types";
import { arbPlan } from "./support/arbitraries";

const NUM_RUNS = 500;

type ListKey = keyof LookupIds;

const LISTS: readonly ListKey[] = ["builds", "suppliers", "parts", "pos"];

// The most entries of each list the schema allows, written out here rather than read from the code under test.
const LIMITS: Readonly<Record<ListKey, number>> = { builds: 8, suppliers: 5, parts: 8, pos: 8 };

// ---------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------

// An index into a list, taken modulo the list's length.
const index = fc.nat({ max: 99 });

// True about `p` percent of the time. Shrinks toward false.
function percent(p: number): fc.Arbitrary<boolean> {
  return fc.oneof({ weight: 100 - p, arbitrary: fc.constant(false) }, { weight: p, arbitrary: fc.constant(true) });
}

function weighted<T>(choices: readonly (readonly [T, number])[]): fc.Arbitrary<T> {
  return fc.oneof(...choices.map(([value, weight]) => ({ weight, arbitrary: fc.constant(value) })));
}

function pick<T>(list: readonly T[], i: number): T {
  return list[i % list.length];
}

function unique(list: readonly string[]): string[] {
  return [...new Set(list)];
}

// The words of a text, split on any run of spaces.
function words(text: string): string[] {
  return text.split(/\s+/).filter((w) => w !== "");
}

// The form two texts are compared in: lower case, single spaces between words, none around them.
function canon(text: string): string {
  return words(text).join(" ").toLowerCase();
}

// True when `want` (in canon form) is the first word or words of `name`, but not the whole name.
function leadsName(want: string, name: string): boolean {
  const wanted = want.split(" ");
  const named = canon(name).split(" ");
  return wanted.length < named.length && wanted.every((w, i) => named[i] === w);
}

// ---------------------------------------------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------------------------------------------

// Supplier names, used in order. In the first three sets the first two names share their leading words, so plans
// with two suppliers already have leading words that name more than one supplier, or a whole name ("Kestrand Power")
// that is also the leading words of another name.
const NAME_SETS: readonly (readonly string[])[] = [
  ["Kestrand Power", "Kestrand Power Systems", "Prismline Optics"],
  ["Kestrand Power Systems", "Kestrand Cable", "Tessmark"],
  ["Marrow Bay Networks", "Marrow Bay", "Kettle Creek"],
  ["Prismline Optics", "Tessmark", "Kettle Creek Metals"],
];

const arbLookupPlan: fc.Arbitrary<Plan> = fc
  .record({ generated: arbPlan, rename: percent(75), names: fc.constantFrom(...NAME_SETS) })
  .map(({ generated, rename, names }) =>
    rename
      ? { ...generated.plan, suppliers: generated.plan.suppliers.map((s, i) => ({ ...s, name: names[i] })) }
      : generated.plan,
  );

// ---------------------------------------------------------------------------------------------------------------
// Lookup lists
// ---------------------------------------------------------------------------------------------------------------

// Where an entry's text comes from:
// - real: the plan's own texts for the list;
// - repeat: an earlier entry of the same list, as written when `mask` is null and spelled again otherwise;
// - near: near misses, which may or may not be in the plan;
// - cross: ids of another kind (a part id in the builds list);
// - shared: unknown strings that can recur in every list, always as written;
// - random: random text, as written;
// - blank: an empty or all-space entry.
type Form = "real" | "repeat" | "near" | "cross" | "shared" | "random" | "blank";

interface RawEntry {
  form: Form;
  pick: number;
  // The case of each letter by one bit of the mask. Null keeps the text's own spelling.
  mask: number | null;
  // Spaces before (1), after (2) or on both sides (3) of the text.
  pad: number;
  // Widens each space between words to three.
  wide: boolean;
  random: string;
}

const arbEntry: fc.Arbitrary<RawEntry> = fc.record({
  form: weighted<Form>([
    ["real", 10],
    ["repeat", 3],
    ["near", 3],
    ["cross", 1],
    ["shared", 1],
    ["random", 1],
    ["blank", 1],
  ]),
  pick: index,
  mask: fc.option(fc.nat(), { freq: 2 }),
  pad: weighted<number>([
    [0, 4],
    [1, 1],
    [2, 1],
    [3, 1],
  ]),
  wide: percent(30),
  random: fc.string({ maxLength: 12 }),
});

type RawLookup = Record<ListKey, RawEntry[]>;

const arbRawLookup: fc.Arbitrary<RawLookup> = fc.record({
  builds: fc.array(arbEntry, { maxLength: LIMITS.builds }),
  suppliers: fc.array(arbEntry, { maxLength: LIMITS.suppliers }),
  parts: fc.array(arbEntry, { maxLength: LIMITS.parts }),
  pos: fc.array(arbEntry, { maxLength: LIMITS.pos }),
});

const SHARED_UNKNOWN = ["XYZ-1", "TBD", "n/a", "Nowhere Freight"];
const BLANKS = ["", " ", "   "];

// The leading words of a name, short of the whole name: "Kestrand" and "Kestrand Power" for "Kestrand Power Systems".
function leadingWords(name: string): string[] {
  const w = words(name);
  return w.slice(1).map((_, i) => w.slice(0, i + 1).join(" "));
}

// The plan's own texts for a list.
function realTexts(plan: Plan, list: ListKey): string[] {
  switch (list) {
    case "builds":
      return plan.builds.map((b) => b.id);
    case "suppliers":
      return plan.suppliers.flatMap((s) => [s.id, s.name, ...leadingWords(s.name)]);
    case "parts":
      return plan.parts.map((p) => p.id);
    case "pos":
      return unique([...plan.lots.map((l) => l.po), ...plan.lots.map((l) => l.id)]);
  }
}

// Texts close to the plan's own. Most are not in the plan; a few are in some plans and not others ("B05", "D").
function nearMisses(plan: Plan, list: ListKey): string[] {
  switch (list) {
    case "builds":
      return [
        ...Array.from({ length: 9 }, (_, i) => `B0${i + 1}`),
        "B1",
        "B001",
        "B-01",
        ...plan.builds.map((b) => b.id.slice(0, -1)),
      ];
    case "suppliers":
      return [
        "S0",
        "S4",
        "S12",
        ...plan.suppliers.flatMap((s) => {
          const w = words(s.name);
          // A cut first word ("Kes"), the name without its first word ("Power Systems"), a longer name, a longer id.
          return [w[0].slice(0, 3), w.slice(1).join(" "), `${s.name} Ltd`, `${s.id}0`].filter((t) => t !== "");
        }),
      ];
    case "parts":
      return ["A", "B", "C", "D", "E", "F", "G", "H", "AA", "A1", "Z"];
    case "pos":
      return [
        "PO-9999",
        "PO-4400",
        "PO 4401",
        "TR-9",
        ...plan.lots.flatMap((l) => [l.po.slice(0, -1), `${l.po}.3`, `${l.id}9`]),
      ];
  }
}

// Ids of the other kinds.
function crossTexts(plan: Plan, list: ListKey): string[] {
  const ids: Record<ListKey, string[]> = {
    builds: plan.builds.map((b) => b.id),
    suppliers: plan.suppliers.map((s) => s.id),
    parts: plan.parts.map((p) => p.id),
    pos: unique(plan.lots.map((l) => l.po)),
  };
  return LISTS.filter((other) => other !== list).flatMap((other) => ids[other]);
}

// Each letter upper or lower case by one bit of the mask.
function recase(text: string, mask: number): string {
  return [...text].map((c, i) => ((mask >> (i % 30)) & 1 ? c.toUpperCase() : c.toLowerCase())).join("");
}

function spell(text: string, e: RawEntry): string {
  let s = e.mask === null ? text : recase(text, e.mask);
  if (e.wide) s = s.replace(/ /g, "   ");
  if ((e.pad & 1) !== 0) s = `  ${s}`;
  if ((e.pad & 2) !== 0) s = `${s} `;
  return s;
}

interface Entry {
  // The text the entry was spelled from.
  base: string;
  // The entry as written.
  raw: string;
}

function buildList(plan: Plan, list: ListKey, raws: readonly RawEntry[]): string[] {
  const real = realTexts(plan, list);
  const near = nearMisses(plan, list);
  const cross = crossTexts(plan, list);
  const entries: Entry[] = [];
  for (const e of raws) {
    const earlier = entries.length > 0 ? pick(entries, e.pick) : undefined;
    let entry: Entry;
    if (e.form === "repeat" && earlier !== undefined) {
      entry = e.mask === null ? earlier : { base: earlier.base, raw: spell(earlier.base, e) };
    } else if (e.form === "shared") {
      const text = pick(SHARED_UNKNOWN, e.pick);
      entry = { base: text, raw: text };
    } else if (e.form === "random") {
      entry = { base: e.random, raw: e.random };
    } else if (e.form === "blank") {
      const text = pick(BLANKS, e.pick);
      entry = { base: text, raw: text };
    } else {
      // "real", "near", "cross", and "repeat" with nothing earlier. An empty pool falls back to the near misses.
      const pool = e.form === "near" ? near : e.form === "cross" ? cross : real;
      const base = pool.length > 0 ? pick(pool, e.pick) : pick(near, e.pick);
      entry = { base, raw: spell(base, e) };
    }
    entries.push(entry);
  }
  return entries.map((x) => x.raw);
}

function buildLookup(plan: Plan, raw: RawLookup): LookupIds {
  return {
    builds: buildList(plan, "builds", raw.builds),
    suppliers: buildList(plan, "suppliers", raw.suppliers),
    parts: buildList(plan, "parts", raw.parts),
    pos: buildList(plan, "pos", raw.pos),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The reference reader
// ---------------------------------------------------------------------------------------------------------------

type MatchBy = "build" | "part" | "supplierId" | "supplierName" | "namePrefix" | "poNumber" | "lotId";

// How one entry reads. For a match, `ids` are the plan ids it names, in plan order, and `text` is the plan's own
// spelling of what it matched (an id, a name, the leading words of a name, a PO number or a lot id).
type Reading =
  | { readonly kind: "blank" }
  | { readonly kind: "unknown" }
  | { readonly kind: "match"; readonly by: MatchBy; readonly ids: readonly string[]; readonly text: string };

const UNKNOWN: Reading = { kind: "unknown" };

function match(by: MatchBy, ids: readonly string[], text: string): Reading {
  return { kind: "match", by, ids, text };
}

function read(plan: Plan, list: ListKey, raw: string): Reading {
  const want = canon(raw);
  if (want === "") return { kind: "blank" };
  switch (list) {
    case "builds": {
      const found = plan.builds.filter((b) => canon(b.id) === want);
      return found.length > 0 ? match("build", unique(found.map((b) => b.id)), found[0].id) : UNKNOWN;
    }
    case "parts": {
      const found = plan.parts.filter((p) => canon(p.id) === want);
      return found.length > 0 ? match("part", unique(found.map((p) => p.id)), found[0].id) : UNKNOWN;
    }
    case "suppliers": {
      const byId = plan.suppliers.filter((s) => canon(s.id) === want);
      const byName = plan.suppliers.filter((s) => canon(s.name) === want);
      if (byId.length > 0 || byName.length > 0) {
        const ids = plan.suppliers.filter((s) => byId.includes(s) || byName.includes(s)).map((s) => s.id);
        return byId.length > 0 ? match("supplierId", ids, byId[0].id) : match("supplierName", ids, byName[0].name);
      }
      const led = plan.suppliers.filter((s) => leadsName(want, s.name));
      if (led.length === 0) return UNKNOWN;
      const leading = words(led[0].name).slice(0, want.split(" ").length).join(" ");
      return match("namePrefix", led.map((s) => s.id), leading);
    }
    case "pos": {
      const byNumber = plan.lots.find((l) => canon(l.po) === want);
      if (byNumber !== undefined) return match("poNumber", [byNumber.po], byNumber.po);
      const byLot = plan.lots.find((l) => canon(l.id) === want);
      return byLot !== undefined ? match("lotId", [byLot.po], byLot.id) : UNKNOWN;
    }
  }
}

interface Expected {
  result: FilteredLookup;
  // The reading of each entry read, in the order of its list.
  readings: Record<ListKey, Reading[]>;
}

function expectedLookup(plan: Plan, lookup: LookupIds): Expected {
  const result: FilteredLookup = { builds: [], suppliers: [], parts: [], pos: [], notInPlan: [] };
  const readings: Record<ListKey, Reading[]> = { builds: [], suppliers: [], parts: [], pos: [] };
  for (const list of LISTS) {
    for (const raw of lookup[list].slice(0, LIMITS[list])) {
      const reading = read(plan, list, raw);
      readings[list].push(reading);
      if (reading.kind === "unknown" && !result.notInPlan.includes(raw)) result.notInPlan.push(raw);
      if (reading.kind !== "match") continue;
      for (const id of reading.ids) {
        if (!result[list].includes(id) && result[list].length < LIMITS[list]) result[list].push(id);
      }
    }
  }
  return { result, readings };
}

// The plan's ids for each list: build, supplier and part ids, and PO numbers.
function planIds(plan: Plan): Record<ListKey, Set<string>> {
  return {
    builds: new Set(plan.builds.map((b) => b.id)),
    suppliers: new Set(plan.suppliers.map((s) => s.id)),
    parts: new Set(plan.parts.map((p) => p.id)),
    pos: new Set(plan.lots.map((l) => l.po)),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Case counts
// ---------------------------------------------------------------------------------------------------------------

// The kinds of entry counted across the runs: matches by each rule (MatchBy), the special cases noted in countCases,
// matches spelled in another letter case or with extra spaces, matches that add no new id, unknown entries, unknown
// entries seen before in the same run, and blanks.
type CaseName =
  | MatchBy
  | "prefixOfMany"
  | "nameOverPrefix"
  | "caseVariant"
  | "extraSpaces"
  | "keptRepeat"
  | "unknown"
  | "partWord"
  | "unknownRepeat"
  | "blank";

function noCases(): Record<CaseName, number> {
  return {
    build: 0,
    part: 0,
    supplierId: 0,
    supplierName: 0,
    namePrefix: 0,
    poNumber: 0,
    lotId: 0,
    prefixOfMany: 0,
    nameOverPrefix: 0,
    caseVariant: 0,
    extraSpaces: 0,
    keptRepeat: 0,
    unknown: 0,
    partWord: 0,
    unknownRepeat: 0,
    blank: 0,
  };
}

function countCases(
  plan: Plan,
  lookup: LookupIds,
  readings: Record<ListKey, Reading[]>,
  cases: Record<CaseName, number>,
): void {
  const unknownSeen = new Set<string>();
  for (const list of LISTS) {
    const kept = new Set<string>();
    readings[list].forEach((r, i) => {
      const raw = lookup[list][i];
      if (r.kind === "blank") {
        cases.blank += 1;
        return;
      }
      if (r.kind === "unknown") {
        cases.unknown += 1;
        // The start of a supplier's name that stops inside a word ("Kes"), which names nothing.
        if (list === "suppliers" && plan.suppliers.some((s) => canon(s.name).startsWith(canon(raw)))) {
          cases.partWord += 1;
        }
        if (unknownSeen.has(raw)) cases.unknownRepeat += 1;
        unknownSeen.add(raw);
        return;
      }
      cases[r.by] += 1;
      // Leading words that name two or more suppliers.
      if (r.by === "namePrefix" && r.ids.length >= 2) cases.prefixOfMany += 1;
      // A whole name that is also the leading words of another supplier's name: only the whole name counts.
      if (r.by === "supplierName" && plan.suppliers.some((s) => leadsName(canon(raw), s.name))) {
        cases.nameOverPrefix += 1;
      }
      const collapsed = words(raw).join(" ");
      if (collapsed !== r.text) cases.caseVariant += 1;
      if (collapsed !== raw) cases.extraSpaces += 1;
      if (r.ids.every((id) => kept.has(id))) cases.keptRepeat += 1;
      for (const id of r.ids) kept.add(id);
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The properties
// ---------------------------------------------------------------------------------------------------------------

const arbScenario = fc.record({ plan: arbLookupPlan, raw: arbRawLookup });

describe("Property 16: Lookup ids are filtered against the plan", () => {
  it("reads at most 8 builds, 5 suppliers, 8 parts and 8 POs, the schema's limits", () => {
    expect(LOOKUP_LIMITS).toEqual(LIMITS);
  });

  it("keeps exactly the plan's ids, in the order asked, and lists every other entry as not in the plan", () => {
    const cases = noCases();

    fc.assert(
      fc.property(arbScenario, ({ plan, raw }) => {
        const lookup = buildLookup(plan, raw);
        const actual = filterLookup(plan, lookup);
        const { result: expected, readings } = expectedLookup(plan, lookup);
        expect(actual).toStrictEqual(expected);

        const ids = planIds(plan);
        for (const list of LISTS) {
          const kept = actual[list];
          // Each kept id is the plan's own id, once each, and no list grows past its limit.
          for (const id of kept) expect(ids[list].has(id)).toBe(true);
          expect(new Set(kept).size).toBe(kept.length);
          expect(kept.length).toBeLessThanOrEqual(LIMITS[list]);
          // The kept ids are exactly the ids the entries name.
          const named = readings[list].flatMap((r) => (r.kind === "match" ? r.ids : []));
          expect(new Set(kept)).toEqual(new Set(named));
          // Every entry that names nothing and isn't blank is listed as written.
          readings[list].forEach((r, i) => {
            if (r.kind === "unknown") expect(actual.notInPlan).toContain(lookup[list][i]);
          });
        }

        // Each not-in-plan entry is listed once, is an entry as written, isn't blank, and named nothing in a list
        // it was asked in.
        expect(new Set(actual.notInPlan).size).toBe(actual.notInPlan.length);
        for (const entry of actual.notInPlan) {
          expect(canon(entry)).not.toBe("");
          const askedIn = LISTS.filter((list) => lookup[list].includes(entry));
          expect(askedIn.some((list) => read(plan, list, entry).kind === "unknown")).toBe(true);
        }

        countCases(plan, lookup, readings, cases);
      }),
      { numRuns: NUM_RUNS },
    );

    // Not a rule for every run: across the runs, each kind of entry came up, so each branch of the rules was
    // tested. The comment on each line gives the entries counted over eight sets of 500 runs; the floors sit well
    // below them.
    expect(cases.build).toBeGreaterThan(NUM_RUNS); // 1,176 to 1,322
    expect(cases.part).toBeGreaterThan(NUM_RUNS); // 1,156 to 1,318
    expect(cases.supplierId).toBeGreaterThan(NUM_RUNS / 5); // 217 to 255
    expect(cases.supplierName).toBeGreaterThan(NUM_RUNS / 5); // 239 to 273
    expect(cases.namePrefix).toBeGreaterThan(NUM_RUNS / 5); // 230 to 277
    expect(cases.prefixOfMany).toBeGreaterThan(NUM_RUNS / 20); // 86 to 129
    expect(cases.nameOverPrefix).toBeGreaterThan(NUM_RUNS / 50); // 35 to 52
    expect(cases.poNumber).toBeGreaterThan(NUM_RUNS / 2); // 743 to 886
    expect(cases.lotId).toBeGreaterThan(NUM_RUNS / 5); // 183 to 244
    expect(cases.caseVariant).toBeGreaterThan(NUM_RUNS); // 1,330 to 1,477
    expect(cases.extraSpaces).toBeGreaterThan(NUM_RUNS); // 1,829 to 1,918
    expect(cases.keptRepeat).toBeGreaterThan(NUM_RUNS); // 1,694 to 1,835
    expect(cases.unknown).toBeGreaterThan(NUM_RUNS * 2); // 2,175 to 2,342
    expect(cases.partWord).toBeGreaterThan(NUM_RUNS / 100); // 28 to 39, over three sets
    expect(cases.unknownRepeat).toBeGreaterThan(NUM_RUNS / 10); // 146 to 187
    expect(cases.blank).toBeGreaterThan(NUM_RUNS / 5); // 392 to 474
  });

  it("returns only the plan's ids and the entries as written", () => {
    fc.assert(
      fc.property(arbScenario, ({ plan, raw }) => {
        const lookup = buildLookup(plan, raw);
        const actual = filterLookup(plan, lookup);
        const ids = planIds(plan);
        const inputs = new Set(LISTS.flatMap((list) => lookup[list]));
        for (const list of LISTS) for (const id of actual[list]) expect(ids[list].has(id)).toBe(true);
        for (const entry of actual.notInPlan) expect(inputs.has(entry)).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("gives the same answer every time and changes neither input", () => {
    fc.assert(
      fc.property(arbScenario, ({ plan, raw }) => {
        const lookup = buildLookup(plan, raw);
        const planBefore = structuredClone(plan);
        const lookupBefore = structuredClone(lookup);

        const first = filterLookup(plan, lookup);
        expect(filterLookup(plan, lookup)).toStrictEqual(first);
        expect(filterLookup(structuredClone(plan), structuredClone(lookup))).toStrictEqual(first);

        expect(plan).toStrictEqual(planBefore);
        expect(lookup).toStrictEqual(lookupBefore);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
