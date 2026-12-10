// Feature: clear-to-build, Property 13: Number coercion round trips
//
// For any valid change, replacing every number with its decimal string and then running coerceNumbers gives back the
// original change. The same holds for a list of changes and for a whole routing output. Around that round trip, the
// file checks what coerceNumbers must leave alone: strings under every key other than qty, new_qty and racks, and
// strings under those keys that aren't numbers. It also checks that the input is never changed and that coercing
// twice gives the same result as coercing once.
//
// The changes are valid in shape only. They are not checked against a plan, because coercion works on types and the
// plan checks come after it (Property 12). So quantities include zero, negatives and decimals as well as positive
// whole numbers, and the text fields include number-like text ("4471", " 48 ", "1,200") that must stay text.
//
// **Validates: Requirements 7.5**

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CHANGE_TYPES, MAX_CHANGES, MAX_SPLIT_PARTS, MIN_SPLIT_PARTS } from "../../src/engine/changes";
import type { ChangeInput, ChangeType, LotRef, SplitPart } from "../../src/engine/changes";
import { coerceNumbers } from "../../src/engine/validate";
import { arbIsoDate } from "./support/arbitraries";

const NUM_RUNS = 500;

// The keys whose string values coerceNumbers reads as numbers, at any depth.
const NUMERIC_KEYS: ReadonlySet<string> = new Set(["qty", "new_qty", "racks"]);

// Model output comes from JSON.parse, which never makes objects without a prototype.
const PLAIN = { noNullPrototype: true } as const;

// ---------------------------------------------------------------------------------------------------------------
// Numbers and the ways a model writes them
// ---------------------------------------------------------------------------------------------------------------

// Numbers of every kind a model could put in a quantity. -0 is left out because String(-0) is "0", so its text can't
// give it back.
const arbNumber: fc.Arbitrary<number> = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 1, max: 10_000 }) },
  fc.integer({ min: 1000, max: Number.MAX_SAFE_INTEGER }),
  fc.constant(0),
  fc.integer({ min: -10_000, max: -1 }),
  fc
    .tuple(fc.integer({ min: -1_000_000, max: 1_000_000 }), fc.integer({ min: 1, max: 4 }))
    .map(([digits, places]) => digits / 10 ** places),
  fc.double({ noNaN: true, noDefaultInfinity: true }).filter((d) => !Object.is(d, -0)),
);

// "1234567" becomes "1,234,567".
function groupThousands(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+$)/g, ",");
}

const arbPad = fc.oneof({ weight: 3, arbitrary: fc.constant("") }, fc.constantFrom(" ", "  ", "\t", "\n", " \t "));

// The text a model might write for n: its decimal string, the same number in exponent form, or, for a whole number of
// 1,000 or more, its digits with commas between groups of three. Sometimes with spaces around it.
function arbSpelling(n: number): fc.Arbitrary<string> {
  const forms = [String(n), n.toExponential()];
  if (Number.isSafeInteger(n) && n >= 1000) forms.push(groupThousands(n));
  return fc.tuple(arbPad, fc.constantFrom(...forms), arbPad).map(([before, text, after]) => before + text + after);
}

// Number-like text, for fields that must stay text.
const arbNumberText: fc.Arbitrary<string> = arbNumber.chain(arbSpelling);

// Strings that aren't numbers. Under qty, new_qty or racks, coerceNumbers leaves each one as it is, so the schema
// check can name it.
const NOT_NUMBERS = [
  "",
  " ",
  "72 units",
  "abc",
  "1,2",
  "1,20",
  "1,2000",
  ",200",
  "1,,200",
  "12 34",
  "1.2.3",
  "--1",
  "0x10",
  "1_000",
  "e3",
  "1e",
  ".",
  "+",
  "-",
  "NaN",
  "Infinity",
  "1e400",
  "$72",
  "72kg",
  "seventy-two",
];

const arbNotNumber: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom(...NOT_NUMBERS),
  // Text with no digit in it can't be a number.
  fc.string({ maxLength: 12 }).filter((s) => !/\d/.test(s)),
  // A number with a unit after it.
  fc.tuple(arbNumberText, fc.constantFrom(" units", "pcs", " x", "%")).map(([text, unit]) => text + unit),
);

// What a model might put under a numeric key in place of n: text for n, or text that isn't a number.
function arbSpellingOrNot(n: number): fc.Arbitrary<string> {
  return fc.oneof(arbSpelling(n), arbNotNumber);
}

// The same, or n itself.
function arbAnyForm(n: number): fc.Arbitrary<string | number> {
  return fc.oneof(fc.constant(n), arbSpelling(n), arbNotNumber);
}

// ---------------------------------------------------------------------------------------------------------------
// Changes, lists of changes and routing outputs
// ---------------------------------------------------------------------------------------------------------------

const arbDate: fc.Arbitrary<string> = fc.oneof(
  { weight: 4, arbitrary: arbIsoDate({ min: "2025-01-01", max: "2028-12-31" }) },
  fc.constantFrom("2026-12-15", "20261225", "2026-02-30", "12/15/2026"),
  arbNumberText,
);

const arbPo: fc.Arbitrary<string> = fc.oneof(
  fc.integer({ min: 1000, max: 9999 }).map((n) => `PO-${n}`),
  fc.tuple(fc.integer({ min: 1000, max: 9999 }), fc.integer({ min: 1, max: 4 })).map(([n, k]) => `PO-${n}.${k}`),
  arbNumberText,
);

const arbPart: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom("OPT-SR8", "CPU-X1", "DIMM-64", "SSD-7T"),
  arbNumberText,
);

const arbPartner: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom("VNL", "Lowmoor Systems", "Venlo", "Lowmoor Systems (Venlo)"),
  arbNumberText,
);

const arbBuild: fc.Arbitrary<string> = fc.oneof(
  fc.integer({ min: 1000, max: 9999 }).map((n) => `VNL-${n}`),
  arbNumberText,
);

const arbLotRef: fc.Arbitrary<LotRef> = fc.record(
  { po: arbPo, part: arbPart, partner: arbPartner, current_date: arbDate },
  { requiredKeys: ["po"], noNullPrototype: true },
);

const arbSplit: fc.Arbitrary<SplitPart> = fc.record({ qty: arbNumber, date: arbDate }, PLAIN);

const arbSplits = fc.array(arbSplit, { minLength: MIN_SPLIT_PARTS, maxLength: MAX_SPLIT_PARTS });

// A change of each type with the fields that type needs (see the table on ChangeInput).
const arbChangeOfType: Record<ChangeType, fc.Arbitrary<ChangeInput>> = {
  lot_date: fc.record({ type: fc.constant("lot_date"), lot: arbLotRef, new_date: arbDate }, PLAIN),
  lot_split: fc.record({ type: fc.constant("lot_split"), lot: arbLotRef, splits: arbSplits }, PLAIN),
  lot_qty: fc.record({ type: fc.constant("lot_qty"), lot: arbLotRef, new_qty: arbNumber }, PLAIN),
  lot_received: fc.record(
    { type: fc.constant("lot_received"), lot: arbLotRef, qty: arbNumber, date: arbDate },
    PLAIN,
  ),
  new_lot: fc.record(
    {
      type: fc.constant("new_lot"),
      po: arbPo,
      part: arbPart,
      partner: arbPartner,
      qty: arbNumber,
      date: arbDate,
    },
    PLAIN,
  ),
  build_start: fc.record({ type: fc.constant("build_start"), build: arbBuild, new_date: arbDate }, PLAIN),
  build_racks: fc.record({ type: fc.constant("build_racks"), build: arbBuild, racks: arbNumber }, PLAIN),
};

// A change of any type with any mix of fields, as when a model fills in fields its type doesn't use.
const arbLooseChange: fc.Arbitrary<ChangeInput> = fc.record(
  {
    type: fc.constantFrom(...CHANGE_TYPES),
    lot: arbLotRef,
    new_date: arbDate,
    splits: fc.array(arbSplit, { maxLength: MAX_SPLIT_PARTS + 2 }),
    new_qty: arbNumber,
    qty: arbNumber,
    date: arbDate,
    po: arbPo,
    part: arbPart,
    partner: arbPartner,
    build: arbBuild,
    racks: arbNumber,
  },
  { requiredKeys: ["type"], noNullPrototype: true },
);

const arbChange: fc.Arbitrary<ChangeInput> = fc.oneof(
  ...CHANGE_TYPES.map((type) => arbChangeOfType[type]),
  arbLooseChange,
);

const arbChangeList: fc.Arbitrary<ChangeInput[]> = fc.array(arbChange, { maxLength: MAX_CHANGES + 1 });

const arbRouteOutput = fc.record(
  {
    kind: fc.constantFrom("update", "question", "other"),
    changes: fc.array(arbChange, { maxLength: MAX_CHANGES }),
    lookup: fc.record(
      {
        builds: fc.array(arbBuild, { maxLength: 8 }),
        suppliers: fc.array(arbPartner, { maxLength: 5 }),
        parts: fc.array(arbPart, { maxLength: 8 }),
        pos: fc.array(arbPo, { maxLength: 8 }),
      },
      PLAIN,
    ),
    note: fc.oneof(fc.constant("72"), arbNumberText, fc.string({ maxLength: 40 })),
  },
  { requiredKeys: ["kind", "changes"], noNullPrototype: true },
);

// Each of the three things coerceNumbers is given: one change, a list of changes or a whole routing output.
const arbShape: fc.Arbitrary<unknown> = fc.oneof(arbChange, arbChangeList, arbRouteOutput);

// ---------------------------------------------------------------------------------------------------------------
// Values with other keys
// ---------------------------------------------------------------------------------------------------------------

// The other keys in model output, keys close to a numeric key, and random short keys. Never qty, new_qty or racks.
const OTHER_KEYS = [
  "type",
  "lot",
  "po",
  "part",
  "partner",
  "current_date",
  "new_date",
  "date",
  "build",
  "splits",
  "kind",
  "changes",
  "lookup",
  "builds",
  "suppliers",
  "parts",
  "pos",
  "note",
  "quantity",
  "rack",
  "newQty",
];

const arbOtherKey: fc.Arbitrary<string> = fc
  .oneof(fc.constantFrom(...OTHER_KEYS), fc.string({ maxLength: 8 }))
  .filter((key) => !NUMERIC_KEYS.has(key));

const arbLeaf: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom("2026-12-15", "PO-4471", "72"),
  arbNumberText,
  arbNotNumber,
  arbPo,
  arbDate,
  arbNumber,
  fc.boolean(),
  fc.constant(null),
);

// Nested objects and arrays whose keys are never qty, new_qty or racks.
const arbOtherKeysValue: fc.Arbitrary<unknown> = fc.anything({ key: arbOtherKey, values: [arbLeaf], maxDepth: 4 });

// Nested objects and arrays whose keys include qty, new_qty and racks, with number text and other text under them.
const arbAnyKeysValue: fc.Arbitrary<unknown> = fc.anything({
  key: fc.oneof(fc.constantFrom(...NUMERIC_KEYS), arbOtherKey),
  values: [arbLeaf],
  maxDepth: 4,
});

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------

// A copy of `value` in which every number under qty, new_qty or racks is replaced by `replace(n)`.
function replaceNumbers(value: unknown, replace: (n: number) => unknown, key?: string): unknown {
  if (typeof value === "number" && key !== undefined && NUMERIC_KEYS.has(key)) return replace(value);
  if (Array.isArray(value)) return value.map((item: unknown) => replaceNumbers(item, replace));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, replaceNumbers(item, replace, k)]));
  }
  return value;
}

// True when there is a number anywhere in `value`.
function hasNumber(value: unknown): boolean {
  if (typeof value === "number") return true;
  return value !== null && typeof value === "object" && Object.values(value).some(hasNumber);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

// ---------------------------------------------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------------------------------------------

describe("Property 13: Number coercion round trips", () => {
  it("gives back a change of any type after its numbers are written as text", () => {
    fc.assert(
      fc.property(arbChange, fc.gen(), (change, g) => {
        const sent = replaceNumbers(change, (n) => g(arbSpelling, n));
        expect(hasNumber(sent)).toBe(false);
        expect(coerceNumbers(sent)).toStrictEqual(change);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("gives back a whole routing output or a list of changes after their numbers are written as text", () => {
    fc.assert(
      fc.property(fc.oneof(arbRouteOutput, arbChangeList), fc.gen(), (original, g) => {
        const sent = replaceNumbers(original, (n) => g(arbSpelling, n));
        expect(hasNumber(sent)).toBe(false);
        expect(coerceNumbers(sent)).toStrictEqual(original);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("never changes strings under other keys", () => {
    fc.assert(
      fc.property(arbOtherKeysValue, (value) => {
        expect(coerceNumbers(value)).toStrictEqual(value);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("leaves strings that aren't numbers under qty, new_qty and racks as they are", () => {
    fc.assert(
      fc.property(arbShape, fc.gen(), (shape, g) => {
        const sent = replaceNumbers(shape, () => g(() => arbNotNumber));
        expect(coerceNumbers(sent)).toStrictEqual(sent);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("does not change its input", () => {
    fc.assert(
      fc.property(arbShape, fc.gen(), (shape, g) => {
        const sent = deepFreeze(replaceNumbers(shape, (n) => g(arbSpellingOrNot, n)));
        const before = structuredClone(sent);
        const out = coerceNumbers(sent);
        expect(sent).toStrictEqual(before);
        expect(out).not.toBe(sent);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("gives the same result when run twice", () => {
    fc.assert(
      fc.property(fc.oneof(arbShape, arbAnyKeysValue), fc.gen(), (shape, g) => {
        const sent = replaceNumbers(shape, (n) => g(arbAnyForm, n));
        const once = coerceNumbers(sent);
        expect(coerceNumbers(once)).toStrictEqual(once);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
