import { describe, expect, it } from "vitest";
import type {
  BuildDiffView,
  ChangeLogView,
  HeadlineView,
  ReviewStepId,
  ReviewView,
  StepStatus,
  StepView,
  SupplierRecordView,
} from "../../src/shared/protocol";
import {
  changeHeadline,
  decisionControls,
  diffFacts,
  editorFill,
  REVIEW_TEXT,
  reviewDisplay,
  reviewOverLimitText,
  stepClass,
  supplierSummary,
  timeOfDay,
  toneClass,
  whenLabel,
} from "../../client/review-state";

// Unit tests for the review panel, memory panel and "Just changed" helpers (task 12.6): what the review panel shows
// for each review status (Requirements 13.3, 13.5, 13.11, 13.14, 13.15 and 21.2), when the draft fills the editor,
// when Approve and Reject are on, and the memory and before-and-after lines (Requirements 8.10 and 12.1).

const STEP_IDS: ReviewStepId[] = [
  "snapshot",
  "recalculate",
  "compare",
  "draft-1",
  "draft-2",
  "save-draft",
  "approval",
  "publish",
];

const LABELS: Record<ReviewStepId, string> = {
  snapshot: "Snapshot the plan",
  recalculate: "Recalculate",
  compare: "Compare with the last review",
  "draft-1": "Write the draft",
  "draft-2": "Rewrite the draft if needed",
  "save-draft": "Save the draft",
  approval: "Wait for approval",
  publish: "Publish",
};

function steps(statuses: Partial<Record<ReviewStepId, StepStatus>> = {}): StepView[] {
  return STEP_IDS.map((id) => {
    const status = statuses[id] ?? "queued";
    return { id, label: LABELS[id], status, statusLabel: status === "waiting" ? "waiting for approval" : status };
  });
}

function review(overrides: Partial<ReviewView> = {}): ReviewView {
  return {
    reviewId: "r-1",
    status: "running",
    statusLabel: "Running",
    text: "The weekly review is running.",
    scheduled: false,
    createdAt: Date.UTC(2026, 11, 9, 10, 0),
    createdAtLabel: "Wed Dec 9",
    steps: steps(),
    canApprove: false,
    canRunAgain: false,
    maxFinalChars: 4000,
    ...overrides,
  };
}

const waiting = (overrides: Partial<ReviewView> = {}): ReviewView =>
  review({
    status: "waiting",
    statusLabel: "Waiting for approval",
    draft: "What changed since last week\n- RNO-1044 is At risk.",
    usedTemplate: false,
    canApprove: true,
    steps: steps({
      snapshot: "done",
      recalculate: "done",
      compare: "done",
      "draft-1": "done",
      "draft-2": "skipped",
      "save-draft": "done",
      approval: "waiting",
    }),
    ...overrides,
  });

describe("reviewDisplay", () => {
  it("says no review has been published when there is no review and no baseline", () => {
    const d = reviewDisplay(null, null);
    expect(d.phase).toBe("none");
    expect(d.message).toBe("No weekly review has been published yet.");
    expect(d.status).toBeNull();
    expect(d.showIntro).toBe(true);
    expect(d.steps).toEqual([]);
    expect(d.showEditor).toBe(false);
  });

  it("names the last approved review when the plan has one but no run is in the state", () => {
    const d = reviewDisplay(null, { date: "2026-12-02", dateLabel: "Wed Dec 2", summary: "5 of 8 builds were clear." });
    expect(d.message).toContain("The last approved review is from Wed Dec 2.");
    expect(d.showIntro).toBe(true);
  });

  it("shows every step while running, with an active tag and the start date", () => {
    const d = reviewDisplay(review({ steps: steps({ snapshot: "done", recalculate: "running" }) }), null);
    expect(d.phase).toBe("running");
    expect(d.status).toEqual({ label: "Running", tone: "active" });
    expect(d.meta).toBe("Started Wed Dec 9");
    expect(d.steps.map((s) => s.status)).toEqual([
      "done",
      "running",
      "queued",
      "queued",
      "queued",
      "queued",
      "queued",
      "queued",
    ]);
    expect(d.showEditor).toBe(false);
    expect(d.runAgain).toBe(false);
  });

  it("says when the weekly schedule started the run", () => {
    expect(reviewDisplay(review({ scheduled: true }), null).meta).toBe("Started Wed Dec 9 by the weekly schedule");
  });

  it("shows the editor while the draft waits for approval, with the template note only for a template draft", () => {
    const model = reviewDisplay(waiting(), null);
    expect(model.phase).toBe("waiting");
    expect(model.showEditor).toBe(true);
    expect(model.draftNote).toBeNull();
    expect(model.status?.tone).toBe("waiting");

    const note = "This draft was written from the calculated results, without the model.";
    const template = reviewDisplay(waiting({ usedTemplate: true, draftNote: note }), null);
    expect(template.draftNote).toBe(note);
  });

  it("treats a running review with a saved draft as publishing, without the editor", () => {
    const d = reviewDisplay(review({ draft: "text", steps: steps({ approval: "done" }) }), null);
    expect(d.phase).toBe("publishing");
    expect(d.message).toBe(REVIEW_TEXT.publishing);
    expect(d.showEditor).toBe(false);
  });

  it("shows the published text and its date", () => {
    const d = reviewDisplay(
      review({
        status: "published",
        statusLabel: "Published",
        draft: "draft",
        finalText: "What changed since last week\n- edited line",
        publishedAt: Date.UTC(2026, 11, 9, 11, 0),
        publishedAtLabel: "Wed Dec 9",
        canRunAgain: true,
      }),
      null,
    );
    expect(d.phase).toBe("published");
    expect(d.message).toBe("Published on Wed Dec 9. It is now the baseline for what changed.");
    expect(d.published).toEqual({ text: "What changed since last week\n- edited line", dateLabel: "Wed Dec 9" });
    expect(d.status?.tone).toBe("good");
    expect(d.runAgain).toBe(false);
  });

  it("names the failed step and offers Run again", () => {
    const d = reviewDisplay(
      review({
        status: "failed",
        statusLabel: "Failed",
        failedStep: "draft-1",
        steps: steps({ snapshot: "done", recalculate: "done", compare: "done", "draft-1": "failed" }),
        canRunAgain: true,
      }),
      null,
    );
    expect(d.message).toBe('The review stopped at "Write the draft". Nothing was published.');
    expect(d.runAgain).toBe(true);
    expect(d.status?.tone).toBe("bad");
  });

  it("falls back to the first failed step, then to a sentence without a step", () => {
    const withStep = review({ status: "failed", steps: steps({ compare: "failed" }), canRunAgain: true });
    expect(reviewDisplay(withStep, null).message).toBe(
      'The review stopped at "Compare with the last review". Nothing was published.',
    );
    expect(reviewDisplay(review({ status: "failed", canRunAgain: true }), null).message).toBe(
      REVIEW_TEXT.failedNoStep,
    );
  });

  it("uses the fixed sentences for rejected and expired reviews", () => {
    expect(reviewDisplay(review({ status: "rejected", canRunAgain: true }), null).message).toBe(
      "The review was rejected. The last approved review is still the baseline.",
    );
    expect(reviewDisplay(review({ status: "expired", canRunAgain: true }), null).message).toBe(
      "The review expired without approval.",
    );
  });

  it("never shows the editor when the review can't be approved", () => {
    expect(reviewDisplay(waiting({ canApprove: false }), null).showEditor).toBe(false);
  });
});

describe("step and tag classes", () => {
  it("maps each status to its own class", () => {
    const statuses: StepStatus[] = ["queued", "running", "done", "failed", "waiting", "skipped"];
    expect(new Set(statuses.map(stepClass)).size).toBe(statuses.length);
    expect(stepClass("waiting")).toBe("step-waiting");
    expect(toneClass("bad")).toBe("review-tag tone-bad");
  });
});

describe("editorFill", () => {
  it("fills the editor once per review and then leaves the planner's text alone", () => {
    const first = editorFill(null, waiting());
    expect(first).toEqual({ fill: true, reviewId: "r-1", text: "What changed since last week\n- RNO-1044 is At risk." });
    // A later state update for the same review doesn't overwrite the edits.
    expect(editorFill("r-1", waiting({ draft: "a different draft" }))).toEqual({ fill: false });
  });

  it("fills again for a new review", () => {
    expect(editorFill("r-1", waiting({ reviewId: "r-2", draft: "new" }))).toEqual({
      fill: true,
      reviewId: "r-2",
      text: "new",
    });
  });

  it("does nothing without a review waiting for approval", () => {
    expect(editorFill(null, null)).toEqual({ fill: false });
    expect(editorFill(null, review())).toEqual({ fill: false });
    expect(editorFill(null, waiting({ canApprove: false }))).toEqual({ fill: false });
  });
});

describe("decisionControls", () => {
  const base = { phase: "open" as const, canApprove: true, text: "Looks right.", max: 4000, pending: false };

  it("turns Approve and Reject on for a waiting review over an open connection", () => {
    expect(decisionControls(base)).toEqual({ approve: true, reject: true, over: false });
  });

  it("keeps Approve off for blank text and text over the limit, at exactly the limit it is on", () => {
    expect(decisionControls({ ...base, text: "   \n " }).approve).toBe(false);
    expect(decisionControls({ ...base, text: "x".repeat(4000) })).toEqual({ approve: true, reject: true, over: false });
    expect(decisionControls({ ...base, text: "x".repeat(4001) })).toEqual({ approve: false, reject: true, over: true });
  });

  it("turns both off while offline, while a decision runs, or when the review can't be approved", () => {
    for (const c of [
      { ...base, phase: "reconnecting" as const },
      { ...base, pending: true },
      { ...base, canApprove: false },
    ]) {
      const result = decisionControls(c);
      expect([result.approve, result.reject]).toEqual([false, false]);
    }
  });

  it("explains the limit", () => {
    expect(reviewOverLimitText(4000)).toBe("4,000 characters at most. Shorten the review to approve it.");
  });
});

describe("supplierSummary", () => {
  function record(overrides: Partial<SupplierRecordView> = {}): SupplierRecordView {
    return {
      supplierId: "KST",
      name: "Kestrand Power",
      daysLate: [0, 0, 6, 9, 9, 10, 12, 16],
      median: 9,
      onTime: 2,
      likelyDelay: 9,
      likelyApplies: true,
      text: "",
      ...overrides,
    };
  }

  it("writes the median, on-time count and likely delay", () => {
    expect(supplierSummary(record())).toEqual({
      rowLabel: "Days late at receipt of the last 8 lots, oldest first",
      stats: "Median 9 days late. 2 of 8 on time.",
      likely: "Likely dates add 9 days",
    });
  });

  it("keeps a half-day median and the singular day", () => {
    const s = supplierSummary(record({ daysLate: [0, 1, 1, 2], median: 1, onTime: 1, likelyDelay: 1 }));
    expect(s.stats).toBe("Median 1 day late. 1 of 4 on time.");
    expect(s.likely).toBe("Likely dates add 1 day");
    expect(supplierSummary(record({ median: 7.5 })).stats).toBe("Median 7.5 days late. 2 of 8 on time.");
  });

  it("says why likely dates match promised dates", () => {
    expect(supplierSummary(record({ daysLate: [3, 4], median: 3.5, likelyDelay: 0, likelyApplies: false })).likely).toBe(
      "Fewer than 4 lots on record, so likely dates match promised dates",
    );
    expect(
      supplierSummary(record({ daysLate: [0, 0, 0, 0], median: 0, onTime: 4, likelyDelay: 0, likelyApplies: false })),
    ).toMatchObject({ stats: "Median 0 days late. 4 of 4 on time.", likely: "Likely dates match promised dates" });
  });

  it("handles a supplier with no received lots", () => {
    const s = supplierSummary(record({ daysLate: [], median: null, onTime: 0, likelyDelay: 0, likelyApplies: false }));
    expect(s.stats).toBe("No received lots on record yet.");
  });
});

describe("log lines", () => {
  it("adds the UTC time of day to the server's date label", () => {
    const at = Date.UTC(2026, 11, 9, 14, 32, 59);
    expect(timeOfDay(at)).toBe("14:32 UTC");
    expect(whenLabel("Wed Dec 9", at)).toBe("Wed Dec 9, 14:32 UTC");
    expect(whenLabel("Wed Dec 9", Number.NaN)).toBe("Wed Dec 9");
  });

  it("summarizes a change log entry by its first change", () => {
    const entry = (lines: string[]): ChangeLogView => ({
      cardId: "c-1",
      at: 0,
      atLabel: "Thu Jan 1",
      lines,
      sourceText: "",
      sourceTruncated: false,
    });
    expect(changeHeadline(entry(["PO-4471 splits."]))).toBe("PO-4471 splits.");
    expect(changeHeadline(entry(["PO-4471 splits.", "PO-4480 moves.", "VNL-2071 starts later."]))).toBe(
      "PO-4471 splits. (and 2 more)",
    );
    expect(changeHeadline(entry([]))).toBe("A change with no lines");
  });
});

describe("diffFacts", () => {
  function headline(overrides: Partial<HeadlineView> = {}): HeadlineView {
    return {
      status: "Clear",
      statusLabel: "Clear",
      view: "promised",
      daysLate: 0,
      daysLateLabel: "on time",
      gatingPart: "OPT-SR8",
      earliestStart: "2026-12-18",
      earliestStartLabel: "Fri Dec 18",
      projectedSiteDate: "2026-12-28",
      projectedSiteDateLabel: "Mon Dec 28",
      ...overrides,
    };
  }
  function diffOf(before: HeadlineView | null, after: HeadlineView | null): BuildDiffView {
    return { buildId: "VNL-2071", destSite: "AMS-H1", before, after, changed: [], text: "" };
  }

  it("lists the days late before and after, and one gating part when it didn't change", () => {
    const facts = diffFacts(
      diffOf(headline(), headline({ status: "Short", statusLabel: "Short", daysLate: 9, daysLateLabel: "9 days late" })),
    );
    expect(facts).toEqual({ daysLate: { before: "on time", after: "9 days late" }, gating: { same: "OPT-SR8" } });
  });

  it("shows both gating parts when it moved", () => {
    expect(diffFacts(diffOf(headline({ gatingPart: "PDU-3P" }), headline())).gating).toEqual({
      before: "PDU-3P",
      after: "OPT-SR8",
    });
  });

  it("handles an added or removed build and builds with no parts", () => {
    expect(diffFacts(diffOf(null, headline()))).toEqual({ daysLate: null, gating: { same: "OPT-SR8" } });
    expect(diffFacts(diffOf(headline({ gatingPart: "" }), headline({ gatingPart: "" }))).gating).toBeNull();
  });
});
