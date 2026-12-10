// View models: the plain data the Board_UI shows, built from engine results and stored history (Requirements 5, 6,
// 11.9, 12.1 to 12.4 and 15.1).
//
// Everything here is a pure function of its inputs. Nothing reads the clock or storage: the Plan_Agent reads the plan
// and the history from SQLite, passes today's date in, and puts the result into its synced state. The output follows
// src/shared/protocol.ts: dates as ISO strings with a label next to each, so the client never needs the engine.
//
// Labels come from src/text/format.ts ("Thu Dec 17", "9 days late", "At risk"). Sentences name partners by city or
// by "name (city)", suppliers by name, and builds by id with their site ("RNO-1044 (LAX-H3)"). When the plan doesn't
// have a record, its id stands in for its name.

import type { CallRecord, CardRecord, ChatRecord, DecisionRecord, EpochMs, UsageRow } from "./store";
import { calculate } from "../engine/calculate";
import type { ChangeInput, OptionAction } from "../engine/changes";
import { addDays, isIsoDate, toDay } from "../engine/dates";
import { diff, headline } from "../engine/diff";
import type { BuildDiff, Headline } from "../engine/diff";
import { likelyDate, likelyDelay, MIN_RECEIPTS_FOR_LIKELY, supplierRecord } from "../engine/likely";
import { fixOptions } from "../engine/options";
import type { FixOption, FixOptionsResult, OptionEffect } from "../engine/options";
import type {
  Build,
  BuildResult,
  CalculatedResult,
  IsoDate,
  Lot,
  LotDateEvent,
  PartCoverage,
  Plan,
  View,
} from "../engine/types";
import { buildSample } from "../sample/sample";
import { todayUtc } from "../shared/clock";
import type {
  BoardRow,
  BuildDetailView,
  BuildDiffView,
  ChangeLogView,
  ChatMessage,
  ClientState,
  CoverView,
  DateHistoryView,
  DecisionView,
  DetailLotView,
  DetailPartView,
  DetailViewCell,
  EffectView,
  EventView,
  HeadlineView,
  LikelyBasisView,
  LotDateEventView,
  MemoryView,
  OptionsView,
  OptionView,
  PlanHeader,
  RowViewCell,
  SinceReviewView,
  SupplierRecordView,
  UsageReport,
} from "../shared/protocol";
import { formatDateShort, formatDaysLate, formatQty, listText, plural, statusLabel } from "../text/format";
import { noFixMessage, optionSentence } from "../text/templates";

/** Source text in the state is cut to this many characters, so the state stays small. */
export const SOURCE_TEXT_CHARS = 600;

/** The memory panel lists at most this many decisions and this many applied changes, the newest. */
export const MEMORY_LOG_ENTRIES = 20;

/** The since-review panel lists at most this many events, the newest. */
export const SINCE_REVIEW_EVENTS = 30;

/** The build detail lists at most this many open lots per part, the earliest. */
export const LOTS_PER_PART = 8;

/** getChat returns at most this many messages, the newest. */
export const CHAT_HISTORY = 100;

/** getUsage lists at most this many call records, the newest. */
export const USAGE_RECENT = 20;

/** The note shown in the detail of a build that is not Short (Requirement 6.5). */
export const OPTIONS_NOTE = "Fix options are calculated for Short builds.";

const VIEW_LABELS: Record<View, string> = { promised: "On promised dates", likely: "On likely dates" };

const OPTION_TYPE_LABELS: Record<OptionAction["type"], string> = {
  transfer: "Transfer",
  first_in_line: "First in line",
};

/** What a decision row stores in `details`. Task 9.7's applyOption writes it; the views read `action`. */
export interface DecisionDetails {
  readonly action: OptionAction;
  readonly optionId?: string;
  /** The transfer lot the decision added, for example "TR-1". */
  readonly lotId?: string;
}

/** The last approved review, as the views need it. */
export interface BaselineInput {
  readonly publishedAt: EpochMs;
  /** The review's final text. */
  readonly summary: string;
  /** The calculated result stored with the review. Null when none was stored. */
  readonly result: CalculatedResult | null;
}

/** Everything the plan's views are built from. */
export interface PlanViewInput {
  readonly plan: Plan;
  /** Today's UTC date. */
  readonly asOf: IsoDate;
  /** The day the sample was loaded, or null. */
  readonly d0: IsoDate | null;
  /** Every lot date event, oldest first. */
  readonly history: readonly LotDateEvent[];
  /** The last approved review, or null when none was approved. */
  readonly baseline: BaselineInput | null;
  /** The applied change cards, oldest first. */
  readonly cards: readonly CardRecord[];
  /** The decisions, oldest first. */
  readonly decisions: readonly DecisionRecord[];
  /** The build whose detail is shown, or null. */
  readonly selectedBuildId: string | null;
}

/** The part of the client state that comes from the plan. */
export type PlanViews = Pick<ClientState, "plan" | "board" | "sinceReview" | "selected" | "options" | "memory">;

// ---------------------------------------------------------------------------------------------------------------
// The whole state
// ---------------------------------------------------------------------------------------------------------------

/** The state of a visitor with no plan, no review and the model available. */
export function initialClientState(): ClientState {
  return {
    ...emptyPlanViews(),
    pendingCard: null,
    lastChange: null,
    review: null,
    ai: { available: true, reason: "ok" },
    schedule: { on: false, nextRun: null, nextRunLabel: null },
    busy: null,
  };
}

/** The plan views with no plan: an empty board and empty panels. */
export function emptyPlanViews(): PlanViews {
  return {
    plan: null,
    board: [],
    sinceReview: null,
    selected: null,
    options: null,
    memory: { lastReview: null, suppliers: [], decisions: [], changes: [] },
  };
}

/**
 * The plan views: the header, the board, the since-review panel, the selected build's detail and fix options, and the
 * memory panel. A selected build that is no longer in the plan is dropped. Fix options are calculated only when the
 * selected build is Short. The inputs are not changed.
 */
export function planViews(input: PlanViewInput): PlanViews {
  const { plan, asOf } = input;
  const result = calculate(plan, asOf);
  const selected =
    input.selectedBuildId === null ? null : buildDetail(plan, result, input.history, input.selectedBuildId);
  const options =
    selected !== null && selected.status === "Short"
      ? optionsView(fixOptions(plan, asOf, selected.buildId), plan)
      : null;
  return {
    plan: planHeader(asOf, input.d0),
    board: boardRows(plan, result),
    sinceReview:
      input.baseline === null
        ? null
        : sinceReviewView({
            plan,
            result,
            baseline: input.baseline,
            history: input.history,
            cards: input.cards,
            decisions: input.decisions,
          }),
    selected,
    options,
    memory: memoryView({ plan, baseline: input.baseline, cards: input.cards, decisions: input.decisions }),
  };
}

/** The header: the as-of date, and the sample email and chips dated from the load day. */
export function planHeader(asOf: IsoDate, d0: IsoDate | null): PlanHeader {
  const sample = d0 !== null && isIsoDate(d0) ? buildSample(d0) : null;
  return {
    asOf,
    asOfLabel: formatDateShort(asOf),
    d0,
    sampleEmail: sample?.sampleEmail ?? "",
    chips: sample === null ? [] : [...sample.chips],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The board
// ---------------------------------------------------------------------------------------------------------------

/** One row per build of the plan that has a result, in the plan's order (Requirements 5.1 to 5.3). */
export function boardRows(plan: Plan, result: CalculatedResult): BoardRow[] {
  return plan.builds
    .filter((b) => Object.hasOwn(result.builds, b.id))
    .map((b) => boardRow(b, plan, result.builds[b.id]));
}

function boardRow(build: Build, plan: Plan, res: BuildResult): BoardRow {
  const head = headline(res);
  const partner = plan.partners.find((p) => p.id === build.partnerId);
  const rackTypeName = plan.rackTypes.find((r) => r.id === build.rackTypeId)?.name ?? build.rackTypeId;
  const promised = rowCell(res, "promised");
  const likely = rowCell(res, "likely");
  const main = head.view === "likely" ? likely : promised;
  const differ =
    promised.earliestStart !== likely.earliestStart ||
    promised.daysLate !== likely.daysLate ||
    promised.noSupplyPart !== likely.noSupplyPart;
  return {
    buildId: build.id,
    partnerId: build.partnerId,
    partnerName: partner?.name ?? build.partnerId,
    partnerCity: partner?.city ?? "",
    partnerLabel: partnerLabel(plan, build.partnerId),
    rackTypeId: build.rackTypeId,
    rackTypeName,
    racks: build.racks,
    racksLabel: `${formatQty(build.racks)} x ${build.rackTypeId} (${rackTypeName})`,
    destSite: build.destSite,
    label: build.label,
    priority: build.priority,
    status: res.status,
    statusLabel: statusLabel(res.status),
    view: head.view,
    gatingPart: head.gatingPart,
    noSupplyPart: main.noSupplyPart,
    earliestStart: main.earliestStart,
    earliestStartLabel: main.earliestStartLabel,
    daysLate: main.daysLate,
    daysLateLabel: main.daysLateLabel,
    plannedStart: build.plannedStart,
    plannedStartLabel: formatDateShort(build.plannedStart),
    siteDate: build.siteDate,
    siteDateLabel: formatDateShort(build.siteDate),
    projectedSiteDate: head.projectedSiteDate,
    projectedSiteDateLabel: dateOrNoSupply(head.projectedSiteDate),
    views: differ ? { promised, likely } : null,
  };
}

function rowCell(res: BuildResult, view: View): RowViewCell {
  const v = res.views[view];
  // With no supply the engine leaves the dates null and makes the part with no supply the gating part.
  const noSupplyPart = v.earliestStart === null ? v.gatingPart : null;
  return {
    view,
    viewLabel: VIEW_LABELS[view],
    earliestStart: v.earliestStart,
    earliestStartLabel: v.earliestStart === null ? noSupplyText(v.gatingPart) : formatDateShort(v.earliestStart),
    daysLate: v.daysLate,
    daysLateLabel: formatDaysLate(v.daysLate),
    gatingPart: v.gatingPart,
    noSupplyPart,
  };
}

function detailCell(res: BuildResult, view: View): DetailViewCell {
  const v = res.views[view];
  return {
    ...rowCell(res, view),
    projectedSiteDate: v.projectedSiteDate,
    projectedSiteDateLabel: dateOrNoSupply(v.projectedSiteDate),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Build detail
// ---------------------------------------------------------------------------------------------------------------

/**
 * The detail of one build (Requirement 6): each BOM part with its required quantity, need date, covered date in both
 * views, and the stock and open lots that supply it, with past-due labels and each order's date history when it has
 * had more than one date. An At risk build also gets the supplier record behind its likely date, and a build that is
 * not Short gets the note that fix options are for Short builds. Null when the build isn't in the plan.
 *
 * `history` is every lot date event, oldest first.
 */
export function buildDetail(
  plan: Plan,
  result: CalculatedResult,
  history: readonly LotDateEvent[],
  buildId: string,
): BuildDetailView | null {
  const build = plan.builds.find((b) => b.id === buildId);
  if (build === undefined || !Object.hasOwn(result.builds, buildId)) return null;
  const res = result.builds[buildId];
  const kitDays = plan.partners.find((p) => p.id === build.partnerId)?.kitDays ?? 0;
  const needDate = addDays(build.plannedStart, -kitDays);
  const rackTypeName = plan.rackTypes.find((r) => r.id === build.rackTypeId)?.name ?? build.rackTypeId;

  return {
    buildId: build.id,
    partnerLabel: partnerLabel(plan, build.partnerId),
    rackTypeId: build.rackTypeId,
    rackTypeName,
    racks: build.racks,
    priority: build.priority,
    label: build.label,
    destSite: build.destSite,
    status: res.status,
    statusLabel: statusLabel(res.status),
    plannedStart: build.plannedStart,
    plannedStartLabel: formatDateShort(build.plannedStart),
    needDate,
    needDateLabel: formatDateShort(needDate),
    kitDays,
    siteDate: build.siteDate,
    siteDateLabel: formatDateShort(build.siteDate),
    promised: detailCell(res, "promised"),
    likely: detailCell(res, "likely"),
    parts: Object.keys(res.views.promised.parts).map((partId) =>
      detailPart(plan, result.asOf, history, build, res, partId),
    ),
    likelyBasis: res.status === "AtRisk" ? likelyBasis(plan, res) : null,
    optionsNote: res.status === "Short" ? null : OPTIONS_NOTE,
  };
}

function detailPart(
  plan: Plan,
  asOf: IsoDate,
  history: readonly LotDateEvent[],
  build: Build,
  res: BuildResult,
  partId: string,
): DetailPartView {
  const promised = res.views.promised.parts[partId];
  const likely = Object.hasOwn(res.views.likely.parts, partId) ? res.views.likely.parts[partId] : promised;
  const part = plan.parts.find((p) => p.id === partId);
  // The same sum the engine uses: every stock row of this partner and part above zero.
  const onHand = plan.stock
    .filter((s) => s.partnerId === build.partnerId && s.partId === partId && s.onHand > 0)
    .reduce((total, s) => total + s.onHand, 0);
  const lots = plan.lots
    .filter((l) => l.status === "open" && l.qtyOpen > 0 && l.partnerId === build.partnerId && l.partId === partId)
    .sort((a, b) => toDay(a.date) - toDay(b.date) || compareText(a.id, b.id))
    .slice(0, LOTS_PER_PART)
    .map((lot) => detailLot(plan, asOf, history, lot, promised, likely));

  return {
    partId,
    description: part?.description ?? "",
    supplierName: part === undefined ? "" : supplierName(plan, part.supplierId),
    required: promised.required,
    needDate: promised.needDate,
    needDateLabel: formatDateShort(promised.needDate),
    promised: coverView(promised, res.views.promised.gatingPart === partId),
    likely: coverView(likely, res.views.likely.gatingPart === partId),
    onHand,
    lots,
  };
}

function coverView(c: PartCoverage, gating: boolean): CoverView {
  const source = c.coveringSource;
  return {
    coveredDate: c.coveredDate,
    coveredDateLabel: dateOrNoSupply(c.coveredDate),
    coveredBy: source === null ? null : source.kind === "stock" ? "Stock on hand" : source.lotId,
    late: c.coveredDate === null || toDay(c.coveredDate) > toDay(c.needDate),
    gating,
  };
}

function detailLot(
  plan: Plan,
  asOf: IsoDate,
  history: readonly LotDateEvent[],
  lot: Lot,
  promised: PartCoverage,
  likely: PartCoverage,
): DetailLotView {
  const likelyOn = likelyDate(lot, plan.receipts);
  const pastDue = toDay(lot.date) < toDay(asOf);
  const covers = (c: PartCoverage): boolean => c.coveringSource?.kind === "lot" && c.coveringSource.lotId === lot.id;
  return {
    lotId: lot.id,
    po: lot.po,
    kind: lot.kind,
    supplierName: lot.kind === "supplier" ? supplierName(plan, lot.supplierId) : null,
    qty: lot.qtyOpen,
    date: lot.date,
    dateLabel: formatDateShort(lot.date),
    likelyDate: likelyOn,
    likelyDateLabel: formatDateShort(likelyOn),
    pastDue,
    pastDueLabel: pastDue ? `Past due: counted as arriving ${formatDateShort(asOf)}` : null,
    coversPromised: covers(promised),
    coversLikely: covers(likely),
    dateHistory: dateHistoryView(history, lot.po),
  };
}

/**
 * The dates recorded for one order, first to last: the old date of its first event (the date first promised), then
 * each new date, without repeats. The same count as distinctDatesForPo in ./store. Empty when the order has no
 * recorded date change. `history` is oldest first.
 */
export function orderDates(
  history: readonly LotDateEvent[],
  po: string,
): { date: IsoDate; changedOn: IsoDate | null }[] {
  const events = history.filter((e) => e.po === po);
  if (events.length === 0) return [];
  const out: { date: IsoDate; changedOn: IsoDate | null }[] = [{ date: events[0].oldDate, changedOn: null }];
  const seen = new Set<IsoDate>([events[0].oldDate]);
  for (const e of events) {
    if (seen.has(e.newDate)) continue;
    seen.add(e.newDate);
    out.push({ date: e.newDate, changedOn: e.changedAt });
  }
  return out;
}

function dateHistoryView(history: readonly LotDateEvent[], po: string): DateHistoryView | null {
  const dates = orderDates(history, po);
  if (dates.length <= 1) return null;
  return {
    count: dates.length,
    countLabel: `${plural(dates.length, "date")} on this order`,
    entries: dates.map((d) => ({
      date: d.date,
      dateLabel: formatDateShort(d.date),
      changedOn: d.changedOn,
      changedOnLabel: d.changedOn === null ? null : formatDateShort(d.changedOn),
    })),
  };
}

// Why an At risk build is late on likely dates: the supplier of its likely gating part, that supplier's record, and
// the covering lot's promised and likely dates.
function likelyBasis(plan: Plan, res: BuildResult): LikelyBasisView | null {
  const v = res.views.likely;
  const partId = v.gatingPart;
  if (partId === "" || !Object.hasOwn(v.parts, partId)) return null;
  const source = v.parts[partId].coveringSource;
  const lot = source?.kind === "lot" ? plan.lots.find((l) => l.id === source.lotId) : undefined;
  const supplierId = lot?.kind === "supplier" ? lot.supplierId : plan.parts.find((p) => p.id === partId)?.supplierId;
  if (supplierId === undefined) return null;

  const supplier = supplierRecordView(plan, supplierId);
  const lotView = lot === undefined ? null : basisLot(plan, lot);

  const count = supplier.daysLate.length;
  const sentences: string[] = [];
  if (count < MIN_RECEIPTS_FOR_LIKELY || supplier.median === null) {
    sentences.push(
      `${partId} comes from ${supplier.name}, which has ${plural(count, "received lot")} on record, so its likely ` +
        "dates equal its promised dates.",
    );
  } else {
    sentences.push(
      `${partId} comes from ${supplier.name}, whose last ${plural(count, "received lot")} arrived a median of ` +
        `${plural(supplier.median, "day")} late.`,
    );
    if (supplier.likelyDelay !== supplier.median) {
      sentences.push(`Rounded up, that is a likely delay of ${plural(supplier.likelyDelay, "day")}.`);
    }
  }
  if (lotView !== null && lot?.kind === "supplier") {
    sentences.push(`${lotView.lotId} is promised for ${lotView.dateLabel}, so its likely date is ${lotView.likelyDateLabel}.`);
  }
  return { partId, supplier, lot: lotView, text: sentences.join(" ") };
}

function basisLot(plan: Plan, lot: Lot): NonNullable<LikelyBasisView["lot"]> {
  const likelyOn = likelyDate(lot, plan.receipts);
  return {
    lotId: lot.id,
    date: lot.date,
    dateLabel: formatDateShort(lot.date),
    likelyDate: likelyOn,
    likelyDateLabel: formatDateShort(likelyOn),
  };
}

/** A supplier's record: its last 8 received lots' days late, the median, the on-time count and the likely delay. */
export function supplierRecordView(plan: Plan, supplierId: string): SupplierRecordView {
  const daysLate = supplierRecord(plan.receipts, supplierId).map((r) => r.daysLate);
  const median = medianOf(daysLate);
  const onTime = daysLate.filter((n) => n === 0).length;
  const delay = likelyDelay(plan.receipts, supplierId);

  let text: string;
  if (daysLate.length === 0 || median === null) {
    text = "No received lots on record, so likely dates equal promised dates.";
  } else {
    text =
      `Last ${plural(daysLate.length, "lot")}: ${daysLate.map(formatQty).join(", ")} days late. ` +
      `Median ${formatQty(median)}, ${formatQty(onTime)} on time.`;
    if (daysLate.length < MIN_RECEIPTS_FOR_LIKELY) {
      text += ` Fewer than ${MIN_RECEIPTS_FOR_LIKELY} received lots, so likely dates equal promised dates.`;
    } else if (delay > 0) {
      text += ` Likely dates add ${plural(delay, "day")}.`;
    } else {
      text += " Likely dates equal promised dates.";
    }
  }

  return {
    supplierId,
    name: supplierName(plan, supplierId),
    daysLate,
    median,
    onTime,
    likelyDelay: delay,
    likelyApplies: delay > 0,
    text,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Fix options
// ---------------------------------------------------------------------------------------------------------------

/** The fix options of one build, best first, or the reason none was found (Requirements 11.9 and 11.10). */
export function optionsView(result: FixOptionsResult, plan: Plan): OptionsView {
  if (result.options.length === 0) {
    const reason = result.noFixReason ?? `No option makes ${result.buildId} any less late.`;
    return { buildId: result.buildId, items: [], noFixReason: reason, noFixText: noFixMessage(reason) };
  }
  return { buildId: result.buildId, items: result.options.map((o, i) => optionView(o, i + 1, plan)) };
}

function optionView(option: FixOption, rank: number, plan: Plan): OptionView {
  const selected = option.effects.filter((e) => e.buildId === option.buildId);
  const others = option.effects.filter((e) => e.buildId !== option.buildId);
  const ordered = [...selected, ...others];
  // The panel shows the title above the summary, so the summary leaves out the title the sentence starts with.
  const title = optionTitle(option, plan);
  const sentence = optionSentence(option, plan);
  return {
    optionId: option.id,
    rank,
    type: option.type,
    typeLabel: OPTION_TYPE_LABELS[option.type],
    title,
    summary: sentence.startsWith(`${title}: `) ? sentence.slice(title.length + 2) : sentence,
    confirmText: optionConfirmText(option, ordered, plan),
    shipment: option.shipment,
    selectedOnTime: option.selectedOnTime,
    effects: ordered.map(effectView),
  };
}

/**
 * The question the confirmation dialog asks before an option is applied (Requirement 11.12): what the option does,
 * naming both ends of a transfer, then its effect on every build whose promised days late it changes, the selected
 * build first (`ordered`). The effect wording matches optionSentence. For VNL-2072 after the sample email: "Ship 56
 * OPT-SR8 from Reno to Venlo, arriving Thu Dec 17? VNL-2072 goes from 6 days late to on time, VNL-2071 from 9 to 1.
 * No Reno build gets later."
 */
function optionConfirmText(option: FixOption, ordered: readonly OptionEffect[], plan: Plan): string {
  const { action } = option;
  const question =
    action.type === "transfer"
      ? `Ship ${formatQty(action.qty)} ${action.partId} from ${partnerCity(plan, action.fromPartnerId)} to ` +
        `${partnerCity(plan, action.toPartnerId)}, arriving ${formatDateShort(action.arrivalDate)}?`
      : `Put ${option.buildId} first in line for ${action.partId} in ${partnerCity(plan, action.partnerId)}?`;
  const effects = ordered
    .map((e, i) => (i === 0 ? `${e.buildId} goes ${effectFromTo(e, false)}` : `${e.buildId} ${effectFromTo(e, true)}`))
    .join(", ");

  let text = effects === "" ? question : `${question} ${effects}.`;
  if (action.type === "transfer") text += ` No ${partnerCity(plan, action.fromPartnerId)} build gets later.`;
  else if (ordered.every((e) => e.buildId === option.buildId)) text += " Nothing else changes.";
  return text;
}

// "from 6 days late to on time", or "from 9 to 1" when `compact` and both sides are a number of days late.
function effectFromTo(e: OptionEffect, compact: boolean): string {
  const a = e.beforeDaysLate;
  const b = e.afterDaysLate;
  if (compact && a !== null && b !== null && a > 0 && b > 0) return `from ${formatQty(a)} to ${formatQty(b)}`;
  return `from ${formatDaysLate(a)} to ${formatDaysLate(b)}`;
}

function optionTitle(option: FixOption, plan: Plan): string {
  const { action } = option;
  if (action.type === "transfer") {
    return (
      `Ship ${formatQty(action.qty)} ${action.partId} from ${partnerCity(plan, action.fromPartnerId)}, ` +
      `arriving ${formatDateShort(action.arrivalDate)}`
    );
  }
  return `Put ${option.buildId} first in line for ${action.partId} in ${partnerCity(plan, action.partnerId)}`;
}

function effectView(e: OptionEffect): EffectView {
  return {
    buildId: e.buildId,
    before: {
      status: e.beforeStatus,
      statusLabel: statusLabel(e.beforeStatus),
      daysLate: e.beforeDaysLate,
      daysLateLabel: formatDaysLate(e.beforeDaysLate),
    },
    after: {
      status: e.afterStatus,
      statusLabel: statusLabel(e.afterStatus),
      daysLate: e.afterDaysLate,
      daysLateLabel: formatDaysLate(e.afterDaysLate),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// What changed
// ---------------------------------------------------------------------------------------------------------------

/** The diff entries as views, in the diff's order. Also used for the list after a change is applied. */
export function buildDiffViews(diffs: readonly BuildDiff[], plan: Plan): BuildDiffView[] {
  return diffs.map((d) => ({
    buildId: d.buildId,
    destSite: plan.builds.find((b) => b.id === d.buildId)?.destSite ?? null,
    before: d.before === null ? null : headlineToView(d.before),
    after: d.after === null ? null : headlineToView(d.after),
    changed: [...d.changed],
    text: diffText(d, plan),
  }));
}

function headlineToView(h: Headline): HeadlineView {
  return {
    status: h.status,
    statusLabel: statusLabel(h.status),
    view: h.view,
    daysLate: h.daysLate,
    daysLateLabel: lateText(h),
    gatingPart: h.gatingPart,
    earliestStart: h.earliestStart,
    earliestStartLabel: h.earliestStart === null ? noSupplyText(h.gatingPart) : formatDateShort(h.earliestStart),
    projectedSiteDate: h.projectedSiteDate,
    projectedSiteDateLabel: dateOrNoSupply(h.projectedSiteDate),
  };
}

// "5 days late on likely dates", "on time" or "no supply of OPT-SR8".
function lateText(h: Headline): string {
  if (h.daysLate === null) return `no supply of ${h.gatingPart}`;
  return formatDaysLate(h.daysLate) + (h.view === "likely" ? " on likely dates" : "");
}

// "5 days late on likely dates, held up by PDU-3P".
function standing(h: Headline): string {
  if (h.daysLate === null) return lateText(h);
  return h.gatingPart === "" ? lateText(h) : `${lateText(h)}, held up by ${h.gatingPart}`;
}

function diffText(d: BuildDiff, plan: Plan): string {
  const label = buildLabel(plan, d.buildId);
  const { before, after } = d;
  if (after === null) return `${label} was removed from the plan.`;
  if (before === null) {
    return after.status === "Clear"
      ? `${label} was added and is Clear.`
      : `${label} was added: ${statusLabel(after.status)}, ${standing(after)}.`;
  }
  if (before.status !== after.status) {
    const moved = `${label} went from ${statusLabel(before.status)} to ${statusLabel(after.status)}`;
    return after.status === "Clear" ? `${moved}.` : `${moved}: ${standing(after)}.`;
  }
  let text = `${label} is still ${statusLabel(after.status)}: ${lateText(after)}`;
  if (before.daysLate !== after.daysLate) text += ` (before: ${lateText(before)})`;
  if (after.gatingPart !== "") {
    text += `, held up by ${after.gatingPart}`;
    if (before.gatingPart !== "" && before.gatingPart !== after.gatingPart) text += ` (before: ${before.gatingPart})`;
  }
  return `${text}.`;
}

/** What the since-review panel is built from. */
export interface SinceReviewInput {
  readonly plan: Plan;
  /** calculate(plan, asOf). */
  readonly result: CalculatedResult;
  readonly baseline: BaselineInput;
  /** Every lot date event, oldest first. */
  readonly history: readonly LotDateEvent[];
  /** The applied change cards, oldest first. */
  readonly cards: readonly CardRecord[];
  /** The decisions, oldest first. */
  readonly decisions: readonly DecisionRecord[];
}

/**
 * "What changed since last review" (Requirements 12.2 to 12.4): the builds whose headline differs from the baseline,
 * and the lot date changes, applied cards and decisions recorded since the review, oldest first. A lot date change
 * counts when it was applied after the review's day, as in reviewAsks; cards and decisions count when they were made
 * after the review's publish time.
 */
export function sinceReviewView(input: SinceReviewInput): SinceReviewView {
  const { plan, baseline } = input;
  const reviewDate = todayUtc(baseline.publishedAt);
  const reviewDay = toDay(reviewDate);

  const keyed: { at: EpochMs; order: number; event: EventView }[] = [];
  input.history.forEach((e, i) => {
    if (toDay(e.changedAt) <= reviewDay) return;
    keyed.push({ at: toDay(e.changedAt) * 86_400_000, order: i, event: lotDateEventView(plan, input.history, e) });
  });
  for (const card of input.cards) {
    if (card.status !== "applied" || card.createdAt <= baseline.publishedAt) continue;
    const lines = card.changes.map(changeSummary);
    keyed.push({
      at: card.createdAt,
      order: keyed.length,
      event: {
        kind: "change",
        cardId: card.id,
        at: card.createdAt,
        atLabel: msLabel(card.createdAt),
        lines,
        text: `Applied: ${lines.join(" ")}`,
      },
    });
  }
  for (const d of input.decisions) {
    if (d.createdAt <= baseline.publishedAt) continue;
    keyed.push({
      at: d.createdAt,
      order: keyed.length,
      event: {
        kind: "decision",
        decisionId: d.id,
        at: d.createdAt,
        atLabel: msLabel(d.createdAt),
        buildId: d.buildId,
        text: `Decided: ${decisionText(d, plan)}`,
      },
    });
  }
  // A lot date event only has a day, so it sorts at 00:00 UTC of that day, before the cards and decisions of the day.
  keyed.sort((a, b) => a.at - b.at || a.order - b.order);

  return {
    reviewDate,
    reviewDateLabel: formatDateShort(reviewDate),
    builds:
      baseline.result === null ? [] : buildDiffViews(diff(baseline.result, input.result), plan),
    events: keyed.slice(-SINCE_REVIEW_EVENTS).map((k) => k.event),
  };
}

function lotDateEventView(plan: Plan, history: readonly LotDateEvent[], e: LotDateEvent): LotDateEventView {
  const dateNumber = orderDates(history, e.po).findIndex((d) => d.date === e.newDate) + 1;
  const partId = (plan.lots.find((l) => l.id === e.lotId) ?? plan.lots.find((l) => l.po === e.po))?.partId ?? null;
  const name = partId === null ? e.lotId : `${e.lotId} (${partId})`;
  const which = e.lotId === e.po ? `its ${ordinal(dateNumber)} date` : `the ${ordinal(dateNumber)} date on ${e.po}`;
  const fromLabel = formatDateShort(e.oldDate);
  const toLabel = formatDateShort(e.newDate);
  const changedOnLabel = formatDateShort(e.changedAt);
  return {
    kind: "lot_date",
    lotId: e.lotId,
    po: e.po,
    partId,
    from: e.oldDate,
    fromLabel,
    to: e.newDate,
    toLabel,
    changedOn: e.changedAt,
    changedOnLabel,
    dateNumber,
    text: `${name} moved from ${fromLabel} to ${toLabel} on ${changedOnLabel}, ${which}.`,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------------------------------------------

/** What the memory panel is built from. */
export interface MemoryInput {
  readonly plan: Plan;
  readonly baseline: BaselineInput | null;
  /** The applied change cards, oldest first. Cards with another status are skipped. */
  readonly cards: readonly CardRecord[];
  /** The decisions, oldest first. */
  readonly decisions: readonly DecisionRecord[];
}

/**
 * The memory panel (Requirement 12.1): the last approved review, each supplier's record, and the decision log and
 * change log, newest first, at most MEMORY_LOG_ENTRIES each.
 */
export function memoryView(input: MemoryInput): MemoryView {
  const { plan, baseline } = input;
  const reviewDate = baseline === null ? null : todayUtc(baseline.publishedAt);
  return {
    lastReview:
      baseline === null || reviewDate === null
        ? null
        : { date: reviewDate, dateLabel: formatDateShort(reviewDate), summary: baseline.summary },
    suppliers: plan.suppliers.map((s) => supplierRecordView(plan, s.id)),
    decisions: input.decisions
      .slice(-MEMORY_LOG_ENTRIES)
      .reverse()
      .map((d) => decisionView(d, plan)),
    changes: input.cards
      .filter((c) => c.status === "applied")
      .slice(-MEMORY_LOG_ENTRIES)
      .reverse()
      .map(changeLogView),
  };
}

function decisionView(d: DecisionRecord, plan: Plan): DecisionView {
  return {
    decisionId: d.id,
    at: d.createdAt,
    atLabel: msLabel(d.createdAt),
    buildId: d.buildId,
    type: d.optionType,
    typeLabel: OPTION_TYPE_LABELS[d.optionType],
    text: decisionText(d, plan),
  };
}

function changeLogView(card: CardRecord): ChangeLogView {
  const source = cut(card.sourceText);
  return {
    cardId: card.id,
    at: card.createdAt,
    atLabel: msLabel(card.createdAt),
    lines: card.changes.map(changeSummary),
    sourceText: source.text,
    sourceTruncated: source.truncated,
  };
}

/** A decision in plain words: "Ship 56 OPT-SR8 from Reno to Venlo for VNL-2072, arriving Thu Dec 17." */
export function decisionText(d: DecisionRecord, plan: Plan): string {
  const action = decisionAction(d.details);
  if (action === null) return `${OPTION_TYPE_LABELS[d.optionType]} for ${d.buildId}.`;
  if (action.type === "transfer") {
    return (
      `Ship ${formatQty(action.qty)} ${action.partId} from ${partnerCity(plan, action.fromPartnerId)} to ` +
      `${partnerCity(plan, action.toPartnerId)} for ${d.buildId}, arriving ${dateText(action.arrivalDate)}.`
    );
  }
  return `Put ${d.buildId} first in line for ${action.partId} in ${partnerCity(plan, action.partnerId)}.`;
}

/** The option action stored in a decision's details, or null when the details don't hold one. */
export function decisionAction(details: unknown): OptionAction | null {
  if (typeof details !== "object" || details === null || !("action" in details)) return null;
  const action = (details as { action: unknown }).action;
  if (typeof action !== "object" || action === null) return null;
  const a = action as Record<string, unknown>;
  if (
    a.type === "transfer" &&
    typeof a.partId === "string" &&
    typeof a.fromPartnerId === "string" &&
    typeof a.toPartnerId === "string" &&
    typeof a.qty === "number" &&
    typeof a.arrivalDate === "string"
  ) {
    return action as OptionAction;
  }
  if (a.type === "first_in_line" && typeof a.partId === "string" && typeof a.partnerId === "string") {
    return action as OptionAction;
  }
  return null;
}

/**
 * One stored change in plain words, from its own fields only, so it still reads correctly after the plan has moved
 * on: "PO-4471 (OPT-SR8) splits into 72 due Fri Dec 25 and 48 due Fri Jan 8."
 */
export function changeSummary(change: ChangeInput): string {
  const lot = change.lot === undefined ? "a lot" : change.lot.part ? `${change.lot.po} (${change.lot.part})` : change.lot.po;
  switch (change.type) {
    case "lot_date":
      return `${lot} moves to ${dateText(change.new_date)}.`;
    case "lot_split": {
      const parts = (change.splits ?? []).map((s) => `${qtyText(s.qty)} due ${dateText(s.date)}`);
      return `${lot} splits into ${parts.length > 0 ? listText(parts) : "several deliveries"}.`;
    }
    case "lot_qty":
      return `${lot} open quantity becomes ${qtyText(change.new_qty)}.`;
    case "lot_received":
      return `${lot}: ${qtyText(change.qty)} received on ${dateText(change.date)}.`;
    case "new_lot": {
      const what = change.part === undefined ? "" : ` ${change.part}`;
      const where = change.partner === undefined ? "" : ` to ${change.partner}`;
      return `${change.po ?? "A new PO"}: new delivery of ${qtyText(change.qty)}${what}${where} due ${dateText(change.date)}.`;
    }
    case "build_start":
      return `${change.build ?? "A build"} planned start moves to ${dateText(change.new_date)}.`;
    case "build_racks":
      return `${change.build ?? "A build"} rack count changes to ${qtyText(change.racks)}.`;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Chat and usage
// ---------------------------------------------------------------------------------------------------------------

/** A stored chat message as the client sees it: only the `replaced`, `unverifiedNumbers` and `cardId` fields of its
 * meta. */
export function chatMessageView(record: ChatRecord): ChatMessage {
  const meta: NonNullable<ChatMessage["meta"]> = {};
  if (record.meta.replaced === true) meta.replaced = true;
  if (Array.isArray(record.meta.unverifiedNumbers)) {
    meta.unverifiedNumbers = record.meta.unverifiedNumbers.filter((n): n is string => typeof n === "string");
  }
  if (typeof record.meta.cardId === "string") meta.cardId = record.meta.cardId;
  return {
    id: record.id,
    createdAt: record.createdAt,
    role: record.role,
    text: record.text,
    kind: record.kind,
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
}

/** Today's model use for one visitor, from the usage row and the newest call records. Numbers only. */
export function usageReport(day: IsoDate, row: UsageRow | null, recent: readonly CallRecord[]): UsageReport {
  const reserved = row === null ? 0 : Object.values(row.ledger.reserved).reduce((total, n) => total + n, 0);
  return {
    day,
    neurons: row?.ledger.committed ?? 0,
    reserved,
    calls: row?.calls ?? 0,
    recent: recent.slice(-USAGE_RECENT).map((r) => ({
      day: r.day,
      kind: r.kind,
      promptTokens: r.promptTokens,
      completionTokens: r.completionTokens,
      neurons: r.neurons,
      ms: r.ms,
      estimated: r.estimated,
    })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------

function noSupplyText(partId: string): string {
  return partId === "" ? "No supply" : `No supply of ${partId}`;
}

function dateOrNoSupply(d: IsoDate | null): string {
  return d === null ? "No supply" : formatDateShort(d);
}

// A date from a stored change, which may not be a real date if the card was never applied.
function dateText(d: string | undefined): string {
  if (d === undefined) return "an unknown date";
  return isIsoDate(d) ? formatDateShort(d) : d;
}

function qtyText(n: number | undefined): string {
  return typeof n === "number" && Number.isFinite(n) ? formatQty(n) : "an unknown quantity";
}

// The UTC date of a timestamp, as a label.
function msLabel(ms: EpochMs): string {
  return formatDateShort(todayUtc(ms));
}

function cut(text: string): { text: string; truncated: boolean } {
  return text.length <= SOURCE_TEXT_CHARS
    ? { text, truncated: false }
    : { text: text.slice(0, SOURCE_TEXT_CHARS), truncated: true };
}

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

// "third", or "11th", "22nd" past ten.
function ordinal(n: number): string {
  if (n >= 1 && n <= ORDINALS.length) return ORDINALS[n - 1];
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  const suffix = ["th", "st", "nd", "rd"][n % 10] ?? "th";
  return `${n}${suffix}`;
}

// The median (the mean of the two middle values for an even count), or null for an empty list.
function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// "Lowmoor Systems (Venlo)".
function partnerLabel(plan: Plan, partnerId: string): string {
  const p = plan.partners.find((x) => x.id === partnerId);
  return p === undefined ? partnerId : `${p.name} (${p.city})`;
}

// "Venlo".
function partnerCity(plan: Plan, partnerId: string): string {
  return plan.partners.find((x) => x.id === partnerId)?.city ?? partnerId;
}

function supplierName(plan: Plan, supplierId: string): string {
  return plan.suppliers.find((x) => x.id === supplierId)?.name ?? supplierId;
}

// "VNL-2071 (AMS-H1)".
function buildLabel(plan: Plan, buildId: string): string {
  const b = plan.builds.find((x) => x.id === buildId);
  return b === undefined ? buildId : `${buildId} (${b.destSite})`;
}

// Plain text order by UTF-16 code units, the same on every machine and in every locale.
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
