// Fix options for a Short build (Requirements 11.1 to 11.8 and 11.10).
//
// Take a Short build X whose gating part on promised dates is P, at partner S. Two kinds of fix are tried:
//
// - First in line: X claims S's supply of P ahead of the lower-priority builds that are ahead of it in claim order.
// - Transfer: another partner T ships the shortfall of P from its stock on hand to S, over the lane from T to S.
//
// Each candidate's effect is the same build calculation run once on a changed copy of the plan (applyOption),
// compared with the current result. There is no search: there is at most one first-in-line candidate and one
// transfer per other partner. A candidate is offered only when it lowers X's days late on promised dates, and a
// transfer only when no build at the sending partner starts later on promised or likely dates. The options are
// ranked best first. When none is left, the result says why in plain words.
//
// Everything here is a pure function of the plan and the as-of date. Nothing reads a clock, and the plan passed in is
// never changed.

import { applyOption } from "./apply";
import { calculate, claimOrder, supplyEvents, VIEWS } from "./calculate";
import type { Claim } from "./calculate";
import type { OptionAction } from "./changes";
import { addDays, toDay } from "./dates";
import type { CalculatedResult, IsoDate, Plan, Status } from "./types";

export type { OptionAction } from "./changes";

/** How one option changes one build's days late on promised dates. */
export interface OptionEffect {
  buildId: string;
  /** Promised days late now. Null when a part has no supply. */
  beforeDaysLate: number | null;
  /** Promised days late with the option applied. Null when a part has no supply. */
  afterDaysLate: number | null;
  beforeStatus: Status;
  afterStatus: Status;
}

/** One way to rescue the selected build, with its calculated effect. */
export interface FixOption {
  /** Stable and unique within one result: "transfer:RNO>VNL:OPT-SR8:56" (from, to, part, quantity) or
   * "first-in-line:VNL:OPT-SR8:VNL-2072" (partner, part, selected build). */
  id: string;
  type: "transfer" | "first_in_line";
  /** The selected build. */
  buildId: string;
  /** The selected build's gating part on promised dates. */
  partId: string;
  /** The selected build's partner. */
  partnerId: string;
  /** What confirming the option does. applyOption (./apply) applies it. */
  action: OptionAction;
  /** Every build whose promised days late the option changes, sorted by build id. */
  effects: OptionEffect[];
  /** The selected build is 0 days late on promised dates with the option applied. */
  selectedOnTime: boolean;
  /** How many builds get more promised days late, or lose their supply. */
  buildsMadeLater: number;
  /** The sum of promised days late over every build with the option applied. A build with no supply counts as
   * NO_SUPPLY_DAYS_LATE. */
  totalDaysLate: number;
  /** True for a transfer, which ships parts. False for first in line. */
  shipment: boolean;
}

/** What fixOptions returns. */
export interface FixOptionsResult {
  buildId: string;
  /** The selected build's gating part on promised dates, or null when the build is unknown or not Short. */
  partId: string | null;
  /** The selected build's partner, or null when the build is unknown. */
  partnerId: string | null;
  /** The options, best first. Empty when there is no fix. */
  options: FixOption[];
  /** Why there are no options, in plain words. Present only when `options` is empty. */
  noFixReason?: string;
}

/** The days late a build with no supply counts as in `totalDaysLate`. A build with no supply has no days late, but
 * it is worse than any real delay, so it counts as this large number when options are ranked. */
export const NO_SUPPLY_DAYS_LATE = 1000;

/**
 * The fix options for one build on the as-of date (Requirements 11.1 to 11.8 and 11.10), best first.
 *
 * Only a Short build gets options. For a build that isn't Short, or isn't in the plan, the result has no options and a
 * `noFixReason`. For a Short build X with promised gating part P at partner S:
 *
 * - First in line, when a build ahead of X in S's claim order for P has a higher priority number than X. The action's
 *   order is the builds ahead of X whose priority number is at most X's, in their current claim order, then X, then
 *   any builds that already had a first-in-line rank after X, so their earlier decisions stay in place. X jumps only
 *   the lower-priority builds.
 * - A transfer from each other partner T with a lane to S and at least the shortfall of P on hand. The shortfall is the
 *   cumulative requirement of P through X in claim order minus S's supply of P that arrives on or before X's need
 *   date, on promised dates. It arrives on the as-of date plus the lane's days. A transfer that gives any build at T a
 *   later earliest start on promised or likely dates (or takes away its supply) is dropped.
 *
 * Every candidate is calculated once on a changed copy of the plan and dropped unless it lowers X's promised days late
 * (a build with no supply that gets a date counts as lower). The rest are ranked by: X on time first, then fewer builds
 * made later, then lower total days late, then no shipment before a shipment, then option id.
 *
 * Throws if the as-of date or a date in the plan isn't a real date. The plan is not changed.
 */
export function fixOptions(plan: Plan, asOf: IsoDate, buildId: string): FixOptionsResult {
  const current = calculate(plan, asOf);
  const build = plan.builds.find((b) => b.id === buildId);
  if (build === undefined || !Object.hasOwn(current.builds, buildId)) {
    return noFix(buildId, null, null, "Unknown build.");
  }
  const partnerId = build.partnerId;
  const result = current.builds[buildId];
  if (result.status !== "Short") return noFix(buildId, null, partnerId, `${buildId} is not short.`);

  const partId = result.views.promised.gatingPart;
  // A Short build always has a gating part, and the plan's lists name its partner and part. These checks keep a plan
  // with missing references from reaching applyOption, which would throw.
  if (partId === "") return noFix(buildId, null, partnerId, `${buildId} needs no parts.`);
  if (!plan.partners.some((p) => p.id === partnerId)) {
    return noFix(buildId, partId, partnerId, `${partnerId}, the partner of ${buildId}, is not in the plan.`);
  }
  if (!plan.parts.some((p) => p.id === partId)) {
    return noFix(buildId, partId, partnerId, `${partId} is not in the plan's parts list.`);
  }

  const claims = claimOrder(plan, partnerId, partId);
  const index = claims.findIndex((c) => c.buildId === buildId);
  if (index < 0) return noFix(buildId, partId, partnerId, `${buildId} makes no claim on ${partId}.`);

  const ctx: Context = { plan, asOf, current, buildId, partId, partnerId };
  const firstInLine = firstInLineOption(ctx, claims, index);
  const transfers = transferOptions(ctx, claims, index);

  const options = [...transfers.options];
  if (firstInLine.option !== null) options.push(firstInLine.option);
  options.sort(compareOptions);

  if (options.length > 0) return { buildId, partId, partnerId, options };
  return noFix(buildId, partId, partnerId, `${capitalize(transfers.reason)}, and ${firstInLine.reason}.`);
}

/**
 * The ranking order of two options (Requirement 11.8): the selected build on time first, then fewer builds made
 * later, then lower total days late, then no shipment before a shipment, then option id as plain text.
 */
export function compareOptions(a: FixOption, b: FixOption): number {
  if (a.selectedOnTime !== b.selectedOnTime) return a.selectedOnTime ? -1 : 1;
  if (a.buildsMadeLater !== b.buildsMadeLater) return a.buildsMadeLater - b.buildsMadeLater;
  if (a.totalDaysLate !== b.totalDaysLate) return a.totalDaysLate - b.totalDaysLate;
  if (a.shipment !== b.shipment) return a.shipment ? 1 : -1;
  return compareText(a.id, b.id);
}

// ---------------------------------------------------------------------------------------------------------------
// The candidates
// ---------------------------------------------------------------------------------------------------------------

// What every candidate needs: the plan, the current result, and the selected build with its gating part and partner.
interface Context {
  readonly plan: Plan;
  readonly asOf: IsoDate;
  readonly current: CalculatedResult;
  readonly buildId: string;
  readonly partId: string;
  readonly partnerId: string;
}

// The first-in-line option, or the reason there is none. The reason is a lower-case clause.
function firstInLineOption(
  ctx: Context,
  claims: readonly Claim[],
  index: number,
): { option: FixOption; reason: null } | { option: null; reason: string } {
  const { buildId, partId, partnerId } = ctx;
  const selected = claims[index];
  const ahead = claims.slice(0, index);
  if (!ahead.some((c) => c.priority > selected.priority)) {
    return { option: null, reason: `no lower-priority build is ahead of ${buildId} for ${partId}` };
  }

  // applyOption replaces every rank for this partner and part, so builds already ranked after X are listed again
  // after it. Ranked builds come first in claim order, so they keep their places.
  const order = [
    ...ahead.filter((c) => c.priority <= selected.priority).map((c) => c.buildId),
    buildId,
    ...claims.slice(index + 1).filter((c) => c.rank !== null).map((c) => c.buildId),
  ];
  const action: OptionAction = { type: "first_in_line", partnerId, partId, order };
  const outcome = evaluate(ctx, action);
  if (!outcome.lowersSelected) {
    return {
      option: null,
      reason: `putting ${buildId} first in line for ${partId} would not make it any less late`,
    };
  }
  return { option: toOption(ctx, `first-in-line:${partnerId}:${partId}:${buildId}`, action, outcome), reason: null };
}

// The transfer options, and the reason when there are none. The reason is a lower-case clause.
function transferOptions(ctx: Context, claims: readonly Claim[], index: number): { options: FixOption[]; reason: string } {
  const { plan, asOf, buildId, partId, partnerId } = ctx;

  // The shortfall: what the builds up to and including X need, minus what arrives by X's need date.
  const throughSelected = claims.slice(0, index + 1).reduce((sum, c) => sum + c.required, 0);
  const needDay = toDay(claims[index].needDate);
  let byNeedDate = 0;
  for (const event of supplyEvents(plan, asOf, partnerId, partId, "promised").events) {
    if (toDay(event.date) > needDay) break;
    byNeedDate = event.cumulative;
  }
  const qty = throughSelected - byNeedDate;
  if (qty <= 0) {
    return {
      options: [],
      reason: `${partnerId} gets enough ${partId} for ${buildId} by its need date, so there is nothing to ship`,
    };
  }

  const lanes = lanesInto(plan, partnerId);
  if (lanes.length === 0) return { options: [], reason: `no other partner has a transfer lane to ${partnerId}` };

  const options: FixOption[] = [];
  const misses: string[] = [];
  let shortOfStock = 0;
  for (const lane of lanes) {
    const from = lane.from;
    // The first stock row counts, the same row applyOption takes the quantity from. A missing row means none.
    const onHand = plan.stock.find((s) => s.partnerId === from && s.partId === partId)?.onHand ?? 0;
    if (onHand < qty) {
      shortOfStock += 1;
      misses.push(`${from} has ${onHand} ${partId} on hand, fewer than the ${qty} needed`);
      continue;
    }

    const action: OptionAction = {
      type: "transfer",
      partId,
      fromPartnerId: from,
      toPartnerId: partnerId,
      qty,
      arrivalDate: addDays(asOf, lane.days),
    };
    const outcome = evaluate(ctx, action);
    const delayed = startsLaterAt(ctx, outcome.after, from);
    if (delayed.length > 0) {
      misses.push(`shipping ${qty} ${partId} from ${from} would make ${listIds(delayed)} start later`);
      continue;
    }
    if (!outcome.lowersSelected) {
      misses.push(`shipping ${qty} ${partId} from ${from} would not make ${buildId} any less late`);
      continue;
    }
    options.push(toOption(ctx, `transfer:${from}>${partnerId}:${partId}:${qty}`, action, outcome));
  }

  if (shortOfStock === lanes.length) {
    // When every other partner has a lane, "no other partner" says it all. Otherwise only partners with a lane count.
    const everyPartnerHasLane = plan.partners.every((p) => p.id === partnerId || lanes.some((l) => l.from === p.id));
    const who = everyPartnerHasLane ? "no other partner" : `no other partner with a transfer lane to ${partnerId}`;
    return { options, reason: `${who} has ${qty} ${partId} on hand` };
  }
  return { options, reason: misses.join("; ") };
}

// The lanes into a partner from each other partner in the plan, one per sending partner (the fastest when there are
// several), in partner id order.
function lanesInto(plan: Plan, partnerId: string): { from: string; days: number }[] {
  const known = new Set(plan.partners.map((p) => p.id));
  const fastest = new Map<string, number>();
  for (const lane of plan.lanes) {
    if (lane.to !== partnerId || lane.from === partnerId || !known.has(lane.from)) continue;
    const days = fastest.get(lane.from);
    if (days === undefined || lane.days < days) fastest.set(lane.from, lane.days);
  }
  return [...fastest]
    .sort(([a], [b]) => compareText(a, b))
    .map(([from, days]) => ({ from, days }));
}

// ---------------------------------------------------------------------------------------------------------------
// One recalculation per candidate
// ---------------------------------------------------------------------------------------------------------------

interface Outcome {
  readonly after: CalculatedResult;
  readonly effects: OptionEffect[];
  /** The selected build's promised days late goes down. */
  readonly lowersSelected: boolean;
  readonly selectedOnTime: boolean;
  readonly buildsMadeLater: number;
  readonly totalDaysLate: number;
}

// Applies the action to a copy of the plan, calculates it once, and compares every build's promised days late with
// the current result.
function evaluate(ctx: Context, action: OptionAction): Outcome {
  const after = calculate(applyOption(ctx.plan, action), ctx.asOf);
  const effects: OptionEffect[] = [];
  let buildsMadeLater = 0;
  let totalDaysLate = 0;
  for (const id of Object.keys(ctx.current.builds).sort(compareText)) {
    const was = ctx.current.builds[id];
    const now = after.builds[id];
    const beforeDaysLate = was.views.promised.daysLate;
    const afterDaysLate = now.views.promised.daysLate;
    totalDaysLate += afterDaysLate ?? NO_SUPPLY_DAYS_LATE;
    if (beforeDaysLate === afterDaysLate) continue;
    effects.push({ buildId: id, beforeDaysLate, afterDaysLate, beforeStatus: was.status, afterStatus: now.status });
    if (isLater(beforeDaysLate, afterDaysLate)) buildsMadeLater += 1;
  }
  const selectedBefore = ctx.current.builds[ctx.buildId].views.promised.daysLate;
  const selectedAfter = after.builds[ctx.buildId].views.promised.daysLate;
  return {
    after,
    effects,
    // Lower means a smaller number, or a number where there was no supply: the reverse of later.
    lowersSelected: isLater(selectedAfter, selectedBefore),
    selectedOnTime: selectedAfter === 0,
    buildsMadeLater,
    totalDaysLate,
  };
}

// True when going from `before` to `after` days late is worse: more days, or a date lost to no supply (null).
function isLater(before: number | null, after: number | null): boolean {
  if (before === null) return false;
  return after === null || after > before;
}

// The builds at a partner whose earliest start is later in `after` than now, in either view, sorted by id. Losing a
// date to no supply counts as later.
function startsLaterAt(ctx: Context, after: CalculatedResult, partnerId: string): string[] {
  const ids = new Set<string>();
  for (const build of ctx.plan.builds) {
    if (build.partnerId !== partnerId) continue;
    const was = ctx.current.builds[build.id];
    const now = after.builds[build.id];
    const later = VIEWS.some((view) => {
      const before = was.views[view].earliestStart;
      const next = now.views[view].earliestStart;
      return before !== null && (next === null || toDay(next) > toDay(before));
    });
    if (later) ids.add(build.id);
  }
  return [...ids].sort(compareText);
}

function toOption(ctx: Context, id: string, action: OptionAction, outcome: Outcome): FixOption {
  return {
    id,
    type: action.type,
    buildId: ctx.buildId,
    partId: ctx.partId,
    partnerId: ctx.partnerId,
    action,
    effects: outcome.effects,
    selectedOnTime: outcome.selectedOnTime,
    buildsMadeLater: outcome.buildsMadeLater,
    totalDaysLate: outcome.totalDaysLate,
    shipment: action.type === "transfer",
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------

function noFix(buildId: string, partId: string | null, partnerId: string | null, reason: string): FixOptionsResult {
  return { buildId, partId, partnerId, options: [], noFixReason: reason };
}

// "A", "A and B", "A, B and C".
function listIds(ids: readonly string[]): string {
  if (ids.length <= 1) return ids.join("");
  return `${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1]}`;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Plain text order by UTF-16 code units, the same on every machine and in every locale.
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
