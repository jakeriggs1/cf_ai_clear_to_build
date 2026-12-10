// The demo path on the sample, loaded on Wed Dec 9 2026 (D0), for the facts and Fact_Checker tests. It runs the same
// steps as templates.test.ts: check the sample email's split with validateChanges, apply it on D0, calculate
// VNL-2072's fix options, apply the first (the Reno transfer), and compare with the D-7 baseline for the review.

import { applyChanges, applyOption } from "../../../src/engine/apply";
import { reviewAsks, type TransferDecision } from "../../../src/engine/asks";
import { calculate } from "../../../src/engine/calculate";
import type { ChangeInput, ResolvedChange } from "../../../src/engine/changes";
import { addDays } from "../../../src/engine/dates";
import { diff } from "../../../src/engine/diff";
import { fixOptions } from "../../../src/engine/options";
import type { IsoDate, Plan } from "../../../src/engine/types";
import { validateChanges } from "../../../src/engine/validate";
import { buildSample } from "../../../src/sample/sample";
import type { ReviewDraftInput } from "../../../src/text/templates";

export const D0 = "2026-12-09";
export const d = (n: number): IsoDate => addDays(D0, n);

export const sample = buildSample(D0);
export const loaded = calculate(sample.plan, D0);
export const baselineResult = calculate(sample.baseline.plan, sample.baseline.asOf);

export function resolve(plan: Plan, change: ChangeInput): ResolvedChange {
  const validation = validateChanges(plan, D0, [change]);
  const resolved = validation.resolved[0];
  if (!validation.ok || resolved === null) {
    throw new Error(`The change failed its checks: ${JSON.stringify(validation.checks)}`);
  }
  return resolved;
}

/** The change the model should write from the sample email. */
export const split = resolve(sample.plan, {
  type: "lot_split",
  lot: { po: "PO-4471", part: "OPT-SR8", partner: "Lowmoor Systems (Venlo)", current_date: d(6) },
  splits: [
    { qty: 72, date: d(16) },
    { qty: 48, date: d(30) },
  ],
});
export const email = applyChanges(sample.plan, [split], D0);
export const emailResult = calculate(email.plan, D0);

export const options = fixOptions(email.plan, D0, "VNL-2072");
export const [ship, jump] = options.options;
export const fixedPlan = applyOption(email.plan, ship.action);
export const fixedResult = calculate(fixedPlan, D0);

if (ship.action.type !== "transfer") throw new Error("VNL-2072's first option is not a transfer");

/** The decision recorded when the planner applies the Reno transfer on D0. */
export const decision: TransferDecision = {
  decisionId: "dec-1",
  at: D0,
  buildId: "VNL-2072",
  partId: ship.action.partId,
  fromPartnerId: ship.action.fromPartnerId,
  toPartnerId: ship.action.toPartnerId,
  qty: ship.action.qty,
  arrivalDate: ship.action.arrivalDate,
};

/** The demo review's template input, against the D-7 baseline. */
export const reviewInput: ReviewDraftInput = {
  plan: fixedPlan,
  diffs: diff(baselineResult, fixedResult),
  decisions: [{ buildId: "VNL-2072", action: ship.action }],
  asks: reviewAsks({
    plan: fixedPlan,
    result: fixedResult,
    baselineDate: sample.baseline.publishedAt,
    history: [...sample.history, ...email.history],
    transfers: [decision],
  }),
};
