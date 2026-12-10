// The pure helpers behind the weekly review panel, the memory panel and the "Just changed" list (task 12.6).
//
// - reviewDisplay() turns the synced ReviewView (or its absence) into what the review panel shows: the status tag,
//   the one sentence about where the review stands, the steps, and which blocks are on (Requirements 13.3, 13.5,
//   13.11, 13.14, 13.15 and 21.2).
// - editorFill() decides when the draft goes into the editable text area: once per review, so a state update never
//   overwrites what the planner is typing.
// - decisionControls() decides when Approve and Reject are on.
// - supplierSummary(), whenLabel() and changeHeadline() write the memory panel's lines (Requirement 12.1).
// - diffFacts() splits one before-and-after build into the parts the "Just changed" list shows (Requirement 8.10).
//
// No DOM here, so the unit tests run it in Node and the server's tsconfig type-checks it. Dates are never computed:
// every date label comes from the server. The only formatting of a timestamp is its UTC time of day.

import type {
  BuildDiffView,
  ChangeLogView,
  MemoryView,
  ReviewView,
  StepStatus,
  StepView,
  SupplierRecordView,
} from "../src/shared/protocol";
import { TEXT, type ConnectionPhase } from "./ui-state";

function qty(n: number): string {
  return n.toLocaleString("en-US");
}

function days(n: number): string {
  return n === 1 ? "day" : "days";
}

/** The review and memory panels' fixed text (Requirement 21.2 and the design's state messages table). */
export const REVIEW_TEXT = {
  heading: "Weekly review",
  intro:
    "Run weekly review starts a workflow that snapshots the plan, recalculates it, compares it with the last " +
    "approved review and writes a draft. Then it waits for your approval. Nothing is published until you approve.",
  noReviews: TEXT.noReviews,
  running: "The workflow is running. Each step updates here as it reports back.",
  publishing: "Publishing the approved review…",
  waiting:
    "The draft is ready. Edit it if needed, then approve or reject it. Without a decision in 7 days, the review " +
    "expires.",
  rejected: "The review was rejected. The last approved review is still the baseline.",
  expired: "The review expired without approval.",
  failedNoStep: "The review stopped. Nothing was published.",
  discarded: "The review was stopped when the plan was reset or replaced. Nothing was published.",
  stepsHeading: "Steps",
  draftLabel: "Draft",
  draftHint: "Edit any line before you approve. The approved text is what gets published.",
  approve: "Approve and publish",
  reject: "Reject",
  runAgain: "Run again",
  rejectTitle: "Reject this review?",
  rejectText: "Nothing is published, and the last approved review stays the baseline for what changed.",
  rejectConfirm: "Reject review",
  publishedHeading: "Published review",
} as const;

export const MEMORY_TEXT = {
  heading: "What the app remembers",
  intro: "Stored in your plan and used by every calculation, answer and review.",
  lastReview: "Last approved review",
  suppliers: "Supplier records",
  likelyExplain:
    "A likely date is the promised date plus the supplier's median days late over its last 8 received lots, " +
    "rounded up. With fewer than 4 lots on record, likely dates match promised dates.",
  noSuppliers: "No suppliers in the plan.",
  decisions: "Decisions",
  noDecisions: "No decisions yet.",
  changes: "Change log",
  noChanges: "No changes yet.",
  fromMessage: "From the message",
  byHand: "Entered by hand.",
  truncated: "Cut to the first 600 characters.",
  justChanged: "Just changed",
  justChangedIntro: "The builds the last applied change or fix moved, before and after.",
  nothingMoved: "The last change didn't move any build's status, days late or gating part.",
} as const;

// ---------------------------------------------------------------------------------------------------------------
// The review panel
// ---------------------------------------------------------------------------------------------------------------

/** Where the review panel stands. "publishing" is a review that was approved and is being published. */
export type ReviewPhase =
  | "none"
  | "running"
  | "waiting"
  | "publishing"
  | "published"
  | "rejected"
  | "expired"
  | "failed"
  | "discarded";

/** The color family of the status tag next to the heading. The tag always carries its text too. */
export type ReviewTone = "neutral" | "active" | "waiting" | "good" | "bad";

export interface ReviewDisplay {
  phase: ReviewPhase;
  /** The tag next to the heading, or null with no review. */
  status: null | { label: string; tone: ReviewTone };
  /** "Started Wed Dec 9" or "Started Wed Dec 9 by the weekly schedule". Null with no review. */
  meta: string | null;
  /** The one sentence about where the review stands. */
  message: string;
  /** The intro about what the workflow does, shown before any review has run. */
  showIntro: boolean;
  /** Every step in order. Empty with no review. */
  steps: StepView[];
  /** The editable draft with Approve and Reject (Requirement 13.11). */
  showEditor: boolean;
  /** "This draft was written from the calculated results, without the model.", when the template was used. */
  draftNote: string | null;
  /** The published text and its date, once the review is published. */
  published: null | { text: string; dateLabel: string | null };
  /** The Run again button after a failed step (Requirement 13.14). */
  runAgain: boolean;
}

function phaseOf(review: ReviewView): ReviewPhase {
  if (review.status === "running") return review.draft === undefined ? "running" : "publishing";
  return review.status;
}

const TONES: Readonly<Record<ReviewPhase, ReviewTone>> = {
  none: "neutral",
  running: "active",
  publishing: "active",
  waiting: "waiting",
  published: "good",
  rejected: "neutral",
  expired: "neutral",
  failed: "bad",
  discarded: "neutral",
};

/** The label of the step that failed: the one named by `failedStep`, or else the first step marked failed. */
function failedLabel(review: ReviewView): string | null {
  const byId = review.failedStep === undefined ? undefined : review.steps.find((s) => s.id === review.failedStep);
  const step = byId ?? review.steps.find((s) => s.status === "failed");
  return step === undefined ? null : step.label;
}

function messageFor(phase: ReviewPhase, review: ReviewView): string {
  switch (phase) {
    case "none":
      return REVIEW_TEXT.noReviews;
    case "running":
      return REVIEW_TEXT.running;
    case "publishing":
      return REVIEW_TEXT.publishing;
    case "waiting":
      return REVIEW_TEXT.waiting;
    case "published":
      return review.publishedAtLabel === undefined
        ? "Published. It is now the baseline for what changed."
        : `Published on ${review.publishedAtLabel}. It is now the baseline for what changed.`;
    case "rejected":
      return REVIEW_TEXT.rejected;
    case "expired":
      return REVIEW_TEXT.expired;
    case "failed": {
      const label = failedLabel(review);
      return label === null ? REVIEW_TEXT.failedNoStep : `The review stopped at "${label}". Nothing was published.`;
    }
    case "discarded":
      return REVIEW_TEXT.discarded;
  }
}

/**
 * What the review panel shows for the current or latest review. With none in the state, it says that no review has
 * been published yet, or names the last approved one when the plan has one (the sample's baseline, for example).
 */
export function reviewDisplay(review: ReviewView | null, lastReview: MemoryView["lastReview"]): ReviewDisplay {
  if (review === null) {
    return {
      phase: "none",
      status: null,
      meta: null,
      message:
        lastReview === null
          ? REVIEW_TEXT.noReviews
          : `The last approved review is from ${lastReview.dateLabel}. Run weekly review to compare this week's plan ` +
            "with it.",
      showIntro: true,
      steps: [],
      showEditor: false,
      draftNote: null,
      published: null,
      runAgain: false,
    };
  }
  const phase = phaseOf(review);
  const showEditor = phase === "waiting" && review.canApprove && review.draft !== undefined;
  return {
    phase,
    status: { label: review.statusLabel, tone: TONES[phase] },
    meta: `Started ${review.createdAtLabel}${review.scheduled ? " by the weekly schedule" : ""}`,
    message: messageFor(phase, review),
    showIntro: false,
    steps: review.steps,
    showEditor,
    draftNote: showEditor && review.usedTemplate === true && review.draftNote !== undefined ? review.draftNote : null,
    published:
      phase === "published" && review.finalText !== undefined
        ? { text: review.finalText, dateLabel: review.publishedAtLabel ?? null }
        : null,
    runAgain: phase === "failed" && review.canRunAgain,
  };
}

/** The CSS class for a step's status. */
export function stepClass(status: StepStatus): string {
  return `step-${status}`;
}

/** The CSS class for the review status tag. */
export function toneClass(tone: ReviewTone): string {
  return `review-tag tone-${tone}`;
}

/**
 * Whether the editor takes the review's draft now. The draft goes in once per review: when the editor was last
 * filled for another review, or never. Afterwards the planner's text stays, including when an Approve that failed
 * puts the same review back to waiting.
 */
export function editorFill(
  filledFor: string | null,
  review: ReviewView | null,
): { fill: false } | { fill: true; reviewId: string; text: string } {
  if (review === null || !review.canApprove || review.draft === undefined) return { fill: false };
  if (filledFor === review.reviewId) return { fill: false };
  return { fill: true, reviewId: review.reviewId, text: review.draft };
}

export interface DecisionContext {
  phase: ConnectionPhase;
  canApprove: boolean;
  text: string;
  max: number;
  /** An Approve or Reject from this tab is still running. */
  pending: boolean;
}

/** Approve needs a connection, a review waiting for approval, and text that isn't blank or over the limit. */
export function decisionControls(c: DecisionContext): { approve: boolean; reject: boolean; over: boolean } {
  const ready = c.phase === "open" && c.canApprove && !c.pending;
  const over = c.text.length > c.max;
  return { approve: ready && !over && c.text.trim() !== "", reject: ready, over };
}

/** The line shown while the edited review is over the limit. */
export function reviewOverLimitText(max: number): string {
  return `${qty(max)} characters at most. Shorten the review to approve it.`;
}

// ---------------------------------------------------------------------------------------------------------------
// The memory panel
// ---------------------------------------------------------------------------------------------------------------

/** "9" or "7.5": a median of an even count can end in .5. */
function medianText(n: number): string {
  return Number.isInteger(n) ? qty(n) : n.toFixed(1);
}

export interface SupplierSummary {
  /** The accessible name of the row of numbers: "Days late at receipt of the last 8 lots, oldest first". */
  rowLabel: string;
  /** "Median 9 days late. 2 of 8 on time.", or "No received lots on record yet." */
  stats: string;
  /** "Likely dates add 9 days" or why they match the promised dates. */
  likely: string;
}

/** A supplier's record in short lines (Requirement 12.1). */
export function supplierSummary(r: SupplierRecordView): SupplierSummary {
  const n = r.daysLate.length;
  const rowLabel = `Days late at receipt of the last ${qty(n)} ${n === 1 ? "lot" : "lots"}, oldest first`;
  const stats =
    n === 0 || r.median === null
      ? "No received lots on record yet."
      : `Median ${medianText(r.median)} ${days(r.median)} late. ${qty(r.onTime)} of ${qty(n)} on time.`;
  let likely: string;
  if (r.likelyApplies) likely = `Likely dates add ${qty(r.likelyDelay)} ${days(r.likelyDelay)}`;
  else if (n < 4) likely = "Fewer than 4 lots on record, so likely dates match promised dates";
  else likely = "Likely dates match promised dates";
  return { rowLabel, stats, likely };
}

/** "14:32 UTC": the time of day of a timestamp, in UTC like every date in the app. */
export function timeOfDay(at: number): string {
  return `${new Date(at).toISOString().slice(11, 16)} UTC`;
}

/** "Wed Dec 9, 14:32 UTC": the server's date label with the time of day. */
export function whenLabel(atLabel: string, at: number): string {
  return Number.isFinite(at) ? `${atLabel}, ${timeOfDay(at)}` : atLabel;
}

/** The summary line of a change log entry: its first change, and how many more the card held. */
export function changeHeadline(entry: ChangeLogView): string {
  const [first, ...rest] = entry.lines;
  if (first === undefined) return "A change with no lines";
  return rest.length === 0 ? first : `${first} (and ${rest.length} more)`;
}

/** The approved review's text is shown in its own scroll box when it is longer than this. */
export const LONG_REVIEW_CHARS = 500;

// ---------------------------------------------------------------------------------------------------------------
// The "Just changed" list
// ---------------------------------------------------------------------------------------------------------------

export interface DiffFacts {
  /** The days late before and after, when the build is in both results. */
  daysLate: null | { before: string; after: string };
  /** The gating part: one value when it didn't change, two when it did. Null when neither result names one. */
  gating: null | { same: string } | { before: string; after: string };
}

/** The parts of one before-and-after build that the "Just changed" list shows after the status pills. */
export function diffFacts(d: BuildDiffView): DiffFacts {
  const { before, after } = d;
  const daysLate = before !== null && after !== null ? { before: before.daysLateLabel, after: after.daysLateLabel } : null;
  const from = before?.gatingPart ?? "";
  const to = after?.gatingPart ?? "";
  let gating: DiffFacts["gating"] = null;
  if (from !== "" && to !== "") gating = from === to ? { same: from } : { before: from, after: to };
  else if (from !== "" || to !== "") gating = { same: from !== "" ? from : to };
  return { daysLate, gating };
}
