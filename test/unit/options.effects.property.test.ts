// Feature: clear-to-build, Property 21: An option's effects equal a recalculation
//
// Validates: Requirements 11.6
//
// For any plan, Short build and offered option, the option's reported effects equal a fresh recalculation: for every
// build whose promised days late differs between calculate(plan) and calculate(applyOption(plan, option.action)),
// there is exactly one effect with the before and after promised days late and statuses, and there are no other
// effects.
//
// The plans have 2 or 3 partners, 1 to 3 parts and 4 to 8 builds, so builds often share a partner and a part, are
// Short, and have a first-in-line or transfer option. For each Short build the test asks fixOptions for its options and, for each one,
// applies the option's action and calculates the changed plan itself. From the two results it works out what the
// option should report, and checks:
//
// - the effects are exactly the builds whose promised days late differ (null, for no supply, differs from any
//   number), with the before and after days late and statuses, sorted by build id;
// - selectedOnTime is true exactly when the selected build's promised days late is 0 after;
// - buildsMadeLater counts the builds whose promised days late went up or became null;
// - totalDaysLate is the sum of promised days late after, with null counted as NO_SUPPLY_DAYS_LATE;
// - shipment is true exactly for transfers;
// - the plan passed in is not changed (it is deep-frozen, and equal to a copy taken before).
//
// The last check makes sure the plans reach the property: many options are checked, of both kinds.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyOption } from "../../src/engine/apply";
import { calculate } from "../../src/engine/calculate";
import { fixOptions, NO_SUPPLY_DAYS_LATE } from "../../src/engine/options";
import type { FixOption, OptionEffect } from "../../src/engine/options";
import type { CalculatedResult, Plan } from "../../src/engine/types";
import { arbPlanWith } from "./support/arbitraries";

const NUM_RUNS = 200;

// Builds often share a partner and a part, and a second partner can send a transfer. Over 25 fixed seeds of 200 plans
// each, this gave 55 to 103 options per run (19 to 51 transfers and 28 to 52 first in line), and 26 or more options
// that change a build other than the selected one.
const arbShortPlans = arbPlanWith({ minPartners: 2, minBuilds: 4, maxBuilds: 8, maxParts: 3 });

// Freezes a value and everything inside it, so any write to it throws a TypeError.
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

// Plain text order by UTF-16 code units.
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// What an option should report, worked out from the current result and the result with the option applied.
interface Expected {
  effects: OptionEffect[];
  selectedOnTime: boolean;
  buildsMadeLater: number;
  totalDaysLate: number;
}

function expectedFor(before: CalculatedResult, after: CalculatedResult, selectedId: string): Expected {
  const effects: OptionEffect[] = [];
  let buildsMadeLater = 0;
  let totalDaysLate = 0;
  for (const id of Object.keys(before.builds).sort(compareText)) {
    const was = before.builds[id];
    const now = after.builds[id];
    const beforeDaysLate = was.views.promised.daysLate;
    const afterDaysLate = now.views.promised.daysLate;
    totalDaysLate += afterDaysLate === null ? NO_SUPPLY_DAYS_LATE : afterDaysLate;
    // Strict equality keeps null apart from every number, 0 included.
    if (beforeDaysLate !== afterDaysLate) {
      effects.push({ buildId: id, beforeDaysLate, afterDaysLate, beforeStatus: was.status, afterStatus: now.status });
    }
    const madeLater = beforeDaysLate !== null && (afterDaysLate === null || afterDaysLate > beforeDaysLate);
    if (madeLater) buildsMadeLater += 1;
  }
  return {
    effects,
    selectedOnTime: after.builds[selectedId].views.promised.daysLate === 0,
    buildsMadeLater,
    totalDaysLate,
  };
}

// Checks one option against a fresh recalculation of the plan with its action applied.
function checkOption(plan: Plan, asOf: string, before: CalculatedResult, selectedId: string, option: FixOption): void {
  const label = `${selectedId}, option ${option.id}`;
  const after = calculate(applyOption(plan, option.action), asOf);
  // applyOption changes no builds, so both results have the same builds.
  expect(Object.keys(after.builds).sort(compareText), label).toEqual(Object.keys(before.builds).sort(compareText));

  const expected = expectedFor(before, after, selectedId);
  expect(option.effects, `${label}: effects`).toEqual(expected.effects);
  expect(option.selectedOnTime, `${label}: selectedOnTime`).toBe(expected.selectedOnTime);
  expect(option.buildsMadeLater, `${label}: buildsMadeLater`).toBe(expected.buildsMadeLater);
  expect(option.totalDaysLate, `${label}: totalDaysLate`).toBe(expected.totalDaysLate);
  expect(option.type, `${label}: type`).toBe(option.action.type);
  expect(option.shipment, `${label}: shipment`).toBe(option.action.type === "transfer");
}

describe("Property 21: an option's effects equal a recalculation", () => {
  it("reports exactly the promised days late changes a fresh calculation gives, with the summary numbers", () => {
    const checked = { options: 0, transfers: 0, firstInLine: 0, withEffectsOnOthers: 0 };

    fc.assert(
      fc.property(arbShortPlans, ({ plan: generated, asOf }) => {
        const snapshot = structuredClone(generated);
        const plan = deepFreeze(structuredClone(generated));
        const before = calculate(plan, asOf);
        const shortIds = Object.keys(before.builds)
          .filter((id) => before.builds[id].status === "Short")
          .sort(compareText);

        for (const buildId of shortIds) {
          const result = fixOptions(plan, asOf, buildId);
          for (const option of result.options) {
            checkOption(plan, asOf, before, buildId, option);
            checked.options += 1;
            if (option.type === "transfer") checked.transfers += 1;
            else checked.firstInLine += 1;
            if (option.effects.some((e) => e.buildId !== buildId)) checked.withEffectsOnOthers += 1;
          }
        }

        expect(plan).toEqual(snapshot);
      }),
      { numRuns: NUM_RUNS },
    );

    // The plans reach the property: many options of both kinds, some of which change other builds too. The floors are
    // well under the measured counts above, so a random seed doesn't fail them.
    expect(checked.options).toBeGreaterThanOrEqual(30);
    expect(checked.transfers).toBeGreaterThanOrEqual(8);
    expect(checked.firstInLine).toBeGreaterThanOrEqual(8);
    expect(checked.withEffectsOnOthers).toBeGreaterThanOrEqual(8);
  });
});
