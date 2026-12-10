// Feature: clear-to-build, Property 18: The Fact_Checker accepts facts and catches anything else
//
// Validates: Requirements 10.2
//
// The generators draw a facts object like the ones src/ai/facts.ts builds: 1 to 12 numbers from 2 to 100,000, 1 to
// 12 dates within 120 days of an as-of date from 2020 to 2035 (the as-of date is always one of the dates), and 1 to 8
// ids shaped like the app's ("PO-4471", "PO-4471.1", "VNL-2071", "OPT-SR8", "AMS-H1", "PDU-3P") or partner and
// supplier names. A text is "Plan", then segments of a separator and a piece, then " as planned." The pieces are
// facts numbers (with and without thousands commas), facts dates in a random supported form (with the right weekday
// when one is shown), known ids in random case, letter-joined tokens ("400G", "x86") and the always-allowed pieces
// (0, 1, "00:00" and a list marker at the start of a line).
//
// Where the checker reads a piece specially, the generators are shaped to avoid it:
//
// - Every separator holds a plain word ("and", "then", "with"). Without one, a number right after a date is read as
//   its year ("Dec 17, 2026"), a number right after "17 Dec" as the day of the month ("Dec 56"), and a period right
//   after "17 Dec" as part of the date. The text ends in " as planned." for the same reason.
// - The text starts with a word, and the separator with a line break ends in a word, so no generated number starts a
//   line, where "2." would be a list marker. The list-marker piece makes markers on purpose.
// - May dates are never written in lower case, because "may" in lower case is the verb.
// - Letter-joined tokens are never ordinals such as "17th", which the checker keeps as day numbers.
// - The names hold no month or weekday name, which would hide part of a date when the ids are set aside.
// - Facts dates are within 120 days of the as-of date and invented dates within 163 days, so a date written without
//   a year resolves to the intended one: the same month and day in the year before or after is at least 202 days
//   from the as-of date.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkText, factsFrom, type Facts } from "../../src/ai/fact-check";
import { addDays, isIsoDate, toDay, toIso, weekday } from "../../src/engine/dates";
import type { IsoDate } from "../../src/engine/dates";
import { formatQty } from "../../src/text/format";

const NUM_RUNS = 500;

const FIRST_AS_OF = toDay("2020-01-01");
const LAST_AS_OF = toDay("2035-12-31");

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

// Each separator starts with a space or punctuation, holds a plain word, and ends with a space.
const SEPARATORS = [
  " and ",
  " then ",
  ", then ",
  " for ",
  " to ",
  " on ",
  "; so ",
  " (with ",
  ") and ",
  ", and\nthen ",
] as const;
const separator = fc.constantFrom(...SEPARATORS);

const UPPER = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
const LETTERS = [...UPPER, ..."abcdefghijklmnopqrstuvwxyz"];
const DIGITS = [..."0123456789"];

function chars(alphabet: readonly string[], minLength: number, maxLength: number): fc.Arbitrary<string> {
  return fc.string({ unit: fc.constantFrom(...alphabet), minLength, maxLength });
}

function pick<T>(list: readonly T[], index: number): T {
  return list[index % list.length];
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

// ---------------------------------------------------------------------------------------------------------------
// Ids and letter-joined tokens
// ---------------------------------------------------------------------------------------------------------------

const NAMES = [
  "Lowmoor Systems",
  "Venlo",
  "Kestrand Power",
  "Basalt Integration",
  "Reno",
  "Calder Metals",
  "Northwind Optics",
  "Los Angeles",
];

const arbId: fc.Arbitrary<string> = fc.oneof(
  // POs and split lots: "PO-4471", "PO-4471.1".
  fc
    .tuple(chars(DIGITS, 4, 4), fc.option(fc.integer({ min: 1, max: 9 }), { nil: undefined }))
    .map(([n, lot]) => (lot === undefined ? `PO-${n}` : `PO-${n}.${lot}`)),
  // Builds: "VNL-2071", "RNO-1044".
  fc.tuple(chars(UPPER, 2, 4), chars(DIGITS, 3, 4)).map(([a, n]) => `${a}-${n}`),
  // Parts and sites: "OPT-SR8", "AMS-H1".
  fc.tuple(chars(UPPER, 3, 3), chars(UPPER, 1, 2), chars(DIGITS, 1, 2)).map(([a, b, n]) => `${a}-${b}${n}`),
  // Parts with the digit first: "PDU-3P".
  fc.tuple(chars(UPPER, 3, 3), chars(DIGITS, 1, 1), chars(UPPER, 1, 1)).map(([a, n, b]) => `${a}-${n}${b}`),
  fc.constantFrom(...NAMES),
);

// "400G", "48U", "3m", "x86", "H100". Never an ordinal (see the top of this file).
const ORDINAL_TOKEN = /^\d+(?:st|nd|rd|th)$/i;
const letterJoined: fc.Arbitrary<string> = fc
  .oneof(
    fc.tuple(chars(DIGITS, 1, 4), chars(LETTERS, 1, 3)).map(([n, a]) => n + a),
    fc.tuple(chars(LETTERS, 1, 3), chars(DIGITS, 1, 4)).map(([a, n]) => a + n),
  )
  .filter((token) => !ORDINAL_TOKEN.test(token));

type IdCase = { mode: "as-is" | "upper" | "lower" | "mixed"; mask: number };
const idCase: fc.Arbitrary<IdCase> = fc.record({
  mode: fc.constantFrom<IdCase["mode"]>("as-is", "upper", "lower", "mixed"),
  mask: fc.nat(),
});

function inIdCase(id: string, c: IdCase): string {
  switch (c.mode) {
    case "as-is":
      return id;
    case "upper":
      return id.toUpperCase();
    case "lower":
      return id.toLowerCase();
    case "mixed":
      return [...id].map((ch, i) => (((c.mask >> (i % 30)) & 1) === 1 ? ch.toUpperCase() : ch.toLowerCase())).join("");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------------------------------------------

type DateForm = "monthDay" | "dayMonth" | "short" | "long" | "iso" | "slash";

// How a date is written. `fullMonth`, `ordinal` and `of` apply to the month-name forms, `pad` to "12/17", and
// `year` to every form but ISO, which always has one.
interface DateStyle {
  form: DateForm;
  fullMonth: boolean;
  ordinal: boolean;
  of: boolean;
  year: "none" | "comma" | "space";
  pad: boolean;
  letterCase: "as-is" | "upper" | "lower";
}

const dateStyle: fc.Arbitrary<DateStyle> = fc.record({
  form: fc.constantFrom<DateForm>("monthDay", "dayMonth", "short", "long", "iso", "slash"),
  fullMonth: fc.boolean(),
  ordinal: fc.boolean(),
  of: fc.boolean(),
  year: fc.constantFrom<DateStyle["year"]>("none", "comma", "space"),
  pad: fc.boolean(),
  letterCase: fc.constantFrom<DateStyle["letterCase"]>("as-is", "upper", "lower"),
});

interface DateParts {
  year: number;
  month: number;
  day: number;
  /** The weekday to write in the "short" and "long" forms, 0 = Sunday. */
  weekday: number;
}

function partsOf(d: IsoDate): DateParts {
  return { year: Number(d.slice(0, 4)), month: Number(d.slice(5, 7)), day: Number(d.slice(8, 10)), weekday: weekday(d) };
}

function ordinalSuffix(day: number): string {
  if (day % 100 >= 11 && day % 100 <= 13) return "th";
  return ["th", "st", "nd", "rd"][day % 10] ?? "th";
}

// "Dec 17", "17th of December, 2026", "Thu Dec 17", "Thursday, December 17", "2026-12-17", "12/17/2026" ...
function renderDate(p: DateParts, style: DateStyle): string {
  const monthName = MONTHS[p.month - 1];
  const month = style.fullMonth ? monthName : monthName.slice(0, 3);
  const day = style.ordinal ? `${p.day}${ordinalSuffix(p.day)}` : String(p.day);
  const year = style.year === "none" ? "" : style.year === "comma" ? `, ${p.year}` : ` ${p.year}`;
  let text: string;
  switch (style.form) {
    case "monthDay":
      text = `${month} ${day}${year}`;
      break;
    case "dayMonth":
      text = `${day} ${style.ordinal && style.of ? "of " : ""}${month}${year}`;
      break;
    case "short":
      text = `${WEEKDAYS[p.weekday].slice(0, 3)} ${monthName.slice(0, 3)} ${day}${year}`;
      break;
    case "long":
      text = `${WEEKDAYS[p.weekday]}, ${monthName} ${day}${year}`;
      break;
    case "iso":
      text = `${pad(p.year, 4)}-${pad(p.month, 2)}-${pad(p.day, 2)}`;
      break;
    case "slash": {
      const m = style.pad ? pad(p.month, 2) : String(p.month);
      const dd = style.pad ? pad(p.day, 2) : String(p.day);
      text = `${m}/${dd}${style.year === "none" ? "" : `/${p.year}`}`;
      break;
    }
  }
  if (style.letterCase === "upper") return text.toUpperCase();
  // "may" in lower case is the verb (see the top of this file).
  if (style.letterCase === "lower" && p.month !== 5) return text.toLowerCase();
  return text;
}

function renderIso(d: IsoDate, style: DateStyle): string {
  return renderDate(partsOf(d), style);
}

// ---------------------------------------------------------------------------------------------------------------
// Facts and texts
// ---------------------------------------------------------------------------------------------------------------

// A facts object, with its numbers, dates and ids as lists so a piece can pick one by index.
interface World {
  facts: Facts;
  numbers: number[];
  dates: IsoDate[];
  ids: string[];
}

const arbWorld: fc.Arbitrary<World> = fc
  .record({
    asOfDay: fc.integer({ min: FIRST_AS_OF, max: LAST_AS_OF }),
    numbers: fc.uniqueArray(fc.integer({ min: 2, max: 100_000 }), { minLength: 1, maxLength: 12 }),
    offsets: fc.uniqueArray(fc.integer({ min: -120, max: 120 }), { minLength: 1, maxLength: 12 }),
    ids: fc.uniqueArray(arbId, { minLength: 1, maxLength: 8 }),
  })
  .map(({ asOfDay, numbers, offsets, ids }) => {
    const asOf = toIso(asOfDay);
    const dates = [...new Set([asOf, ...offsets.map((o) => addDays(asOf, o))])];
    return { facts: { numbers: new Set(numbers), dates: new Set(dates), ids, asOf }, numbers, dates, ids };
  });

type Piece =
  | { kind: "number"; index: number; commas: boolean }
  | { kind: "date"; index: number; style: DateStyle }
  | { kind: "id"; index: number; letterCase: IdCase }
  | { kind: "token"; token: string }
  | { kind: "allowed"; which: "0" | "1" | "00:00" | "marker"; marker: number; close: "." | ")" };

const idPiece: fc.Arbitrary<Piece> = fc.record({ kind: fc.constant("id"), index: fc.nat(), letterCase: idCase });
const tokenPiece: fc.Arbitrary<Piece> = fc.record({ kind: fc.constant("token"), token: letterJoined });

const factPiece: fc.Arbitrary<Piece> = fc.oneof(
  fc.record({ kind: fc.constant("number"), index: fc.nat(), commas: fc.boolean() }),
  fc.record({ kind: fc.constant("date"), index: fc.nat(), style: dateStyle }),
  idPiece,
  tokenPiece,
  fc.record({
    kind: fc.constant("allowed"),
    which: fc.constantFrom<"0" | "1" | "00:00" | "marker">("0", "1", "00:00", "marker"),
    marker: fc.integer({ min: 1, max: 99 }),
    close: fc.constantFrom<"." | ")">(".", ")"),
  }),
);

function renderPiece(world: World, piece: Piece): string {
  switch (piece.kind) {
    case "number": {
      const n = pick(world.numbers, piece.index);
      return piece.commas ? formatQty(n) : String(n);
    }
    case "date":
      return renderIso(pick(world.dates, piece.index), piece.style);
    case "id":
      return inIdCase(pick(world.ids, piece.index), piece.letterCase);
    case "token":
      return piece.token;
    case "allowed":
      // A list marker starts its own line and is followed by a space, as in "2. Put VNL-2072 first in line".
      return piece.which === "marker" ? `\n${piece.marker}${piece.close} ship` : piece.which;
  }
}

// A separator and the piece after it. `bad` marks an invented number or date.
interface Segment {
  sep: string;
  text: string;
  bad: boolean;
}

interface SegmentSpec {
  sep: string;
  piece: Piece;
}

const factSegments: fc.Arbitrary<SegmentSpec[]> = fc.array(fc.record({ sep: separator, piece: factPiece }), {
  minLength: 1,
  maxLength: 12,
});

function renderSegments(world: World, specs: readonly SegmentSpec[]): Segment[] {
  return specs.map(({ sep, piece }) => ({ sep, text: renderPiece(world, piece), bad: false }));
}

function join(segments: readonly Segment[]): string {
  return `Plan${segments.map((s) => s.sep + s.text).join("")} as planned.`;
}

// The segments with one more at position `at` (wrapped to the list), so the text around it is unchanged.
function insert(segments: readonly Segment[], at: number, segment: Segment): Segment[] {
  const i = at % (segments.length + 1);
  return [...segments.slice(0, i), segment, ...segments.slice(i)];
}

// ---------------------------------------------------------------------------------------------------------------
// Invented numbers and dates
// ---------------------------------------------------------------------------------------------------------------

// Any number from 2 to 1,000,000, or a near miss of a facts number, moved up until it isn't a fact.
interface BadNumber {
  value: number;
  near: boolean;
  index: number;
  delta: number;
  commas: boolean;
}

const badNumber: fc.Arbitrary<BadNumber> = fc.record({
  value: fc.integer({ min: 2, max: 1_000_000 }),
  near: fc.boolean(),
  index: fc.nat(),
  delta: fc.integer({ min: -10, max: 10 }),
  commas: fc.boolean(),
});

function renderBadNumber(world: World, spec: BadNumber): string {
  let n = spec.near ? pick(world.numbers, spec.index) + spec.delta : spec.value;
  if (n < 2) n = 2; // 0 and 1 are always allowed.
  while (world.facts.numbers.has(n)) n += 1;
  return spec.commas ? formatQty(n) : String(n);
}

// A real date that isn't a fact, a facts date written with a weekday it doesn't fall on, or a day the month never
// has ("Feb 30", "4/31").
type BadDate =
  | { kind: "unknown"; offset: number; style: DateStyle }
  | { kind: "wrong-weekday"; index: number; shift: number; long: boolean; style: DateStyle }
  | { kind: "impossible"; which: number; style: DateStyle };

const IMPOSSIBLE: ReadonlyArray<readonly [number, number]> = [
  [2, 30],
  [2, 31],
  [4, 31],
  [6, 31],
  [9, 31],
  [11, 31],
];

const badDate: fc.Arbitrary<BadDate> = fc.oneof(
  fc.record({ kind: fc.constant("unknown"), offset: fc.integer({ min: -150, max: 150 }), style: dateStyle }),
  fc.record({
    kind: fc.constant("wrong-weekday"),
    index: fc.nat(),
    shift: fc.integer({ min: 1, max: 6 }),
    long: fc.boolean(),
    style: dateStyle,
  }),
  fc.record({ kind: fc.constant("impossible"), which: fc.nat(), style: dateStyle }),
);

function renderBadDate(world: World, spec: BadDate): string {
  const { facts } = world;
  switch (spec.kind) {
    case "unknown": {
      // At most 13 steps, so the date stays within 163 days of the as-of date.
      let d = addDays(facts.asOf, spec.offset);
      while (facts.dates.has(d)) d = addDays(d, 1);
      return renderIso(d, spec.style);
    }
    case "wrong-weekday": {
      const d = pick(world.dates, spec.index);
      const style: DateStyle = { ...spec.style, form: spec.long ? "long" : "short" };
      return renderDate({ ...partsOf(d), weekday: (weekday(d) + spec.shift) % 7 }, style);
    }
    case "impossible": {
      const [month, day] = pick(IMPOSSIBLE, spec.which);
      // Such a date has no weekday, so the weekday forms are written as "Feb 30".
      const form = spec.style.form === "short" || spec.style.form === "long" ? "monthDay" : spec.style.form;
      return renderDate({ year: Number(facts.asOf.slice(0, 4)), month, day, weekday: 0 }, { ...spec.style, form });
    }
  }
}

type BadValue = { kind: "number"; spec: BadNumber } | { kind: "date"; spec: BadDate };

const badValue: fc.Arbitrary<BadValue> = fc.oneof(
  badNumber.map((spec): BadValue => ({ kind: "number", spec })),
  badDate.map((spec): BadValue => ({ kind: "date", spec })),
);

function renderBad(world: World, value: BadValue): string {
  return value.kind === "number" ? renderBadNumber(world, value.spec) : renderBadDate(world, value.spec);
}

// ---------------------------------------------------------------------------------------------------------------
// Nested objects for factsFrom
// ---------------------------------------------------------------------------------------------------------------

const FIRST_YEAR_DAY = toDay("1900-01-01");
const LAST_YEAR_DAY = toDay("2099-12-31");

const leaf: fc.Arbitrary<unknown> = fc.oneof(
  fc.integer({ min: -1_000_000, max: 1_000_000 }),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.integer({ min: FIRST_YEAR_DAY, max: LAST_YEAR_DAY }).map(toIso),
  fc.string({ maxLength: 20 }),
  fc.boolean(),
  fc.constant(null),
);

const nested: fc.Arbitrary<unknown> = fc.letrec<{ node: unknown }>((tie) => ({
  node: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    leaf,
    fc.array(tie("node"), { maxLength: 4 }),
    fc.dictionary(fc.string({ maxLength: 6 }), tie("node"), { maxKeys: 4 }),
  ),
})).node;

// Every number and every ISO date string in `value`, walked the way JSON is: array items and own property values.
function leaves(value: unknown, numbers: number[], dates: string[]): void {
  if (typeof value === "number") numbers.push(value);
  else if (typeof value === "string") {
    if (isIsoDate(value)) dates.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) leaves(item, numbers, dates);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) leaves(item, numbers, dates);
  }
}

function copyFacts(facts: Facts): Facts {
  return { numbers: new Set(facts.numbers), dates: new Set(facts.dates), ids: [...facts.ids], asOf: facts.asOf };
}

// ---------------------------------------------------------------------------------------------------------------
// The property
// ---------------------------------------------------------------------------------------------------------------

describe("Property 18: The Fact_Checker accepts facts and catches anything else", () => {
  it("passes text made only of facts numbers and dates, known ids, letter-joined tokens and allowed pieces", () => {
    fc.assert(
      fc.property(arbWorld, factSegments, (world, specs) => {
        expect(checkText(join(renderSegments(world, specs)), world.facts)).toEqual({ ok: true });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("fails text with an invented number and lists it as written", () => {
    fc.assert(
      fc.property(arbWorld, factSegments, separator, badNumber, fc.nat(), (world, specs, sep, spec, at) => {
        const base = renderSegments(world, specs);
        const written = renderBadNumber(world, spec);
        expect(checkText(join(base), world.facts)).toEqual({ ok: true });
        expect(checkText(join(insert(base, at, { sep, text: written, bad: true })), world.facts)).toEqual({
          ok: false,
          unmatched: [written],
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("fails text with an invented date and lists it as written", () => {
    fc.assert(
      fc.property(arbWorld, factSegments, separator, badDate, fc.nat(), (world, specs, sep, spec, at) => {
        const base = renderSegments(world, specs);
        const written = renderBadDate(world, spec);
        expect(checkText(join(base), world.facts)).toEqual({ ok: true });
        expect(checkText(join(insert(base, at, { sep, text: written, bad: true })), world.facts)).toEqual({
          ok: false,
          unmatched: [written],
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("keeps passing when more known ids or letter-joined tokens are added", () => {
    const extra = fc.array(fc.record({ sep: separator, piece: fc.oneof(idPiece, tokenPiece), at: fc.nat() }), {
      minLength: 1,
      maxLength: 6,
    });
    fc.assert(
      fc.property(arbWorld, factSegments, extra, (world, specs, additions) => {
        let segments = renderSegments(world, specs);
        expect(checkText(join(segments), world.facts)).toEqual({ ok: true });
        for (const { sep, piece, at } of additions) {
          segments = insert(segments, at, { sep, text: renderPiece(world, piece), bad: false });
        }
        expect(checkText(join(segments), world.facts)).toEqual({ ok: true });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("gives the same result every time, and lists each unmatched value once, in text order", () => {
    // A few invented values, each inserted one or more times, so repeats are common.
    const insertions = fc.array(fc.record({ sep: separator, which: fc.nat(), at: fc.nat() }), {
      minLength: 1,
      maxLength: 6,
    });
    fc.assert(
      fc.property(
        arbWorld,
        factSegments,
        fc.array(badValue, { minLength: 1, maxLength: 3 }),
        insertions,
        (world, specs, values, places) => {
          const base = renderSegments(world, specs);
          const pool = values.map((v) => renderBad(world, v));
          let segments = base;
          for (const { sep, which, at } of places) {
            segments = insert(segments, at, { sep, text: pick(pool, which), bad: true });
          }
          const text = join(segments);

          const first = checkText(text, world.facts);
          checkText(join(base), world.facts);
          expect(checkText(text, world.facts)).toEqual(first);
          expect(checkText(text, copyFacts(world.facts))).toEqual(first);

          const expected = [...new Set(segments.filter((s) => s.bad).map((s) => s.text))];
          expect(first).toEqual({ ok: false, unmatched: expected });
          if (!first.ok) expect(new Set(first.unmatched).size).toBe(first.unmatched.length);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("factsFrom collects every number and ISO date of a nested object", () => {
    fc.assert(
      fc.property(
        nested,
        fc.integer({ min: FIRST_AS_OF, max: LAST_AS_OF }).map(toIso),
        fc.uniqueArray(arbId, { maxLength: 6 }),
        (obj, asOf, ids) => {
          const numbers: number[] = [];
          const dates: string[] = [];
          leaves(obj, numbers, dates);

          const facts = factsFrom(obj, ids, asOf);
          for (const n of numbers) expect(facts.numbers.has(n)).toBe(true);
          for (const d of dates) expect(facts.dates.has(d)).toBe(true);
          expect(facts.dates.has(asOf)).toBe(true);
          expect(facts.ids).toEqual(ids);
          expect(facts.asOf).toBe(asOf);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
