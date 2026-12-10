// The protocol between the Plan_Agent and the Board_UI: the synced state, the callables' arguments and results, the
// chat messages and the broadcast messages (Requirement 15.1).
//
// Both sides import this file, so it has no imports and holds only types. The Board_UI never imports the engine:
// every view here is plain data, with dates as ISO strings ("YYYY-MM-DD") and a ready-made label next to each one
// ("Thu Dec 17"), so the client never needs to do date arithmetic or planning work. Timestamps are epoch
// milliseconds.
//
// The state is broadcast to every open tab on each change, so it is kept small: for the sample it is about 9 KB after
// load and about 20 KB with a Short build and its fix options selected. Chat messages are not in it. The client reads them with getChat() on connect and then from the broadcast messages.

/** A UTC calendar date, "YYYY-MM-DD". */
export type IsoDate = string;

/** Milliseconds since 1970-01-01T00:00:00Z. */
export type EpochMs = number;

/** A build's status. The label shown for each is in `statusLabel` fields: "Clear", "At risk", "Short". */
export type Status = "Clear" | "AtRisk" | "Short";

/** "promised" uses each supplier lot's promised date; "likely" uses its date plus the supplier's likely delay. */
export type PlanView = "promised" | "likely";

// ---------------------------------------------------------------------------------------------------------------
// The synced state
// ---------------------------------------------------------------------------------------------------------------

/** What every tab of one visitor shows. Only the Plan_Agent writes it; a write from a client is refused. */
export interface ClientState {
  /** Null while the visitor has no plan (Requirement 2.1). */
  plan: null | PlanHeader;
  /** One row per build, in the plan's order. Empty with no plan. */
  board: BoardRow[];
  /** "What changed since last review". Null with no plan or no approved review. */
  sinceReview: null | SinceReviewView;
  /** The selected build's detail, or null when no build is selected. */
  selected: null | BuildDetailView;
  /** The fix options of the selected build, when it is Short. Null otherwise. */
  options: null | OptionsView;
  /** The "What I understood" card waiting for Apply, Edit or Discard. */
  pendingCard: null | CardView;
  /** The builds the last applied change or fix changed, before and after (Requirement 8.10). */
  lastChange: null | { builds: BuildDiffView[] };
  /** The current or latest weekly review run. Null when none has run since the plan was loaded. */
  review: null | ReviewView;
  memory: MemoryView;
  /** Whether model-written text is available right now (Requirement 16). */
  ai: AiAvailability;
  schedule: ScheduleView;
  /** What the agent is doing, so the client can show progress and disable controls. */
  busy: null | BusyKind;
}

export type BusyKind = "loading" | "thinking" | "applying" | "reviewing";

/** The plan's header line, the sample email and the suggestion chips. */
export interface PlanHeader {
  /** The as-of date: today's UTC date (Requirement 5.6). */
  asOf: IsoDate;
  asOfLabel: string;
  /** The day the sample was loaded. The sample email and chips are dated from it. Null for a plan from elsewhere. */
  d0: IsoDate | null;
  /** Paste sample email puts this in the chat box (Requirement 9.7). Empty when there is no sample. */
  sampleEmail: string;
  /** The suggestion chips under the chat box (Requirement 9.5). */
  chips: string[];
}

export interface AiAvailability {
  available: boolean;
  reason: "ok" | "budget" | "quota" | "error" | "rate";
  /** The day the daily totals start again, at 00:00 UTC, for "budget" and "quota". */
  resetsAt?: IsoDate;
  /** When model-written text is expected back: 00:00 UTC on `resetsAt` for "budget" and "quota", 60 seconds after
   * the failure for "error". Set whenever `available` is false. The agent lifts the state on its next action after
   * this time; a client may treat the model as available once it has passed. */
  until?: EpochMs;
}

export interface ScheduleView {
  /** The weekly review schedule is off until the planner turns it on (Requirement 14.1). */
  on: boolean;
  nextRun: IsoDate | null;
  nextRunLabel: string | null;
}

// ---------------------------------------------------------------------------------------------------------------
// The board
// ---------------------------------------------------------------------------------------------------------------

/**
 * One build on the board (Requirements 5.1 to 5.3). The main columns come from the build's headline view: the likely
 * view for an At risk build and the promised view otherwise. When the two views give a different earliest start or
 * days late, `views` holds both, each labeled (Requirement 5.2).
 */
export interface BoardRow {
  buildId: string;
  partnerId: string;
  partnerName: string;
  partnerCity: string;
  /** "Lowmoor Systems (Venlo)". */
  partnerLabel: string;
  rackTypeId: string;
  rackTypeName: string;
  racks: number;
  /** "1 x NET-S3 (Network spine)". */
  racksLabel: string;
  destSite: string;
  label: string;
  /** 1 is the highest. */
  priority: number;
  status: Status;
  statusLabel: string;
  /** The view the main columns come from. */
  view: PlanView;
  /** The part that holds the build up in the headline view. Empty when the build needs no parts. */
  gatingPart: string;
  /** The part with no supply, when a part has none in the headline view (Requirement 5.3). */
  noSupplyPart: string | null;
  earliestStart: IsoDate | null;
  /** "Mon Dec 28", or "No supply of OPT-SR8" in place of the date (Requirement 5.3). */
  earliestStartLabel: string;
  daysLate: number | null;
  /** "on time", "9 days late" or "no supply". */
  daysLateLabel: string;
  plannedStart: IsoDate;
  plannedStartLabel: string;
  siteDate: IsoDate;
  siteDateLabel: string;
  projectedSiteDate: IsoDate | null;
  /** "Mon Dec 28", or "No supply". */
  projectedSiteDateLabel: string;
  /** Both views, when their earliest start or days late differ. Null when they agree. */
  views: null | { promised: RowViewCell; likely: RowViewCell };
}

/** A build's result in one view, for the board's two-view cell. */
export interface RowViewCell {
  view: PlanView;
  /** "On promised dates" or "On likely dates". */
  viewLabel: string;
  earliestStart: IsoDate | null;
  earliestStartLabel: string;
  daysLate: number | null;
  daysLateLabel: string;
  gatingPart: string;
  noSupplyPart: string | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Build detail
// ---------------------------------------------------------------------------------------------------------------

/** The selected build (Requirement 6). */
export interface BuildDetailView {
  buildId: string;
  partnerLabel: string;
  rackTypeId: string;
  rackTypeName: string;
  racks: number;
  priority: number;
  label: string;
  destSite: string;
  status: Status;
  statusLabel: string;
  plannedStart: IsoDate;
  plannedStartLabel: string;
  /** The planned start minus the partner's kit days. */
  needDate: IsoDate;
  needDateLabel: string;
  kitDays: number;
  siteDate: IsoDate;
  siteDateLabel: string;
  /** The build in each view. */
  promised: DetailViewCell;
  likely: DetailViewCell;
  /** One entry per part in the BOM, in part id order (Requirement 6.1). */
  parts: DetailPartView[];
  /** For an At risk build: the supplier record and likely delay that produced its likely date (Requirement 6.3). */
  likelyBasis: null | LikelyBasisView;
  /** "Fix options are calculated for Short builds." for a build that is not Short (Requirement 6.5). */
  optionsNote: string | null;
}

export interface DetailViewCell extends RowViewCell {
  projectedSiteDate: IsoDate | null;
  projectedSiteDateLabel: string;
}

/** One BOM part of the selected build. */
export interface DetailPartView {
  partId: string;
  description: string;
  supplierName: string;
  /** Racks times quantity per rack. */
  required: number;
  needDate: IsoDate;
  needDateLabel: string;
  promised: CoverView;
  likely: CoverView;
  /** The partner's stock on hand of the part on the as-of date. */
  onHand: number;
  /** The partner's open lots of the part, by date (Requirements 6.1, 6.2 and 6.4). */
  lots: DetailLotView[];
}

/** How one part is covered in one view. */
export interface CoverView {
  /** Null when cumulative supply never reaches the requirement (no supply). */
  coveredDate: IsoDate | null;
  /** "Thu Dec 17", or "No supply". */
  coveredDateLabel: string;
  /** What crossed the line: "Stock on hand", a lot id, or null for no supply. */
  coveredBy: string | null;
  /** True when the part is covered after the need date, or not at all. */
  late: boolean;
  /** True when this part is the build's gating part in this view. */
  gating: boolean;
}

export interface DetailLotView {
  lotId: string;
  po: string;
  kind: "supplier" | "transfer";
  /** The supplier's name for a supplier lot, null for a transfer. */
  supplierName: string | null;
  qty: number;
  /** The promised date (or a transfer's arrival date). */
  date: IsoDate;
  dateLabel: string;
  /** The promised date plus the supplier's likely delay; a transfer's own date. */
  likelyDate: IsoDate;
  likelyDateLabel: string;
  /** True when the date is before the as-of date. The lot counts as arriving on the as-of date (Requirement 6.4). */
  pastDue: boolean;
  /** "Past due: counted as arriving Wed Dec 9", or null. */
  pastDueLabel: string | null;
  /** True when this lot crossed the line for the build on promised dates. */
  coversPromised: boolean;
  /** True when this lot crossed the line for the build on likely dates. */
  coversLikely: boolean;
  /** The order's recorded dates, when it has had more than one (Requirement 6.2). Null otherwise. */
  dateHistory: null | DateHistoryView;
}

/** The dates recorded for one purchase order, first to last. */
export interface DateHistoryView {
  /** How many dates the order has had: 3 for PO-4480 in the sample. */
  count: number;
  /** "3 dates on this order". */
  countLabel: string;
  entries: {
    date: IsoDate;
    dateLabel: string;
    /** The day the order moved to this date; null for the first date. */
    changedOn: IsoDate | null;
    changedOnLabel: string | null;
  }[];
}

/** Why an At risk build's likely date is later than its promised date. */
export interface LikelyBasisView {
  /** The part that holds the build up on likely dates. */
  partId: string;
  supplier: SupplierRecordView;
  /** The lot that covers the part on likely dates, with its promised and likely dates. Null when none does. */
  lot: null | {
    lotId: string;
    date: IsoDate;
    dateLabel: string;
    likelyDate: IsoDate;
    likelyDateLabel: string;
  };
  /** Plain sentences, for example "PDU-3P comes from Kestrand Power, whose last 8 received lots arrived a median of
   * 9 days late. PO-4480 is promised for Tue Jan 5, so its likely date is Thu Jan 14." */
  text: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Fix options
// ---------------------------------------------------------------------------------------------------------------

/** The fix options of one Short build (Requirements 11.9 and 11.10). */
export interface OptionsView {
  buildId: string;
  /** Best first. Empty when no fix was found. */
  items: OptionView[];
  /** The engine's reason, when `items` is empty. */
  noFixReason?: string;
  /** "No fix found: {reason}.", when `items` is empty. */
  noFixText?: string;
}

export interface OptionView {
  /** The engine's option id, passed back to applyOption. */
  optionId: string;
  /** 1 for the best option. */
  rank: number;
  type: "transfer" | "first_in_line";
  /** "Transfer" or "First in line". */
  typeLabel: string;
  /** "Ship 56 OPT-SR8 from Reno, arriving Thu Dec 17" or "Put VNL-2072 first in line for OPT-SR8 in Venlo". */
  title: string;
  /** The option's effects in plain sentences, shown under the title in the options panel: "VNL-2072 goes from 6 days
   * late to on time, VNL-2071 from 9 to 1. No Reno build gets later." */
  summary: string;
  /** The question the confirmation dialog asks before Apply, stating the option's effect (Requirement 11.12): "Ship
   * 56 OPT-SR8 from Reno to Venlo, arriving Thu Dec 17? VNL-2072 goes from 6 days late to on time, VNL-2071 from 9
   * to 1. No Reno build gets later." */
  confirmText: string;
  /** True for a transfer, which ships parts. */
  shipment: boolean;
  /** The selected build is on time with the option applied. */
  selectedOnTime: boolean;
  /** Every build whose promised days late the option changes, selected build first. */
  effects: EffectView[];
}

export interface EffectView {
  buildId: string;
  before: { status: Status; statusLabel: string; daysLate: number | null; daysLateLabel: string };
  after: { status: Status; statusLabel: string; daysLate: number | null; daysLateLabel: string };
}

// ---------------------------------------------------------------------------------------------------------------
// What changed
// ---------------------------------------------------------------------------------------------------------------

/** One build in its headline view, for a before-and-after line. */
export interface HeadlineView {
  status: Status;
  statusLabel: string;
  view: PlanView;
  daysLate: number | null;
  /** "on time", "5 days late on likely dates" or "no supply of OPT-SR8". */
  daysLateLabel: string;
  gatingPart: string;
  earliestStart: IsoDate | null;
  earliestStartLabel: string;
  projectedSiteDate: IsoDate | null;
  projectedSiteDateLabel: string;
}

/** One build whose status or days late differ, or whose gating part differs while it is At risk or Short. */
export interface BuildDiffView {
  buildId: string;
  destSite: string | null;
  /** Null when the build was added. */
  before: HeadlineView | null;
  /** Null when the build was removed. */
  after: HeadlineView | null;
  /** What differs: "status", "daysLate", "gatingPart", or "added" / "removed". */
  changed: string[];
  /** "RNO-1044 (LAX-H3) went from Clear to At risk: 5 days late on likely dates, held up by PDU-3P." */
  text: string;
}

/** The "What changed since last review" panel (Requirements 12.2 to 12.4). */
export interface SinceReviewView {
  /** The day the last review was approved. */
  reviewDate: IsoDate;
  reviewDateLabel: string;
  builds: BuildDiffView[];
  /** The lot date changes, applied changes and decisions recorded since that review, oldest first. */
  events: EventView[];
}

export type EventView = LotDateEventView | ChangeEventView | DecisionEventView;

/** A lot that moved to a new date. */
export interface LotDateEventView {
  kind: "lot_date";
  lotId: string;
  po: string;
  /** The lot's part, when the plan still has the lot. */
  partId: string | null;
  from: IsoDate;
  fromLabel: string;
  to: IsoDate;
  toLabel: string;
  changedOn: IsoDate;
  changedOnLabel: string;
  /** The new date's place among the order's dates: 3 for "its third date". */
  dateNumber: number;
  /** "PO-4480 (PDU-3P) moved from Tue Dec 29 to Tue Jan 5 on Sun Dec 6, its third date." */
  text: string;
}

/** A change card that was applied. */
export interface ChangeEventView {
  kind: "change";
  cardId: string;
  at: EpochMs;
  atLabel: string;
  /** One plain line per change. */
  lines: string[];
  text: string;
}

/** A fix option that was applied. */
export interface DecisionEventView {
  kind: "decision";
  decisionId: string;
  at: EpochMs;
  atLabel: string;
  buildId: string;
  text: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------------------------------------------

/** The memory panel (Requirement 12.1). */
export interface MemoryView {
  lastReview: null | { date: IsoDate; dateLabel: string; summary: string };
  suppliers: SupplierRecordView[];
  /** Newest first. */
  decisions: DecisionView[];
  /** Applied change cards, newest first, each with the text it came from. */
  changes: ChangeLogView[];
}

/** A supplier's delivery record: its last 8 received lots. */
export interface SupplierRecordView {
  supplierId: string;
  name: string;
  /** Days late at receipt of the last 8 received lots, oldest first. */
  daysLate: number[];
  /** The median of `daysLate`, or null with no receipts. */
  median: number | null;
  /** How many of them arrived on or before the first promised date. */
  onTime: number;
  /** The supplier's likely delay in days: the median rounded up, or 0 with fewer than 4 receipts. */
  likelyDelay: number;
  /** True when likely dates are later than promised dates for this supplier's lots. */
  likelyApplies: boolean;
  /** "Last 8 lots: 0, 0, 6, 9, 9, 10, 12, 16 days late. Median 9, 2 on time. Likely dates add 9 days." */
  text: string;
}

export interface DecisionView {
  decisionId: string;
  at: EpochMs;
  atLabel: string;
  buildId: string;
  type: "transfer" | "first_in_line";
  typeLabel: string;
  /** "Ship 56 OPT-SR8 from Reno to Venlo for VNL-2072, arriving Thu Dec 17." */
  text: string;
}

export interface ChangeLogView {
  cardId: string;
  at: EpochMs;
  atLabel: string;
  /** One plain line per change. */
  lines: string[];
  /** The pasted text the changes came from, cut to 600 characters. Empty for a card filled in by hand. */
  sourceText: string;
  sourceTruncated: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// The change card
// ---------------------------------------------------------------------------------------------------------------

/** One proposed change, with the model's field names. Every field but `type` is optional; see the change checks. */
export interface ChangeFields {
  type: "lot_date" | "lot_split" | "lot_qty" | "lot_received" | "new_lot" | "build_start" | "build_racks";
  lot?: { po: string; part?: string; partner?: string; current_date?: string };
  new_date?: string;
  splits?: { qty: number; date: string }[];
  new_qty?: number;
  qty?: number;
  date?: string;
  po?: string;
  part?: string;
  partner?: string;
  build?: string;
  racks?: number;
}

/** One failed plan check on a card. */
export interface CheckView {
  /** The change's position on the card, from 0. */
  index: number;
  /** UNKNOWN_ID, AMBIGUOUS_LOT, NO_OPEN_LOT, QTY_NOT_POSITIVE_INT, BAD_DATE, DATE_OUT_OF_RANGE, SPLIT_SUM,
   * RECEIVED_OVER_OPEN, MISSING_FIELD or TOO_MANY_CHANGES. */
  code: string;
  /** The field that failed, such as "new_date" or "splits[1].qty". */
  field?: string;
  message: string;
}

/** The "What I understood" card (Requirements 7.12 and 8.1). */
export interface CardView {
  cardId: string;
  createdAt: EpochMs;
  /** The text the changes came from, cut to 600 characters. "Entered by hand" for a card started with manualCard. */
  sourceText: string;
  sourceTruncated: boolean;
  /** True for an empty card to fill in by hand: offered when the model is unavailable or couldn't read the message
   * (Requirement 16.3), or started with manualCard. */
  manual: boolean;
  /** The changes as stored, for the Edit form. */
  changes: ChangeFields[];
  /** One plain line per change, in the same order. */
  lines: string[];
  /** Every failed check. Apply stays disabled while there are any. */
  checks: CheckView[];
  applyEnabled: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// The weekly review
// ---------------------------------------------------------------------------------------------------------------

/**
 * A review run's status. "running" covers the steps before the draft is saved and the publish step after Approve;
 * "waiting" is waiting for Approve or Reject. The rest are endings: "published" (the new baseline), "rejected",
 * "expired" (no decision within 7 days), "failed" (a step failed after its retries), and "discarded" (stopped by
 * Reset or Load sample).
 */
export type ReviewStatus = "running" | "waiting" | "published" | "rejected" | "expired" | "failed" | "discarded";

/**
 * A step's status on screen (Requirement 13.5). "waiting" is the approval step's "waiting for approval". "skipped" is
 * a step that did not run: the second draft when the first passed, and the steps after an ending.
 */
export type StepStatus = "queued" | "running" | "done" | "failed" | "waiting" | "skipped";

/** The Review_Workflow's steps, in order. "approval" is the wait for approval; the others are workflow steps. */
export type ReviewStepId =
  | "snapshot"
  | "recalculate"
  | "compare"
  | "draft-1"
  | "draft-2"
  | "save-draft"
  | "approval"
  | "publish";

export interface StepView {
  id: ReviewStepId;
  /** "Snapshot the plan", "Recalculate", "Compare with the last review", "Write the draft", "Rewrite the draft if
   * needed", "Save the draft", "Wait for approval", "Publish". */
  label: string;
  status: StepStatus;
  /** "queued", "running", "done", "failed", "waiting for approval" or "skipped". */
  statusLabel: string;
}

/** The weekly review panel (Requirements 13.3, 13.5, 13.11 and 13.14). */
export interface ReviewView {
  reviewId: string;
  status: ReviewStatus;
  /** "Running", "Waiting for approval", "Published", "Rejected", "Expired", "Failed" or "Discarded". */
  statusLabel: string;
  /** One plain sentence about where the review stands, such as "The review stopped at "Write the draft". Nothing was
   * published." */
  text: string;
  /** True when the weekly schedule started the run. */
  scheduled: boolean;
  createdAt: EpochMs;
  /** The day the run started, "Wed Dec 9". */
  createdAtLabel: string;
  /** Every step in order, each queued until the workflow reports it. */
  steps: StepView[];
  /** The draft, once it is saved. The client shows it in an editable text area while `canApprove` is true. */
  draft?: string;
  /** True when the draft is the code-written template rather than model text. */
  usedTemplate?: boolean;
  /** "This draft was written from the calculated results, without the model.", when `usedTemplate`. */
  draftNote?: string;
  /** The approved text, once the review is published. */
  finalText?: string;
  publishedAt?: EpochMs;
  publishedAtLabel?: string;
  /** The step that failed, when `status` is "failed". */
  failedStep?: ReviewStepId;
  /** True while the draft waits for Approve or Reject. */
  canApprove: boolean;
  /** True once the run has ended, so Run weekly review starts a new one (the Run again button after a failure). */
  canRunAgain: boolean;
  /** The longest final text Approve accepts: 4,000 characters. */
  maxFinalChars: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Callables
// ---------------------------------------------------------------------------------------------------------------

/** Why a callable refused. */
export type ErrorCode =
  | "NO_PLAN"
  | "BAD_INPUT"
  | "UNKNOWN_BUILD"
  | "UNKNOWN_CARD"
  | "UNKNOWN_OPTION"
  | "UNKNOWN_REVIEW"
  | "INPUT_TOO_LONG"
  | "RATE_LIMITED"
  | "BUSY"
  | "STALE"
  | "CHECKS_FAILED"
  | "REVIEW_ACTIVE"
  | "INTERNAL";

/** What every state-changing callable returns. The state change itself arrives as a state update. */
export type Ack = { ok: true } | { ok: false; code: ErrorCode; message: string; retryAfterSec?: number };

/** The callables and their single argument. The client calls them as `client.call(name, [args])`. */
export interface CallableArgs {
  /** `replace` must be true when a plan exists (the client asks first, Requirement 2.6). */
  loadSample: { replace?: boolean };
  reset: undefined;
  /** Null clears the selection. */
  selectBuild: { buildId: string | null };
  sendMessage: { text: string };
  editCard: { cardId: string; changes: ChangeFields[] };
  applyCard: { cardId: string };
  discardCard: { cardId: string };
  manualCard: undefined;
  applyOption: { buildId: string; optionId: string };
  /** Starts a review, or shows the one that is running or waiting for approval (Requirements 13.1 to 13.3). */
  runReview: undefined;
  /** Only for the review waiting for approval. `finalText` is the edited draft: 1 to 4,000 characters, not blank. */
  approveReview: { reviewId: string; finalText: string };
  /** Only for the review waiting for approval. The last approved review stays the baseline (Requirement 13.13). */
  rejectReview: { reviewId: string };
  setSchedule: { on: boolean };
  getChat: undefined;
  getUsage: undefined;
}

/** What each callable returns. */
export interface CallableResults {
  loadSample: Ack;
  reset: Ack;
  selectBuild: Ack;
  sendMessage: Ack;
  editCard: Ack;
  applyCard: Ack;
  discardCard: Ack;
  manualCard: Ack;
  applyOption: Ack;
  runReview: Ack;
  approveReview: Ack;
  rejectReview: Ack;
  setSchedule: Ack;
  getChat: ChatMessage[];
  getUsage: UsageReport;
}

export type CallableName = keyof CallableArgs;

/** The visitor's model use today, for the smoke script. Numbers only, no text. */
export interface UsageReport {
  day: IsoDate;
  /** Neurons committed today by this visitor. */
  neurons: number;
  /** Neurons reserved by calls still running. */
  reserved: number;
  calls: number;
  /** The last 20 model calls, oldest first. */
  recent: {
    day: IsoDate;
    kind: string;
    promptTokens: number;
    completionTokens: number;
    neurons: number;
    ms: number;
    estimated: boolean;
  }[];
}

// ---------------------------------------------------------------------------------------------------------------
// Chat and broadcast messages
// ---------------------------------------------------------------------------------------------------------------

export interface ChatMessage {
  id: string;
  createdAt: EpochMs;
  role: "user" | "assistant";
  text: string;
  /**
   * What the message is. A planner's message is "update", "question" or "other" once it has been read, and
   * "message" when it was not read (rate limited, model unavailable, or unreadable). An assistant message is
   * "card" (a change card was offered; `meta.cardId` names it), "clarify" (the update matched more than one lot),
   * "answer", "explanation", "other" or "notice".
   */
  kind: string;
  meta?: {
    /** The explanation failed the fact check and was replaced by the template text (Requirement 10.5). */
    replaced?: boolean;
    /** The numbers in an answer that don't match the plan (Requirement 10.6). */
    unverifiedNumbers?: string[];
    /** The change card a "card" message offered. */
    cardId?: string;
  };
}

/**
 * A piece of streamed assistant text (an answer or an explanation). The client appends `delta` to the message with
 * `messageId`; the first delta for an id it hasn't seen starts a new assistant message at the end of the chat. Pieces
 * are gathered on the server and sent once about 40 characters have built up, or 50 ms after the first unsent one.
 * The stream ends with a "chat-final" or "chat-replaced" for the same id, whose stored text replaces the streamed
 * text: the full answer, the template explanation, or the model-unavailable notice.
 */
export interface ChatDeltaMessage {
  type: "chat-delta";
  messageId: string;
  delta: string;
}

/** A finished chat message: a user message, or an assistant message once its stream ends. */
export interface ChatFinalMessage {
  type: "chat-final";
  message: ChatMessage;
}

/** An explanation that failed the fact check, replaced by the template text (Requirement 10.5). `message.meta.replaced`
 * is true. */
export interface ChatReplacedMessage {
  type: "chat-replaced";
  message: ChatMessage;
  /** The notice to show with it: "The written explanation used numbers that are not in the plan, so it was replaced
   * with the calculated summary." */
  notice: string;
}

/** A plain notice, such as the model-unavailable or rate-limit notice. */
export interface NoticeMessage {
  type: "notice";
  level: "info" | "warning";
  text: string;
  code?: ErrorCode;
  retryAfterSec?: number;
}

/** Every message the Plan_Agent broadcasts besides state updates. */
export type ServerMessage = ChatDeltaMessage | ChatFinalMessage | ChatReplacedMessage | NoticeMessage;
