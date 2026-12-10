// Feature: clear-to-build, Property 27: Log records contain only allowed fields
//
// For any object passed to the log helper, the emitted record contains only allowlisted keys, and the visitor field
// is at most 8 characters.
//
// **Validates: Requirements 22.6**

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LOG_KEYS, MAX_STRING_CHARS, VISITOR_CHARS, buildLogRecord, formatLogRecord } from "../../src/shared/log";

const ALLOWED: ReadonlySet<string> = new Set(LOG_KEYS);

// Keys that name object internals, keys that nearly match an allowed key, and keys a caller might pass by mistake.
const TRICKY_KEYS = [
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "__defineGetter__",
  "Evt",
  "EVT",
  "V",
  " v",
  "v ",
  "v\u0000",
  "kind ",
  "Kind",
  "MS",
  "neuron",
  "codes",
  "text",
  "email",
  "ip",
  "message",
  "prompt",
];

const otherKey = fc
  .oneof(
    fc.constantFrom(...TRICKY_KEYS),
    fc.string({ maxLength: 12 }),
    fc.string({ unit: "binary", maxLength: 12 }),
    fc.string({ minLength: MAX_STRING_CHARS + 1, maxLength: 200 }),
  )
  .filter((key) => !ALLOWED.has(key));

const anyKey = fc.oneof(
  { arbitrary: fc.constantFrom<string>(...LOG_KEYS), weight: 3 },
  { arbitrary: otherKey, weight: 2 },
);

// Short strings, strings with any code unit (lone surrogates included), strings past the length limits, and ids
// shaped like a Visitor_Id.
const anyString = fc.oneof(
  fc.string({ maxLength: 12 }),
  fc.string({ unit: "binary", maxLength: 40 }),
  fc.string({ minLength: MAX_STRING_CHARS - 4, maxLength: 300 }),
  fc.uuid(),
);

// Strings carry extra weight so that string visitor ids, which the helper keeps, come up often.
const anyValue: fc.Arbitrary<unknown> = fc.oneof(
  { arbitrary: anyString, weight: 6 },
  fc.double(),
  fc.integer(),
  fc.constantFrom(
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
    Number.MAX_VALUE,
    Number.MIN_VALUE,
  ),
  fc.boolean(),
  fc.constant(null),
  fc.constant(undefined),
  fc.bigInt(),
  fc.constant(Symbol("made-up")),
  fc.func(fc.string()),
  fc.object({ withNullPrototype: true, withBoxedValues: true }),
  fc.array(fc.anything({ withBigInt: true, withDate: true, withMap: true, withSet: true, withSparseArray: true })),
  fc.anything({ withBoxedValues: true, withNullPrototype: true, withObjectString: true, withTypedArray: true }),
);

// A secret of 20 or more letters is long enough that no other generated value contains it by chance.
const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
const secretText = fc.string({ unit: fc.constantFrom(...LETTERS), minLength: 20, maxLength: 40 });
const secretShape = fc.constantFrom("plain", "object", "array", "deep");

function wrapSecret(secret: string, shape: "plain" | "object" | "array" | "deep"): unknown {
  switch (shape) {
    case "plain":
      return secret;
    case "object":
      return { text: secret };
    case "array":
      return [secret];
    case "deep":
      return { nested: { deeper: [secret] } };
  }
}

type Entry = readonly [string, unknown];

function makeFields(entries: readonly Entry[], nullPrototype: boolean): Record<string, unknown> {
  const fields: Record<string, unknown> = nullPrototype ? Object.create(null) : {};
  for (const [key, value] of entries) {
    // defineProperty makes "__proto__" an own key instead of changing the prototype.
    Object.defineProperty(fields, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return fields;
}

function expectOnlyAllowed(record: object, evt: string, fields: Record<string, unknown>): void {
  const keys = Reflect.ownKeys(record);
  for (const key of keys) {
    expect(typeof key === "string" && ALLOWED.has(key), `unexpected key ${String(key)}`).toBe(true);
  }

  const values = record as Record<string, unknown>;
  expect(values.evt).toBe(evt.slice(0, MAX_STRING_CHARS));

  if (Object.hasOwn(values, "v")) {
    const v = values.v;
    expect(typeof v).toBe("string");
    expect((v as string).length).toBeLessThanOrEqual(VISITOR_CHARS);
    const inputV = Object.hasOwn(fields, "v") ? fields.v : undefined;
    expect(typeof inputV).toBe("string");
    expect((inputV as string).startsWith(v as string)).toBe(true);
  }

  for (const key of keys) {
    const value = values[key as string];
    const ok =
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value));
    expect(ok, `value under ${String(key)} is not a string, finite number or boolean`).toBe(true);
  }
}

describe("Property 27: log records contain only allowed fields", () => {
  it("keeps only allowlisted keys with plain values, a short visitor id and no text from other keys", () => {
    fc.assert(
      fc.property(
        anyString,
        fc.array(fc.tuple(anyKey, anyValue), { maxLength: 16 }),
        fc.boolean(),
        otherKey,
        secretText,
        secretShape,
        (evt, entries, nullPrototype, secretKey, secret, shape) => {
          // The secret goes last, so no generated entry overwrites it.
          const fields = makeFields([...entries, [secretKey, wrapSecret(secret, shape)]], nullPrototype);

          const built = buildLogRecord(evt, fields);
          expectOnlyAllowed(built, evt, fields);

          const line = formatLogRecord(evt, fields);
          expectOnlyAllowed(JSON.parse(line) as object, evt, fields);
          expect(line.includes(secret), "text under a non-allowed key reached the log line").toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });
});
