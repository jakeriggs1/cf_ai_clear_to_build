// Feature: clear-to-build, Property 1: The engine is deterministic and pure
//
// Validates: Requirements 3.1, 3.2
//
// For any plan and as-of date, `calculate` gives deep-equal results on deep copies, works on a deep-frozen plan,
// leaves its input unchanged, returns plain JSON data, and doesn't depend on the order of any array in the plan
// (claim order and every tie-break are defined by ids, dates and numbers, never by row order). A static check reads
// the engine's source and fails on any clock, random source or import from outside src/engine/.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { calculate } from "../../src/engine/calculate";
import type { Plan, RackType } from "../../src/engine/types";
import { arbPlan, type GeneratedPlan } from "./support/arbitraries";

const NUM_RUNS = 300;

// Freezes a value and everything inside it, so any change the engine makes to it throws (ES modules run in strict
// mode, where writing to a frozen object is a TypeError).
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

// Every object and array reachable from a value.
function objectsIn(value: unknown, found = new Set<object>()): Set<object> {
  if (typeof value === "object" && value !== null && !found.has(value)) {
    found.add(value);
    for (const inner of Object.values(value)) objectsIn(inner, found);
  }
  return found;
}

// The same items in a random order.
function shuffled<T>(items: readonly T[]): fc.Arbitrary<T[]> {
  return fc.shuffledSubarray([...items], { minLength: items.length, maxLength: items.length });
}

// A plan with every array in a random order, including each rack type's BOM lines.
function arbShuffledPlan(plan: Plan): fc.Arbitrary<Plan> {
  const rackTypes = fc
    .tuple(...plan.rackTypes.map((r) => shuffled(r.bom).map((bom): RackType => ({ ...r, bom }))))
    .chain((withShuffledBoms) => shuffled(withShuffledBoms));
  return fc.record({
    partners: shuffled(plan.partners),
    lanes: shuffled(plan.lanes),
    suppliers: shuffled(plan.suppliers),
    parts: shuffled(plan.parts),
    rackTypes,
    builds: shuffled(plan.builds),
    stock: shuffled(plan.stock),
    lots: shuffled(plan.lots),
    receipts: shuffled(plan.receipts),
    firstInLine: shuffled(plan.firstInLine),
  });
}

const arbPlanAndShuffle: fc.Arbitrary<GeneratedPlan & { shuffledPlan: Plan }> = arbPlan.chain((g) =>
  arbShuffledPlan(g.plan).map((shuffledPlan) => ({ ...g, shuffledPlan })),
);

describe("Property 1: The engine is deterministic and pure", () => {
  it("(a) two calls on deep copies give deep-equal results", () => {
    fc.assert(
      fc.property(arbPlan, ({ plan, asOf }) => {
        const first = calculate(structuredClone(plan), asOf);
        const second = calculate(structuredClone(plan), asOf);
        expect(second).toEqual(first);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("(b) a deep-frozen plan doesn't throw and gives the same result", () => {
    fc.assert(
      fc.property(arbPlan, ({ plan, asOf }) => {
        const expected = calculate(structuredClone(plan), asOf);
        const frozen = deepFreeze(structuredClone(plan));
        let result: unknown;
        expect(() => {
          result = calculate(frozen, asOf);
        }).not.toThrow();
        expect(result).toEqual(expected);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("(c) the plan is unchanged after the call, and the result shares no object with it", () => {
    fc.assert(
      fc.property(arbPlan, ({ plan, asOf }) => {
        const snapshot = structuredClone(plan);
        const result = calculate(plan, asOf);
        expect(plan).toStrictEqual(snapshot);
        const planObjects = objectsIn(plan);
        const shared = [...objectsIn(result)].filter((o) => planObjects.has(o));
        expect(shared).toEqual([]);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("(d) the result is plain JSON data that survives a JSON round trip unchanged", () => {
    fc.assert(
      fc.property(arbPlan, ({ plan, asOf }) => {
        const result = calculate(plan, asOf);
        // toStrictEqual also fails on undefined fields, class instances, Maps and NaN, which JSON can't carry.
        expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("(e) shuffling every array in the plan gives the same result", () => {
    fc.assert(
      fc.property(arbPlanAndShuffle, ({ plan, asOf, shuffledPlan }) => {
        expect(calculate(shuffledPlan, asOf)).toEqual(calculate(plan, asOf));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("(e) the shuffles reorder the plan in most runs, so the check above isn't empty", () => {
    const sample = fc.sample(arbPlanAndShuffle, { numRuns: 200 });
    const reordered = sample.filter((s) => JSON.stringify(s.shuffledPlan) !== JSON.stringify(s.plan)).length;
    expect(reordered).toBeGreaterThan(100);
  });
});

describe("Property 1: the engine source reads no clock or random source and imports only engine files", () => {
  // A plain path string: the Workers types replace the global URL type, which Node's fs functions then reject.
  const engineDir = fileURLToPath(new URL("../../src/engine/", import.meta.url).href);
  const files = readdirSync(engineDir).filter((name) => name.endsWith(".ts"));
  const read = (name: string): string => readFileSync(join(engineDir, name), "utf8");

  const FORBIDDEN = ["Date.now", "new Date(", "Math.random", "performance.now", "crypto."];

  it("finds the engine files", () => {
    expect(files).toEqual(expect.arrayContaining(["calculate.ts", "dates.ts", "likely.ts", "types.ts"]));
  });

  it.each(files)("%s uses no clock, random source or crypto", (name) => {
    const source = read(name);
    expect(FORBIDDEN.filter((token) => source.includes(token))).toEqual([]);
  });

  it.each(files)("%s imports only other engine files, by relative path", (name) => {
    const source = read(name);
    // Static imports and re-exports ("from '...'"), side-effect imports, dynamic imports and require calls.
    const patterns = [
      /\bfrom\s*["']([^"']+)["']/g,
      /\bimport\s*["']([^"']+)["']/g,
      /\bimport\s*\(\s*["']([^"']*)["']/g,
      /\brequire\s*\(\s*["']([^"']*)["']/g,
    ];
    const specifiers = patterns.flatMap((p) => [...source.matchAll(p)].map((m) => m[1]));
    const bad = specifiers.filter((s) => {
      if (!/^\.\/[A-Za-z0-9_-]+(\.ts)?$/.test(s)) return true;
      const file = s.endsWith(".ts") ? s : `${s}.ts`;
      return !existsSync(join(engineDir, file));
    });
    expect(bad).toEqual([]);
    // Dynamic imports and require can't be checked by path alone, so the engine has none.
    expect(/\bimport\s*\(|\brequire\s*\(/.test(source)).toBe(false);
  });
});
