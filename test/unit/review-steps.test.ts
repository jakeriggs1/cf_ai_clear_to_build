import { describe, expect, it } from "vitest";

import {
  applyProgress,
  endedSteps,
  parseProgress,
  queuedSteps,
  reviewView,
  stepsForStatus,
  TEMPLATE_DRAFT_NOTE,
} from "../../src/agent/review";
import type { ReviewRecord } from "../../src/agent/store";
import type { StepView } from "../../src/shared/protocol";
import type { ReviewProgress } from "../../src/workflow/review-types";

// The review panel's step list (src/agent/review.ts): it follows the Review_Workflow's progress reports, which repeat
// on every replay and are best effort, so a step only moves forward and a report settles the steps before it.

function statuses(steps: readonly StepView[]): string[] {
  return steps.map((s) => `${s.id}:${s.status}`);
}

function report(steps: StepView[], ...progress: ReviewProgress[]): StepView[] {
  return progress.reduce((acc, p) => applyProgress(acc, p), steps);
}

const RUN_TO_APPROVAL: ReviewProgress[] = [
  { step: "snapshot", status: "running" },
  { step: "snapshot", status: "complete" },
  { step: "recalculate", status: "running" },
  { step: "recalculate", status: "complete" },
  { step: "compare", status: "running" },
  { step: "compare", status: "complete" },
  { step: "draft-1", status: "running" },
  { step: "draft-1", status: "complete" },
  { step: "draft-2", status: "skipped" },
  { step: "save-draft", status: "running" },
  { step: "save-draft", status: "complete" },
  { step: "approval", status: "waiting" },
];

const AT_APPROVAL = [
  "snapshot:done",
  "recalculate:done",
  "compare:done",
  "draft-1:done",
  "draft-2:skipped",
  "save-draft:done",
  "approval:waiting",
  "publish:queued",
];

function record(fields: Partial<ReviewRecord>): ReviewRecord {
  return {
    id: "r1",
    instanceId: "review-r1",
    status: "running",
    createdAt: Date.UTC(2026, 11, 9, 10),
    publishedAt: null,
    draftText: null,
    finalText: null,
    usedTemplate: false,
    result: null,
    diff: null,
    asks: null,
    ...fields,
  };
}

describe("review step progress", () => {
  it("follows a run to the wait for approval", () => {
    expect(statuses(report(queuedSteps(), ...RUN_TO_APPROVAL))).toEqual(AT_APPROVAL);
  });

  it("ignores the repeated reports of a replay: a step never moves back", () => {
    const waiting = report(queuedSteps(), ...RUN_TO_APPROVAL);
    expect(statuses(report(waiting, ...RUN_TO_APPROVAL))).toEqual(AT_APPROVAL);
    const published = report(waiting, { step: "approval", status: "complete" }, { step: "publish", status: "complete" });
    expect(statuses(report(published, { step: "snapshot", status: "running" }))).toEqual(statuses(published));
  });

  it("settles earlier steps when reports are lost: a queued second draft is skipped, the rest done", () => {
    const steps = report(queuedSteps(), { step: "snapshot", status: "running" }, { step: "save-draft", status: "running" });
    expect(statuses(steps)).toEqual([
      "snapshot:done",
      "recalculate:done",
      "compare:done",
      "draft-1:done",
      "draft-2:skipped",
      "save-draft:running",
      "approval:queued",
      "publish:queued",
    ]);
  });

  it("shows a second draft that ran, and a step that failed", () => {
    const steps = report(
      queuedSteps(),
      { step: "draft-1", status: "complete" },
      { step: "draft-2", status: "running" },
      { step: "draft-2", status: "error" },
    );
    expect(statuses(steps).slice(3, 6)).toEqual(["draft-1:done", "draft-2:failed", "save-draft:queued"]);
  });

  it("reads only known steps and statuses", () => {
    expect(parseProgress({ step: "publish", status: "complete" })).toEqual({ step: "publish", status: "complete" });
    expect(parseProgress({ step: "draft", status: "complete" })).toBeNull();
    expect(parseProgress({ step: "publish", status: "pending" })).toBeNull();
    expect(parseProgress("publish")).toBeNull();
    expect(parseProgress(null)).toBeNull();
  });
});

describe("review endings", () => {
  const waiting = report(queuedSteps(), ...RUN_TO_APPROVAL);

  it("marks the running step failed and skips the rest", () => {
    const steps = endedSteps(report(queuedSteps(), { step: "compare", status: "running" }), "failed");
    expect(statuses(steps)).toEqual([
      "snapshot:done",
      "recalculate:done",
      "compare:failed",
      "draft-1:skipped",
      "draft-2:skipped",
      "save-draft:skipped",
      "approval:skipped",
      "publish:skipped",
    ]);
  });

  it("keeps a step already reported failed as the failed one", () => {
    const steps = report(queuedSteps(), { step: "draft-1", status: "complete" }, { step: "draft-2", status: "error" });
    expect(endedSteps(steps, "failed").filter((s) => s.status === "failed").map((s) => s.id)).toEqual(["draft-2"]);
  });

  it("ends a rejected review at the approval, an expired one with the approval failed", () => {
    expect(statuses(endedSteps(waiting, "rejected")).slice(6)).toEqual(["approval:done", "publish:skipped"]);
    expect(statuses(endedSteps(waiting, "expired")).slice(6)).toEqual(["approval:failed", "publish:skipped"]);
  });

  it("marks every step done when published, keeping a skipped second draft", () => {
    expect(statuses(endedSteps(waiting, "published"))).toEqual(
      AT_APPROVAL.slice(0, 6).concat(["approval:done", "publish:done"]),
    );
  });

  it("derives the steps from the status when the panel has none", () => {
    expect(statuses(stepsForStatus("waiting")).slice(6)).toEqual(["approval:waiting", "publish:queued"]);
    expect(stepsForStatus("published").every((s) => s.status === "done" || s.status === "skipped")).toBe(true);
  });
});

describe("review panel", () => {
  it("offers Approve only for a saved draft that is waiting", () => {
    const waitingSteps = report(queuedSteps(), ...RUN_TO_APPROVAL);
    const view = reviewView(record({ status: "waiting", draftText: "Draft", usedTemplate: true }), waitingSteps, false);
    expect(view).toMatchObject({
      status: "waiting",
      statusLabel: "Waiting for approval",
      draft: "Draft",
      usedTemplate: true,
      draftNote: TEMPLATE_DRAFT_NOTE,
      canApprove: true,
      canRunAgain: false,
      maxFinalChars: 4000,
    });
    expect(view.steps.find((s) => s.id === "approval")?.statusLabel).toBe("waiting for approval");
    expect(reviewView(record({}), queuedSteps(), false)).toMatchObject({ canApprove: false, canRunAgain: false });
  });

  it("names the failed step and offers Run again", () => {
    const steps = endedSteps(report(queuedSteps(), { step: "draft-1", status: "running" }), "failed");
    const view = reviewView(record({ status: "failed" }), steps, true);
    expect(view).toMatchObject({ failedStep: "draft-1", canRunAgain: true, scheduled: true });
    expect(view.text).toBe('The review stopped at "Write the draft". Nothing was published.');
  });

  it("shows the published text and date", () => {
    const at = Date.UTC(2026, 11, 16, 9);
    const view = reviewView(
      record({ status: "published", draftText: "Draft", finalText: "Final", publishedAt: at }),
      endedSteps(queuedSteps(), "published"),
      false,
    );
    expect(view).toMatchObject({ finalText: "Final", publishedAt: at, publishedAtLabel: "Wed Dec 16", canRunAgain: true });
  });
});
