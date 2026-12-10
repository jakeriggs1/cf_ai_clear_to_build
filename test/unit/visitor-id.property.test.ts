// Feature: clear-to-build, Property 11: Visitor ids are validated exactly
//
// For any randomUUID() value, the validator accepts it. For any string that differs from the v4 UUID shape in length,
// in a non-hex character, in the version nibble, in the variant nibble or in letter case, the validator rejects it.
//
// **Validates: Requirements 1.4**

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isVisitorId } from "../../src/shared/visitor-id";

const NUM_RUNS = 1000;

const HEX_DIGITS = "0123456789abcdef".split("");
const HYPHEN_AT: readonly number[] = [8, 13, 18, 23];
const VERSION_AT = 14;
const VARIANT_AT = 19;
const HEX_AT: readonly number[] = Array.from({ length: 36 }, (_, i) => i).filter((i) => !HYPHEN_AT.includes(i));

// The reference check, written without a regex: walk the 36 characters and check each against its slot.
function isLowerHex(c: string): boolean {
  return (c >= "0" && c <= "9") || (c >= "a" && c <= "f");
}

function referenceIsVisitorId(value: unknown): boolean {
  if (typeof value !== "string" || value.length !== 36) {
    return false;
  }
  for (let i = 0; i < 36; i++) {
    const c = value[i];
    if (HYPHEN_AT.includes(i)) {
      if (c !== "-") return false;
    } else if (i === VERSION_AT) {
      if (c !== "4") return false;
    } else if (i === VARIANT_AT) {
      if (c !== "8" && c !== "9" && c !== "a" && c !== "b") return false;
    } else if (!isLowerHex(c)) {
      return false;
    }
  }
  return true;
}

function replaceAt(s: string, index: number, replacement: string): string {
  return s.slice(0, index) + replacement + s.slice(index + 1);
}

function insertAt(s: string, index: number, inserted: string): string {
  return s.slice(0, index) + inserted + s.slice(index);
}

// Generators.

const hexChar = fc.constantFrom(...HEX_DIGITS);
const variantChar = fc.constantFrom("8", "9", "a", "b");

function hexString(length: number): fc.Arbitrary<string> {
  return fc.string({ unit: hexChar, minLength: length, maxLength: length });
}

// A valid id built slot by slot, independent of fast-check's own uuid generator.
const builtId = fc
  .tuple(hexString(8), hexString(4), hexString(3), variantChar, hexString(3), hexString(12))
  .map(([a, b, c, variant, d, e]) => `${a}-${b}-4${c}-${variant}${d}-${e}`);

const fcUuidV4 = fc.uuid({ version: 4 }).map((s) => s.toLowerCase());

const validId = fc.oneof(builtId, fcUuidV4);

const PUNCTUATION = "-_.:;,!?/\\{}[]()<>+*=#$%&@~`'\"|^\u0000\u007f".split("");
const WHITESPACE = [
  " ",
  "\t",
  "\n",
  "\r",
  "\v",
  "\f",
  "\u00a0",
  "\u1680",
  "\u2000",
  "\u2003",
  "\u200a",
  "\u200b",
  "\u2028",
  "\u2029",
  "\u202f",
  "\u205f",
  "\u3000",
  "\ufeff",
];
// Non-ASCII characters that look like hex digits or letters: fullwidth digits and letters, Arabic-Indic digits,
// Cyrillic a, e and c, the Kelvin sign and accented letters.
const LOOKALIKES = [
  "\uff10",
  "\uff19",
  "\uff41",
  "\uff46",
  "\u0660",
  "\u0669",
  "\u0430",
  "\u0435",
  "\u0441",
  "\u212a",
  "\u00e1",
  "\u00e9",
  "\u00df",
];

// One UTF-16 code unit that is not a lowercase hex digit, so replacing a hex digit with it keeps the length at 36.
const nonHexChar = fc.oneof(
  fc.constantFrom(..."ghijklmnopqrstuvwxyz".split("")),
  fc.constantFrom(..."GHIJKLMNOPQRSTUVWXYZ".split("")),
  fc.constantFrom(...PUNCTUATION),
  fc.constantFrom(...WHITESPACE),
  fc.constantFrom(...LOOKALIKES),
  fc.integer({ min: 0x80, max: 0xffff }).map((code) => String.fromCharCode(code)),
);

const anyChar = fc.oneof(
  hexChar,
  fc.constant("-"),
  nonHexChar,
  fc.string({ unit: "grapheme", minLength: 1, maxLength: 1 }),
);

// Characters a near-miss id is made of.
const NEAR_CHARS = [...HEX_DIGITS, ..."ABCDEF".split(""), "-", "g", "G", " ", "_", "\u2010", "\uff10"];
const nearChar = fc.constantFrom(...NEAR_CHARS);

function slotChar(index: number): fc.Arbitrary<string> {
  if (HYPHEN_AT.includes(index)) return fc.constant("-");
  if (index === VERSION_AT) return fc.constant("4");
  if (index === VARIANT_AT) return variantChar;
  return hexChar;
}

// A 36-character string where each slot usually holds a right character and sometimes a near-miss, so a good share
// of the values are valid and the rest are wrong in one or a few slots.
const nearUuid = fc
  .tuple(
    ...Array.from({ length: 36 }, (_, i) =>
      fc.oneof({ arbitrary: slotChar(i), weight: 40 }, { arbitrary: nearChar, weight: 1 }),
    ),
  )
  .map((chars) => chars.join(""));

const editedNearUuid = fc
  .tuple(nearUuid, fc.nat({ max: 36 }), fc.constantFrom("insert", "delete"), nearChar)
  .map(([s, index, edit, c]) =>
    edit === "insert" ? insertAt(s, index, c) : s.slice(0, Math.min(index, 35)) + s.slice(Math.min(index, 35) + 1),
  );

const anyInput: fc.Arbitrary<unknown> = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.string({ unit: "binary", maxLength: 40 }),
  fc.string({ unit: "grapheme", maxLength: 40 }),
  fc.string({ unit: nearChar, minLength: 34, maxLength: 38 }),
  { arbitrary: nearUuid, weight: 3 },
  { arbitrary: editedNearUuid, weight: 2 },
  validId,
  validId.map((s) => s.toUpperCase()),
  fc.anything(),
);

function expectRejected(original: string, mutated: string): void {
  expect(mutated).not.toBe(original);
  // The reference check confirms the mutation really broke the shape, so a rejection is the right answer.
  expect(referenceIsVisitorId(mutated), fc.stringify(mutated)).toBe(false);
  expect(isVisitorId(mutated), fc.stringify(mutated)).toBe(false);
}

describe("Property 11: visitor ids are validated exactly", () => {
  it("accepts every crypto.randomUUID() value", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }), (count) => {
        for (let i = 0; i < count; i++) {
          const id = crypto.randomUUID();
          expect(isVisitorId(id), id).toBe(true);
        }
      }),
      { numRuns: 500 },
    );
  });

  it("accepts every lowercased fast-check version 4 uuid and every id built slot by slot", () => {
    fc.assert(
      fc.property(fcUuidV4, builtId, (fromFastCheck, built) => {
        expect(isVisitorId(fromFastCheck), fromFastCheck).toBe(true);
        expect(isVisitorId(built), built).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("rejects a valid id with characters inserted or deleted", () => {
    const inserted = fc
      .tuple(validId, fc.nat({ max: 36 }), fc.array(anyChar, { minLength: 1, maxLength: 3 }))
      .map(([id, index, chars]) => ({ id, mutated: insertAt(id, index, chars.join("")) }));
    const deleted = fc
      .tuple(validId, fc.nat({ max: 35 }), fc.integer({ min: 1, max: 3 }))
      .map(([id, index, count]) => ({ id, mutated: id.slice(0, index) + id.slice(index + count) }));
    fc.assert(
      fc.property(fc.oneof(inserted, deleted), ({ id, mutated }) => {
        expect(mutated.length).not.toBe(36);
        expectRejected(id, mutated);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("rejects a valid id with a hex digit replaced by a non-hex character", () => {
    fc.assert(
      fc.property(validId, fc.constantFrom(...HEX_AT), nonHexChar, (id, index, c) => {
        const mutated = replaceAt(id, index, c);
        expect(mutated.length).toBe(36);
        expectRejected(id, mutated);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("rejects a valid id whose version nibble is not 4", () => {
    const notFour = fc.oneof(
      { arbitrary: fc.constantFrom(...HEX_DIGITS.filter((c) => c !== "4")), weight: 3 },
      nonHexChar,
    );
    fc.assert(
      fc.property(validId, notFour, (id, c) => {
        expectRejected(id, replaceAt(id, VERSION_AT, c));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("rejects a valid id whose variant nibble is not 8, 9, a or b", () => {
    const badVariant = fc.oneof(
      { arbitrary: fc.constantFrom(...HEX_DIGITS.filter((c) => !"89ab".includes(c))), weight: 3 },
      fc.constantFrom("A", "B"),
      nonHexChar,
    );
    fc.assert(
      fc.property(validId, badVariant, (id, c) => {
        expectRejected(id, replaceAt(id, VARIANT_AT, c));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("rejects a valid id with at least one letter uppercased", () => {
    const uppercased = validId
      .filter((id) => /[a-f]/.test(id))
      .chain((id) => {
        const letterAt = HEX_AT.filter((i) => id[i] >= "a" && id[i] <= "f");
        return fc.subarray(letterAt, { minLength: 1 }).map((positions) => {
          let mutated = id;
          for (const i of positions) {
            mutated = replaceAt(mutated, i, id[i].toUpperCase());
          }
          return { id, mutated };
        });
      });
    fc.assert(
      fc.property(uppercased, ({ id, mutated }) => {
        expectRejected(id, mutated);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("rejects a valid id with a hyphen moved, removed or replaced", () => {
    const hyphenAt = fc.constantFrom(...HYPHEN_AT);
    // Moving: take the hyphen out, then put it back anywhere except where it was.
    const moved = fc.tuple(validId, hyphenAt, fc.nat({ max: 34 })).map(([id, h, q]) => {
      const without = id.slice(0, h) + id.slice(h + 1);
      const to = q >= h ? q + 1 : q;
      return { id, mutated: insertAt(without, to, "-") };
    });
    const removed = fc
      .tuple(validId, hyphenAt)
      .map(([id, h]) => ({ id, mutated: id.slice(0, h) + id.slice(h + 1) }));
    const notHyphen = fc.oneof(
      hexChar,
      fc.constantFrom("_", " ", ".", ":", "\u00ad", "\u2010", "\u2011", "\u2013", "\u2212", "\ufe63", "\uff0d"),
      nonHexChar.filter((c) => c !== "-"),
    );
    const replaced = fc
      .tuple(validId, hyphenAt, notHyphen)
      .map(([id, h, c]) => ({ id, mutated: replaceAt(id, h, c) }));
    fc.assert(
      fc.property(fc.oneof(moved, removed, replaced), ({ id, mutated }) => {
        expectRejected(id, mutated);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("rejects a valid id with leading or trailing whitespace", () => {
    const space = fc.array(fc.constantFrom(...WHITESPACE), { minLength: 1, maxLength: 3 }).map((cs) => cs.join(""));
    const padded = fc.oneof(
      fc.tuple(validId, space).map(([id, s]) => ({ id, mutated: s + id })),
      fc.tuple(validId, space).map(([id, s]) => ({ id, mutated: id + s })),
      fc.tuple(validId, space, space).map(([id, s, t]) => ({ id, mutated: s + id + t })),
    );
    fc.assert(
      fc.property(padded, ({ id, mutated }) => {
        expectRejected(id, mutated);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("agrees with a character-by-character reference check on arbitrary input", () => {
    fc.assert(
      fc.property(anyInput, (input) => {
        expect(isVisitorId(input as string), fc.stringify(input)).toBe(referenceIsVisitorId(input));
      }),
      { numRuns: 2000 },
    );
  });
});
