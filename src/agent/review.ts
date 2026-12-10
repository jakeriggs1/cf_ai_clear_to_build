// The Plan_Agent's side of the weekly review (Requirements 13 and 14.3): the snapshot the Review_Workflow starts
// from, the step list on screen, and the review panel's view.
//
// The step list follows the workflow's progress reports (src/workflow/review-workflow.ts), with two rules that keep
// it right when reports repeat or go missing:
// - A step only moves forward: queued, then running, then waiting, then done, failed or skipped. A Workflow replays
//   `run()` from the start after each wake-up, so it sends the reports of steps that are already done again; those
//   change nothing.
// - A report for a step settles every earlier step that hasn't finished: a queued second draft becomes skipped, and
//   any other unfinished step becomes done, since the workflow only reaches a step after the ones before it. So one
//   lost report (reportProgress is best effort) can't leave a step showing "running".
// The agent's RPC methods that end a review (saveReviewDraft, publishReview, markReview) set the steps themselves,
// so the final state never depends on a progress report.
//
// Everything below the snapshot is a pure function of its inputs.

import { decisionAction } from "./view";
import { getMeta, getReview, latestPublished, listDecisions, listLotEvents, loadPlan } from "./store";
import type { ReviewRecord } from "./store";
import type { TransferDecision } from "../engine/asks";
import { addDays } from "../engine/dates";
import { todayUtc } from "../shared/clock";
import type { EpochMs, ReviewStatus, ReviewStepId, ReviewView, StepStatus, StepView } from "../shared/protocol";
import { formatDateShort } from "../text/format";
import type { ReviewDecision } from "../text/templates";
import { IDLE_REVIEW_DAYS, MAX_FINAL_TEXT_CHARS, REVIEW_STEP_IDS } from "../workflow/review-types";
import type { ReviewProgress, ReviewProgressStatus, ReviewSnapshot } from "../workflow/review-types";

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------------------------------------------
// The snapshot
// ---------------------------------------------------------------------------------------------------------------

/** True while a review is running or waiting for approval: the only statuses a workflow may still change. */
export function isActiveStatus(status: ReviewStatus): boolean {
  return status === "running" || status === "waiting";
}

/** True when the last visitor activity is less than `days` days before `now`. */
export function activeWithin(lastActivityAt: EpochMs | null, days: number, now: EpochMs): boolean {
  return lastActivityAt !== null && now - lastActivityAt < days * DAY_MS;
}

/**
 * The review's snapshot (the workflow's first step), or null when the review is not one that is starting: unknown,
 * no longer running, already drafted, or the plan is gone. The baseline is the newest published review. Lot date
 * events count when applied after the baseline's day, and decisions when made after its publish time, as in the
 * since-review panel.
 */
export function reviewSnapshotFrom(sql: SqlStorage, reviewId: string, now: EpochMs): ReviewSnapshot | null {
  const review = getReview(sql, reviewId);
  if (review === null || review.status !== "running" || review.draftText !== null) return null;
  const plan = loadPlan(sql);
  if (plan === null) return null;

  const asOf = todayUtc(now);
  const baseline = latestPublished(sql);
  const baselineAt = baseline === null ? null : (baseline.publishedAt ?? baseline.createdAt);
  const baselineDate = baselineAt === null ? addDays(asOf, -IDLE_REVIEW_DAYS) : todayUtc(baselineAt);

  const decisions: ReviewDecision[] = [];
  const transfers: TransferDecision[] = [];
  for (const d of listDecisions(sql, baselineAt === null ? {} : { since: baselineAt })) {
    const action = decisionAction(d.details);
    if (action === null) continue;
    decisions.push({ buildId: d.buildId, action });
    if (action.type !== "transfer") continue;
    const lotId = (d.details as { lotId?: unknown }).lotId;
    transfers.push({
      decisionId: d.id,
      at: todayUtc(d.createdAt),
      buildId: d.buildId,
      partId: action.partId,
      fromPartnerId: action.fromPartnerId,
      toPartnerId: action.toPartnerId,
      qty: action.qty,
      arrivalDate: action.arrivalDate,
      ...(typeof lotId === "string" ? { lotId } : {}),
    });
  }

  return {
    reviewId,
    asOf,
    plan,
    baselineDate,
    baselineResult: baseline?.result ?? null,
    history: listLotEvents(sql, baselineDate).map(({ lotId, po, oldDate, newDate, changedAt }) => ({
      lotId,
      po,
      oldDate,
      newDate,
      changedAt,
    })),
    decisions,
    transfers,
    activeWithin7Days: activeWithin(getMeta(sql).lastActivityAt, IDLE_REVIEW_DAYS, now),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------------------------------------------

const STEP_LABELS: Readonly<Record<ReviewStepId, string>> = Object.freeze({
  snapshot: "Snapshot the plan",
  recalculate: "Recalculate",
  compare: "Compare with the last review",
  "draft-1": "Write the draft",
  "draft-2": "Rewrite the draft if needed",
  "save-draft": "Save the draft",
  approval: "Wait for approval",
  publish: "Publish",
});

const STATUS_LABELS: Readonly<Record<StepStatus, string>> = Object.freeze({
  queued: "queued",
  running: "running",
  done: "done",
  failed: "failed",
  waiting: "waiting for approval",
  skipped: "skipped",
});

// How far along each status is. A step's status only moves to a higher rank.
const RANK: Readonly<Record<StepStatus, number>> = Object.freeze({
  queued: 0,
  running: 1,
  waiting: 2,
  done: 3,
  failed: 3,
  skipped: 3,
});

const FROM_PROGRESS: Readonly<Record<ReviewProgressStatus, StepStatus>> = Object.freeze({
  running: "running",
  waiting: "waiting",
  complete: "done",
  error: "failed",
  skipped: "skipped",
});

const PROGRESS_STATUSES: ReadonlySet<string> = new Set(Object.keys(FROM_PROGRESS));
const STEP_IDS: ReadonlySet<string> = new Set(REVIEW_STEP_IDS);

function step(id: ReviewStepId, status: StepStatus): StepView {
  return { id, label: STEP_LABELS[id], status, statusLabel: STATUS_LABELS[status] };
}

function finished(status: StepStatus): boolean {
  return RANK[status] === RANK.done;
}

// An unfinished step before the one being reported: the second draft never ran if it is still queued; any other
// step has finished, because the workflow only goes on after it.
function settled(s: StepView): StepView {
  if (finished(s.status)) return s;
  return step(s.id, s.id === "draft-2" && s.status === "queued" ? "skipped" : "done");
}

/** Every step queued: a review that has just started. */
export function queuedSteps(): StepView[] {
  return REVIEW_STEP_IDS.map((id) => step(id, "queued"));
}

/** A progress report from the workflow, or null when `value` isn't one. */
export function parseProgress(value: unknown): ReviewProgress | null {
  if (typeof value !== "object" || value === null) return null;
  const { step: id, status } = value as { step?: unknown; status?: unknown };
  if (typeof id !== "string" || !STEP_IDS.has(id) || typeof status !== "string" || !PROGRESS_STATUSES.has(status)) {
    return null;
  }
  return { step: id as ReviewStepId, status: status as ReviewProgressStatus };
}

/**
 * The steps after one progress report: the reported step moves forward to the reported status (never back), and
 * every earlier unfinished step is settled. Steps after it are unchanged. The input is not changed.
 */
export function applyProgress(steps: readonly StepView[], progress: ReviewProgress): StepView[] {
  const index = steps.findIndex((s) => s.id === progress.step);
  if (index < 0) return [...steps];
  const target = FROM_PROGRESS[progress.status];
  return steps.map((s, i) => {
    if (i < index) return settled(s);
    if (i === index && RANK[target] > RANK[s.status]) return step(s.id, target);
    return s;
  });
}

/** How a review ended, for its steps. */
export type ReviewEnding = "published" | "rejected" | "expired" | "failed";

/**
 * The steps of a review that ended:
 * - published: every step done, except a second draft that never ran;
 * - rejected: the steps before approval settled, approval done, publish skipped;
 * - expired: the steps before approval settled, approval failed, publish skipped;
 * - failed: the step that failed is marked failed: the one already reported failed, or else the first one running,
 *   waiting or queued. The steps before it are settled and the ones after it skipped.
 */
export function endedSteps(steps: readonly StepView[], ending: ReviewEnding): StepView[] {
  if (ending === "published") return steps.map(settled);
  if (ending === "rejected" || ending === "expired") {
    const approval = steps.findIndex((s) => s.id === "approval");
    return steps.map((s, i) => {
      if (i < approval) return settled(s);
      if (i === approval) return step(s.id, ending === "rejected" ? "done" : "failed");
      return finished(s.status) ? s : step(s.id, "skipped");
    });
  }
  let at = steps.findIndex((s) => s.status === "failed");
  if (at < 0) at = steps.findIndex((s) => s.status === "running" || s.status === "waiting");
  if (at < 0) at = steps.findIndex((s) => s.status === "queued");
  if (at < 0) return [...steps];
  return steps.map((s, i) => {
    if (i < at) return settled(s);
    if (i === at) return step(s.id, "failed");
    return finished(s.status) ? s : step(s.id, "skipped");
  });
}

/** The steps a review's status implies, for a review whose step list is not in the state. */
export function stepsForStatus(status: ReviewStatus): StepView[] {
  const queued = queuedSteps();
  switch (status) {
    case "running":
    case "discarded":
      return queued;
    case "waiting":
      return applyProgress(queued, { step: "approval", status: "waiting" });
    default:
      return endedSteps(queued, status === "published" ? "published" : status);
  }
}

/** The ending a review's status records, or null for a review that is active or discarded. */
export function endingOf(status: ReviewStatus): ReviewEnding | null {
  return status === "published" || status === "rejected" || status === "expired" || status === "failed"
    ? status
    : null;
}

// ---------------------------------------------------------------------------------------------------------------
// The review panel
// ---------------------------------------------------------------------------------------------------------------

const REVIEW_STATUS_LABELS: Readonly<Record<ReviewStatus, string>> = Object.freeze({
  running: "Running",
  waiting: "Waiting for approval",
  published: "Published",
  rejected: "Rejected",
  expired: "Expired",
  failed: "Failed",
  discarded: "Discarded",
});

export const TEMPLATE_DRAFT_NOTE = "This draft was written from the calculated results, without the model.";

/** The text Approve accepts: 1 to MAX_FINAL_TEXT_CHARS characters, not only spaces. */
export function isFinalText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_FINAL_TEXT_CHARS && value.trim() !== "";
}

function statusText(review: ReviewRecord, steps: readonly StepView[]): string {
  switch (review.status) {
    case "running":
      return review.draftText === null ? "The weekly review is running." : "Publishing the approved review.";
    case "waiting":
      return (
        "The draft is ready. Edit it if needed, then approve or reject it. " +
        "Without a decision in 7 days, the review expires."
      );
    case "published": {
      const day = review.publishedAt === null ? "" : ` on ${formatDateShort(todayUtc(review.publishedAt))}`;
      return `Published${day}. It is now the baseline for what changed.`;
    }
    case "rejected":
      return "Rejected. Nothing was published, and the last approved review is still the baseline.";
    case "expired":
      return "The review expired without approval. Nothing was published.";
    case "failed": {
      const failed = steps.find((s) => s.status === "failed");
      return failed === undefined
        ? "The review stopped. Nothing was published."
        : `The review stopped at "${failed.label}". Nothing was published.`;
    }
    case "discarded":
      return "The review was discarded.";
  }
}

/** The review panel for one review with these steps. */
export function reviewView(review: ReviewRecord, steps: readonly StepView[], scheduled: boolean): ReviewView {
  const failed = review.status === "failed" ? steps.find((s) => s.status === "failed") : undefined;
  const view: ReviewView = {
    reviewId: review.id,
    status: review.status,
    statusLabel: REVIEW_STATUS_LABELS[review.status],
    text: statusText(review, steps),
    scheduled,
    createdAt: review.createdAt,
    createdAtLabel: formatDateShort(todayUtc(review.createdAt)),
    steps: steps.map((s) => ({ ...s })),
    canApprove: review.status === "waiting" && review.draftText !== null,
    canRunAgain: !isActiveStatus(review.status),
    maxFinalChars: MAX_FINAL_TEXT_CHARS,
  };
  if (review.draftText !== null) {
    view.draft = review.draftText;
    view.usedTemplate = review.usedTemplate;
    if (review.usedTemplate) view.draftNote = TEMPLATE_DRAFT_NOTE;
  }
  if (review.status === "published") {
    if (review.finalText !== null) view.finalText = review.finalText;
    if (review.publishedAt !== null) {
      view.publishedAt = review.publishedAt;
      view.publishedAtLabel = formatDateShort(todayUtc(review.publishedAt));
    }
  }
  if (failed !== undefined) view.failedStep = failed.id;
  return view;
}
