// What the Review_Workflow and the Plan_Agent exchange (Requirement 13): the workflow's parameters, the step names,
// the progress it reports, and the values passed over Durable Object RPC.
//
// Both sides import this file, so it holds only types and constants. Every value here crosses the Workflows engine
// or Durable Object RPC, so it is plain JSON-like data: no classes, functions or Maps.

import type { ReviewFacts } from "../ai/facts";
import type { Ask, TransferDecision } from "../engine/asks";
import type { BuildDiff } from "../engine/diff";
import type { CalculatedResult, IsoDate, LotDateEvent, Plan } from "../engine/types";
import type { ReviewStepId } from "../shared/protocol";
import type { ReviewDecision } from "../text/templates";

/** The Workflow binding in wrangler.jsonc. `runWorkflow` takes it, and callbacks carry it as the workflow name. */
export const REVIEW_WORKFLOW_BINDING = "REVIEW_WORKFLOW";

/**
 * The Plan_Agent's Durable Object binding. `runWorkflow` is given it, so the Workflow's callbacks and `this.agent`
 * reach the agent by this binding and the visitor's name, whatever the bundler does to class names.
 */
export const PLAN_AGENT_BINDING = "PlanAgent";

/** How long a draft waits for Approve or Reject before the review expires (Requirement 13.15). */
export const APPROVAL_TIMEOUT = "7 days";

/** The reason rejectReview sends with the rejection. waitForApproval reports it to onWorkflowError. */
export const REJECT_REASON = "Rejected by the planner";

/** A scheduled run without visitor activity in this many days uses the template draft (Requirement 14.3). */
export const IDLE_REVIEW_DAYS = 7;

/** The longest final text Approve accepts. */
export const MAX_FINAL_TEXT_CHARS = 4000;

/** Instance ids are "review-" and the review id, so a callback's instance id names its review without a lookup. */
export const INSTANCE_PREFIX = "review-";

/** The Workflow instance id of a review. */
export function instanceIdFor(reviewId: string): string {
  return `${INSTANCE_PREFIX}${reviewId}`;
}

/** The review id in an instance id made by instanceIdFor, or null for any other id. */
export function reviewIdOf(instanceId: string): string | null {
  return instanceId.startsWith(INSTANCE_PREFIX) && instanceId.length > INSTANCE_PREFIX.length
    ? instanceId.slice(INSTANCE_PREFIX.length)
    : null;
}

/** What runWorkflow passes. The SDK adds its own `__agent*` fields and strips them before `run()` sees them. */
export interface ReviewParams {
  reviewId: string;
  /** True when the weekly schedule started the run, false for Run weekly review. */
  scheduled: boolean;
}

/** The workflow's steps, in order. The approval step is the wait for approval, not a `step.do`. */
export const REVIEW_STEP_IDS: readonly ReviewStepId[] = Object.freeze([
  "snapshot",
  "recalculate",
  "compare",
  "draft-1",
  "draft-2",
  "save-draft",
  "approval",
  "publish",
]);

/**
 * What the workflow reports after each step. "skipped" is draft-2 when draft-1 passed. The agent maps these onto the
 * step list in `state.review.steps`.
 */
export type ReviewProgressStatus = "running" | "complete" | "error" | "waiting" | "skipped";

export interface ReviewProgress {
  step: ReviewStepId;
  status: ReviewProgressStatus;
}

/** Everything the review needs from the agent, read in the snapshot step. For the sample it is about 20 KB. */
export interface ReviewSnapshot {
  reviewId: string;
  /** Today's UTC date when the snapshot was taken. */
  asOf: IsoDate;
  plan: Plan;
  /** The day the last review was approved: its publish time's UTC date. A week before `asOf` when none was. */
  baselineDate: IsoDate;
  /** The calculated result stored with the last approved review, or null when there is none. */
  baselineResult: CalculatedResult | null;
  /** The lot date events applied after the baseline date, oldest first. */
  history: LotDateEvent[];
  /** The fix options applied after the last review was approved, oldest first, for the template. */
  decisions: ReviewDecision[];
  /** The same decisions' transfers, for the ship asks. */
  transfers: TransferDecision[];
  /** True when the visitor had activity in the last IDLE_REVIEW_DAYS days. */
  activeWithin7Days: boolean;
}

/** The compare step's output. */
export interface ReviewComparison {
  /** diff(baseline, current); empty with no baseline. */
  diffs: BuildDiff[];
  asks: Ask[];
  /** What the model writes the draft from. */
  facts: ReviewFacts;
  /** The code-written draft, used when the model can't write one. */
  template: string;
  /** The plan's ids, for the Fact_Checker. */
  ids: string[];
}

/** Why a draft is not model text that passed the Fact_Checker. "idle" is the template of Requirement 14.3. */
export type DraftReason = "budget" | "quota" | "timeout" | "error" | "unmatched" | "idle";

/** One draft step's output. A model failure is a result, never a thrown error. */
export interface DraftResult {
  /** True when `text` is the draft to save: model text that passed the Fact_Checker, or the template. */
  ok: boolean;
  text: string;
  /** The numbers and dates of a failed model draft that are not in the facts. */
  unmatched: string[];
  usedTemplate: boolean;
  reason: DraftReason | null;
}

/** What saveReviewDraft stores with the draft. */
export interface ReviewDraftRecord {
  text: string;
  usedTemplate: boolean;
  /** The calculated result the review compared. */
  result: CalculatedResult;
  diffs: BuildDiff[];
  asks: Ask[];
}

/** publishReview's answer: published (now or before), or the review is no longer active and nothing was written. */
export type PublishOutcome = "published" | "inactive";

/** How a review run ended. The workflow returns it and reports it with `step.reportComplete`. */
export interface ReviewOutcome {
  status: "published" | "rejected" | "expired" | "inactive";
}
