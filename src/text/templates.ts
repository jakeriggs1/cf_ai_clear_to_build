// Template text: code-built sentences that stand in for model-written text when the model is unavailable or its output
// fails the Fact_Checker (Requirements 8.1, 10.4, 10.5, 16.2 and 21.2).
//
// Every number and date in a template comes from its inputs, which are engine output and the plan. Nothing here does
// planning arithmetic: a template only reads values and puts them into fixed sentences. Dates are written with
// formatDateShort ("Thu Dec 17") and quantities with formatQty ("1,200").
//
// The text is plain sentences. The only markup is a line that starts with "- ", which the Board_UI's markdown
// tokenizer turns into a list item. Text with more than one sentence puts each on its own line, joined with "\n".
//
// Names come from the plan: a partner is "Lowmoor Systems (Venlo)" or, where the city is enough, "Venlo"; a supplier
// by its name; parts and builds by their ids; and a build's site by its destination site ("VNL-2071 (AMS-H1)"). When
// the plan doesn't have a record, the id stands in for its name.

import type { Ask } from "../engine/asks";
import type { OptionAction, ResolvedChange } from "../engine/changes";
import type { BuildDiff, Headline } from "../engine/diff";
import { headline } from "../engine/diff";
import type { FixOption, FixOptionsResult, OptionEffect } from "../engine/options";
import type { CalculatedResult, IsoDate, Lot, Plan } from "../engine/types";
import { formatDateShort, formatDaysLate, formatQty, listText, plural, statusLabel } from "./format";

// ---------------------------------------------------------------------------------------------------------------
// The change card
// ---------------------------------------------------------------------------------------------------------------

/**
 * One line of the "What I understood" card, describing a change against the plan as it is before the change is
 * applied. For the sample email's split:
 * "PO-4471, OPT-SR8, Lowmoor Systems (Venlo): 120 due Tue Dec 15 becomes 72 due Fri Dec 25 and 48 due Fri Jan 8."
 *
 * The other shapes:
 * - lot date: "PO-4480, PDU-3P, Basalt Integration (Reno): 12 due Tue Jan 5 moves to Tue Jan 12."
 * - lot quantity: "{lot}: 120 due Tue Dec 15 becomes 100 due Tue Dec 15."
 * - lot received: "{lot}: all 120 received on Mon Dec 14." or "{lot}: 72 of 120 received on Mon Dec 14, 48 still
 *   due Tue Dec 15."
 * - new lot: "PO-4490, OPT-SR8, Lowmoor Systems (Venlo): new delivery of 48 due Fri Jan 8 from Prismline Optics."
 * - build start: "VNL-2072 (FRA-H2): planned start moves from Mon Dec 21 to Wed Dec 23."
 * - build racks: "VNL-2072 (FRA-H2): rack count changes from 4 to 6."
 *
 * When the plan no longer has the lot or build, the line names it by id and leaves out the old values.
 */
export function changeLine(change: ResolvedChange, plan: Plan): string {
  switch (change.type) {
    case "lot_date": {
      const lot = findLot(plan, change.lotId);
      const to = formatDateShort(change.newDate);
      if (lot === undefined) return `${change.lotId}: date moves to ${to}.`;
      return `${lotLabel(plan, lot)}: ${formatQty(lot.qtyOpen)} due ${formatDateShort(lot.date)} moves to ${to}.`;
    }

    case "lot_split": {
      const lot = findLot(plan, change.lotId);
      const parts = listText(change.splits.map((s) => `${formatQty(s.qty)} due ${formatDateShort(s.date)}`));
      if (lot === undefined) return `${change.lotId}: splits into ${parts}.`;
      return `${lotLabel(plan, lot)}: ${formatQty(lot.qtyOpen)} due ${formatDateShort(lot.date)} becomes ${parts}.`;
    }

    case "lot_qty": {
      const lot = findLot(plan, change.lotId);
      const qty = formatQty(change.newQty);
      if (lot === undefined) return `${change.lotId}: open quantity becomes ${qty}.`;
      const due = formatDateShort(lot.date);
      return `${lotLabel(plan, lot)}: ${formatQty(lot.qtyOpen)} due ${due} becomes ${qty} due ${due}.`;
    }

    case "lot_received": {
      const lot = findLot(plan, change.lotId);
      const on = formatDateShort(change.receivedDate);
      if (lot === undefined) return `${change.lotId}: ${formatQty(change.qty)} received on ${on}.`;
      const label = lotLabel(plan, lot);
      if (change.qty >= lot.qtyOpen) return `${label}: all ${formatQty(change.qty)} received on ${on}.`;
      const left = formatQty(lot.qtyOpen - change.qty);
      return (
        `${label}: ${formatQty(change.qty)} of ${formatQty(lot.qtyOpen)} received on ${on}, ` +
        `${left} still due ${formatDateShort(lot.date)}.`
      );
    }

    case "new_lot": {
      const label = `${change.po}, ${change.partId}, ${partnerLabel(plan, change.partnerId)}`;
      return (
        `${label}: new delivery of ${formatQty(change.qty)} due ${formatDateShort(change.date)} ` +
        `from ${supplierName(plan, change.supplierId)}.`
      );
    }

    case "build_start": {
      const build = plan.builds.find((b) => b.id === change.buildId);
      const to = formatDateShort(change.newDate);
      if (build === undefined) return `${change.buildId}: planned start moves to ${to}.`;
      return `${buildLabel(plan, build.id)}: planned start moves from ${formatDateShort(build.plannedStart)} to ${to}.`;
    }

    case "build_racks": {
      const build = plan.builds.find((b) => b.id === change.buildId);
      const to = formatQty(change.racks);
      if (build === undefined) return `${change.buildId}: rack count changes to ${to}.`;
      return `${buildLabel(plan, build.id)}: rack count changes from ${formatQty(build.racks)} to ${to}.`;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Explanations
// ---------------------------------------------------------------------------------------------------------------

/**
 * The template explanation of an applied change: one line per changed build, in the order of `diffs`, read from the
 * build's headline (see ../engine/diff). `result` is the calculated result after the change, which gives the gating
 * part's covered date. For the sample email:
 * "VNL-2071 (AMS-H1) is now Short, 9 days late: OPT-SR8 is covered on Fri Dec 25, so the earliest start is Sun Dec 27."
 *
 * - A build that turned Clear: "VNL-2072 (FRA-H2) is now Clear."
 * - An At risk build says its days late are on likely dates, and the covered date is the likely one.
 * - A build whose status stayed the same says "is still" and gives its days late before: "VNL-2071 (AMS-H1) is still
 *   Short, 1 day late (before: 9 days late): ...".
 * - A build with no supply: "VNL-2071 (AMS-H1) is now Short, with no supply of OPT-SR8."
 *
 * With no changed builds the text is "No build changed."
 */
export function changeExplanation(diffs: readonly BuildDiff[], plan: Plan, result: CalculatedResult): string {
  if (diffs.length === 0) return "No build changed.";
  return diffs.map((d) => diffSentence(d, plan, result)).join("\n");
}

/**
 * The template explanation of the fix options for one build: one numbered line per option, best first, with its
 * effect on every build whose promised days late it changes, the selected build first. For VNL-2072 after the sample
 * email:
 * "1. Ship 56 OPT-SR8 from Reno, arriving Thu Dec 17: VNL-2072 goes from 6 days late to on time, VNL-2071 from 9 to 1.
 * No Reno build gets later."
 * "2. Put VNL-2072 first in line for OPT-SR8 in Venlo: VNL-2072 goes from 6 days late to on time. Nothing else
 * changes."
 *
 * A transfer always ends with "No {city} build gets later.", because the engine drops any transfer that would delay a
 * build at the sending partner. First in line ends with "Nothing else changes." when no other build's days late
 * change. With no options the text is noFixMessage of the engine's reason.
 */
export function optionsExplanation(result: FixOptionsResult, plan: Plan): string {
  if (result.options.length === 0) {
    return noFixMessage(result.noFixReason ?? `no option makes ${result.buildId} any less late`);
  }
  return result.options.map((option, i) => `${i + 1}. ${optionSentence(option, plan)}`).join("\n");
}

/**
 * The template explanation of an applied fix option: what it did, then one line per changed build as in
 * changeExplanation, then the builds that are still not Clear. `diffs` compares the results before and after the fix,
 * and `result` is the result after it. For VNL-2072's first option in the sample:
 * "The fix ships 56 OPT-SR8 from Reno to Venlo, arriving Thu Dec 17, for VNL-2072."
 * "VNL-2071 (AMS-H1) is still Short, 1 day late (before: 9 days late): OPT-SR8 is covered on Thu Dec 17, so the
 * earliest start is Sat Dec 19."
 * "VNL-2072 (FRA-H2) is now Clear."
 * "Still late: RNO-1044 (LAX-H3), 5 days late on likely dates; VNL-2071 (AMS-H1), 1 day late; VNL-2073 (AMS-H1), 2
 * days late."
 *
 * When every build is Clear the last line is "Every build is now Clear."
 */
export function fixExplanation(
  option: FixOption,
  diffs: readonly BuildDiff[],
  plan: Plan,
  result: CalculatedResult,
): string {
  const did =
    option.action.type === "transfer"
      ? `The fix ships ${transferText(option.action, plan)}, arriving ${formatDateShort(option.action.arrivalDate)}, ` +
        `for ${option.buildId}.`
      : `The fix puts ${option.buildId} first in line for ${option.action.partId} in ` +
        `${partnerCity(plan, option.action.partnerId)}.`;

  const late = Object.keys(result.builds)
    .sort(compareText)
    .map((id) => ({ id, head: headline(result.builds[id]) }))
    .filter(({ head }) => head.status !== "Clear")
    .map(({ id, head }) => `${buildLabel(plan, id)}, ${lateText(head)}`);
  const still = late.length === 0 ? "Every build is now Clear." : `Still late: ${late.join("; ")}.`;

  return [did, changeExplanation(diffs, plan, result), still].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// The weekly review
// ---------------------------------------------------------------------------------------------------------------

/** A fix option the planner applied since the last review, for the review's "What changed" part. */
export interface ReviewDecision {
  /** The build the option was chosen for. */
  readonly buildId: string;
  readonly action: OptionAction;
}

/** What the review template is written from. Every value comes from the review's compare step. */
export interface ReviewDraftInput {
  /** The current plan, for names and sites. */
  readonly plan: Plan;
  /** diff(baseline, current). */
  readonly diffs: readonly BuildDiff[];
  /** The decisions made since the last review, oldest first. */
  readonly decisions: readonly ReviewDecision[];
  /** reviewAsks(...). */
  readonly asks: readonly Ask[];
}

/** The label of the review's first part, on its own line. REVIEW_SYSTEM asks the model for the same label. */
export const REVIEW_CHANGED_LABEL = "What changed since last week";

/** The label of the review's second part, on its own line. */
export const REVIEW_ASKS_LABEL = "Asks";

/**
 * The weekly review template, in the two labeled parts the model is asked for. Under "What changed since last week",
 * one "- " line per diff entry, then one per decision. Under "Asks", one "- " line per ask. A blank line separates the
 * parts. For the demo review in the sample:
 *
 * ```
 * What changed since last week
 * - RNO-1044 (LAX-H3) went from Clear to At risk: 5 days late on likely dates, held up by PDU-3P.
 * - VNL-2071 (AMS-H1) went from Clear to Short: 1 day late, held up by OPT-SR8.
 * - VNL-2073 (AMS-H1) went from Clear to Short: 2 days late, held up by OPT-SR8.
 * - Decided to ship 56 OPT-SR8 from Reno to Venlo for VNL-2072, arriving Thu Dec 17.
 *
 * Asks
 * - Prismline Optics: please confirm the dates for PO-4471.
 * - Kestrand Power: please confirm the dates for PO-4480.
 * - Basalt Integration: please ship 56 OPT-SR8 to Lowmoor Systems (Venlo) to arrive Thu Dec 17.
 * ```
 *
 * An empty part gets one line: "- Nothing changed since last week." or "- No asks this week."
 */
export function reviewDraft(input: ReviewDraftInput): string {
  const { plan } = input;
  const changed = [
    ...input.diffs.map((d) => reviewDiffLine(d, plan)),
    ...input.decisions.map((d) => decisionLine(d, plan)),
  ];
  const asks = input.asks.map((a) => askLine(a, plan));
  return [
    REVIEW_CHANGED_LABEL,
    ...(changed.length > 0 ? changed : ["- Nothing changed since last week."]),
    "",
    REVIEW_ASKS_LABEL,
    ...(asks.length > 0 ? asks : ["- No asks this week."]),
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Notices and short replies
// ---------------------------------------------------------------------------------------------------------------

/** Why model-written text is unavailable: the Budget_Guard refused, Workers AI's daily allowance is used up, the call
 * failed or timed out, or a turn limit refused it. */
export type UnavailableReason = "budget" | "quota" | "error" | "rate";

/**
 * The notice shown in place of model-written text (Requirement 16.2), for example: "Written explanations are
 * unavailable right now (daily limit reached, resets at 00:00 UTC). Every number on this page is still calculated."
 * With `resetsAt`, a budget or quota notice names the day: "resets at 00:00 UTC on Thu Dec 10".
 */
export function modelUnavailableNotice(reason: UnavailableReason, resetsAt?: IsoDate): string {
  const resets = `resets at 00:00 UTC${resetsAt === undefined ? "" : ` on ${formatDateShort(resetsAt)}`}`;
  const why: Record<UnavailableReason, string> = {
    budget: `daily limit reached, ${resets}`,
    quota: `daily AI allowance used up, ${resets}`,
    error: "the model call failed",
    rate: "too many requests this minute",
  };
  return (
    `Written explanations are unavailable right now (${why[reason]}). ` +
    "Every number on this page is still calculated."
  );
}

/**
 * The notice for a refused request or turn (Requirement 17.4): "Too many requests. Try again in 60 seconds." The
 * seconds are rounded up, and at least 1. A value that isn't a finite number reads as 60.
 */
export function rateLimitNotice(seconds: number): string {
  const s = Number.isFinite(seconds) ? Math.max(1, Math.ceil(seconds)) : 60;
  return `Too many requests. Try again in ${plural(s, "second")}.`;
}

/**
 * "No fix found: {reason}." The engine's reasons are sentences ("No other partner has 56 OPT-SR8 on hand."), so a
 * trailing period is dropped and a leading capital is lowered when the first word is an ordinary word (a capital and
 * then a lower-case letter). An id at the start, such as "VNL-2072", is kept as it is.
 */
export function noFixMessage(reason: string): string {
  let text = reason.trim().replace(/\.+$/, "");
  if (/^[A-Z][a-z]/.test(text)) text = text.charAt(0).toLowerCase() + text.slice(1);
  return text === "" ? "No fix found." : `No fix found: ${text}.`;
}

/** The notice under an explanation that was replaced by the template text (Requirement 10.5). */
export function replacedNotice(): string {
  return (
    "The written explanation used numbers that are not in the plan, so it was replaced with the calculated " +
    "summary."
  );
}

/** The reply to a message that is neither a plan update nor a question. */
export function otherReply(): string {
  return (
    "I can read a supplier or partner update you paste here, show what I understood, and recalculate the builds " +
    "once you apply it. You can also ask about a build, a supplier, or what changed since the last review."
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Sentences
// ---------------------------------------------------------------------------------------------------------------

// One line of a change or fix explanation.
function diffSentence(d: BuildDiff, plan: Plan, result: CalculatedResult): string {
  const label = buildLabel(plan, d.buildId);
  const { before, after } = d;
  if (after === null) return `${d.buildId} is no longer in the plan.`;

  const same = before !== null && before.status === after.status;
  const verb = same ? "is still" : "is now";
  if (after.status === "Clear") return `${label} ${verb} Clear.`;

  if (after.daysLate === null) {
    return `${label} ${verb} ${statusLabel(after.status)}, with no supply of ${after.gatingPart}.`;
  }

  let text = `${label} ${verb} ${statusLabel(after.status)}, ${lateText(after)}`;
  if (same && before.daysLate !== after.daysLate) text += ` (before: ${formatDaysLate(before.daysLate)})`;

  const build = Object.hasOwn(result.builds, d.buildId) ? result.builds[d.buildId] : undefined;
  const parts = build?.views[after.view].parts;
  const covered =
    parts !== undefined && after.gatingPart !== "" && Object.hasOwn(parts, after.gatingPart)
      ? parts[after.gatingPart].coveredDate
      : null;
  if (covered === null || after.earliestStart === null) return `${text}.`;
  return (
    `${text}: ${after.gatingPart} is covered on ${formatDateShort(covered)}, ` +
    `so the earliest start is ${formatDateShort(after.earliestStart)}.`
  );
}

// "9 days late", "5 days late on likely dates" or "no supply of OPT-SR8", from a headline.
function lateText(h: Headline): string {
  if (h.daysLate === null) return `no supply of ${h.gatingPart}`;
  return formatDaysLate(h.daysLate) + (h.view === "likely" ? " on likely dates" : "");
}

/**
 * One fix option in plain words, without its number: what it does, then its effect on every build whose promised
 * days late it changes, the selected build first. The lines of optionsExplanation are these sentences, numbered.
 */
export function optionSentence(option: FixOption, plan: Plan): string {
  const { action } = option;
  const what =
    action.type === "transfer"
      ? `Ship ${formatQty(action.qty)} ${action.partId} from ${partnerCity(plan, action.fromPartnerId)}, ` +
        `arriving ${formatDateShort(action.arrivalDate)}`
      : `Put ${option.buildId} first in line for ${action.partId} in ${partnerCity(plan, action.partnerId)}`;

  const selected = option.effects.filter((e) => e.buildId === option.buildId);
  const others = option.effects.filter((e) => e.buildId !== option.buildId);
  const ordered = [...selected, ...others];
  const effects = ordered
    .map((e, i) => (i === 0 ? `${e.buildId} goes ${fromTo(e, false)}` : `${e.buildId} ${fromTo(e, true)}`))
    .join(", ");

  let text = effects === "" ? `${what}.` : `${what}: ${effects}.`;
  if (action.type === "transfer") text += ` No ${partnerCity(plan, action.fromPartnerId)} build gets later.`;
  else if (others.length === 0) text += " Nothing else changes.";
  return text;
}

// "from 6 days late to on time", or "from 9 to 1" when `compact` and both sides are a number of days late.
function fromTo(e: OptionEffect, compact: boolean): string {
  const a = e.beforeDaysLate;
  const b = e.afterDaysLate;
  if (compact && a !== null && b !== null && a > 0 && b > 0) return `from ${formatQty(a)} to ${formatQty(b)}`;
  return `from ${formatDaysLate(a)} to ${formatDaysLate(b)}`;
}

// "56 OPT-SR8 from Reno to Venlo".
function transferText(action: Extract<OptionAction, { type: "transfer" }>, plan: Plan): string {
  const from = partnerCity(plan, action.fromPartnerId);
  const to = partnerCity(plan, action.toPartnerId);
  return `${formatQty(action.qty)} ${action.partId} from ${from} to ${to}`;
}

// One "- " line of the review's "What changed" part for a changed build.
function reviewDiffLine(d: BuildDiff, plan: Plan): string {
  const label = buildLabel(plan, d.buildId);
  const { before, after } = d;
  if (after === null) return `- ${d.buildId} was removed from the plan.`;
  const now = standing(after, before);
  if (before === null) {
    return after.status === "Clear"
      ? `- ${label} was added and is Clear.`
      : `- ${label} was added: ${statusLabel(after.status)}, ${now}.`;
  }
  if (before.status !== after.status) {
    const moved = `- ${label} went from ${statusLabel(before.status)} to ${statusLabel(after.status)}`;
    return now === "" ? `${moved}.` : `${moved}: ${now}.`;
  }
  const still = `- ${label} is still ${statusLabel(after.status)}`;
  return now === "" ? `${still}.` : `${still}: ${now}.`;
}

// Where a build stands in its headline: "1 day late, held up by OPT-SR8", with the earlier days late and gating part
// in brackets when the status didn't change but they did. Empty for a Clear build.
function standing(after: Headline, before: Headline | null): string {
  if (after.status === "Clear") return "";
  const same = before !== null && before.status === after.status;
  if (after.daysLate === null) return `no supply of ${after.gatingPart}`;
  let text = lateText(after);
  if (same && before.daysLate !== after.daysLate) text += ` (before: ${formatDaysLate(before.daysLate)})`;
  if (after.gatingPart !== "") {
    text += `, held up by ${after.gatingPart}`;
    if (same && before.gatingPart !== "" && before.gatingPart !== after.gatingPart) {
      text += ` (before: ${before.gatingPart})`;
    }
  }
  return text;
}

// One "- " line of the review's "What changed" part for a decision.
function decisionLine(d: ReviewDecision, plan: Plan): string {
  const { action } = d;
  if (action.type === "transfer") {
    return (
      `- Decided to ship ${transferText(action, plan)} for ${d.buildId}, ` +
      `arriving ${formatDateShort(action.arrivalDate)}.`
    );
  }
  return `- Decided to put ${d.buildId} first in line for ${action.partId} in ${partnerCity(plan, action.partnerId)}.`;
}

// One "- " line of the review's "Asks" part.
function askLine(a: Ask, plan: Plan): string {
  if (a.kind === "confirm_dates") return `- ${supplierName(plan, a.supplierId)}: please confirm the dates for ${a.po}.`;
  return (
    `- ${partnerName(plan, a.fromPartnerId)}: please ship ${formatQty(a.qty)} ${a.partId} to ` +
    `${partnerLabel(plan, a.toPartnerId)} to arrive ${formatDateShort(a.arrivalDate)}.`
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------------------------

function findLot(plan: Plan, lotId: string): Lot | undefined {
  return plan.lots.find((l) => l.id === lotId);
}

// "PO-4471, OPT-SR8, Lowmoor Systems (Venlo)".
function lotLabel(plan: Plan, lot: Lot): string {
  return `${lot.id}, ${lot.partId}, ${partnerLabel(plan, lot.partnerId)}`;
}

// "Lowmoor Systems (Venlo)".
function partnerLabel(plan: Plan, partnerId: string): string {
  const p = plan.partners.find((x) => x.id === partnerId);
  return p === undefined ? partnerId : `${p.name} (${p.city})`;
}

// "Basalt Integration".
function partnerName(plan: Plan, partnerId: string): string {
  return plan.partners.find((x) => x.id === partnerId)?.name ?? partnerId;
}

// "Reno".
function partnerCity(plan: Plan, partnerId: string): string {
  return plan.partners.find((x) => x.id === partnerId)?.city ?? partnerId;
}

// "Prismline Optics".
function supplierName(plan: Plan, supplierId: string): string {
  return plan.suppliers.find((x) => x.id === supplierId)?.name ?? supplierId;
}

// "VNL-2071 (AMS-H1)", or the id alone when the plan doesn't have the build.
function buildLabel(plan: Plan, buildId: string): string {
  const b = plan.builds.find((x) => x.id === buildId);
  return b === undefined ? buildId : `${buildId} (${b.destSite})`;
}

// Plain text order by UTF-16 code units, the same on every machine and in every locale.
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
