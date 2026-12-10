// The weekly review, run as a Workflow that the Plan_Agent starts (Requirements 13 and 14.3).
//
// Steps, in order. Each is a `step.do` except the wait for approval, and each one's result is stored by the engine,
// so a replay after a restart or a deploy reuses it:
//   1. snapshot      the plan, today, the baseline and the history since it, over RPC from the agent. Retries 3.
//   2. recalculate   calculate(plan, asOf). Pure, no retries.
//   3. compare       diff against the baseline, the asks, the facts for the model and the template draft. Pure.
//   4. draft-1       the model's draft, checked by the Fact_Checker. A scheduled run whose visitor has been idle for
//                    7 days takes the template and makes no model call (Requirement 14.3). Retries 1.
//   5. draft-2       only when draft-1 failed: the model again, with the numbers it got wrong or after its error;
//                    the template if that fails too (Requirements 10.3, 10.4 and 13.10). Retries 1.
//   6. save-draft    stores the draft in the agent, which shows it with Approve and Reject. Retries 3.
//   7. approval      waitForApproval with a 7-day timeout. Approve's metadata carries the planner's final text.
//   8. publish       the agent stores the review as the new baseline; idempotent by review id. Retries 3.
//
// Endings other than a publish:
// - Rejected: waitForApproval throws WorkflowRejectedError (after reporting the rejection to onWorkflowError), and
//   the "record-rejection" step marks the review rejected (Requirement 13.13).
// - No decision in 7 days: waitForApproval lets the error of `step.waitForEvent()` through unchanged. The platform
//   documents no error class for it (the local engine throws a plain Error named "WorkflowTimeoutError"), so, as the
//   Agents docs advise, any error from the wait that is not a rejection ends the review as expired, in the
//   "record-expiry" step (Requirement 13.15).
// - Any other error, from a step that failed after its retries, ends the instance. The SDK reports it to the agent's
//   onWorkflowError, which marks the review failed (Requirement 13.14). Nothing is published.
// Every ending also calls `step.reportComplete` (durable), so the agent's onWorkflowComplete runs and the SDK's record
// of the instance becomes complete; returning from run() alone notifies nothing.
//
// Progress: each step is reported as running, then complete or error, through `reportProgress`. Reports are not
// durable and repeat on a replay; the agent only ever moves a step forward (src/agent/review.ts). A failed report is
// logged and ignored, so progress can never fail the review.
//
// Every step's CPU work is small: the engine runs the sample in well under 1 ms, and the model and RPC calls are I/O
// (Free plan: 10 ms of CPU per step). Step results are plain data, the largest (the snapshot) about 20 KB for the
// sample, well under the 1 MiB limit.
//
// APIs, checked against agents 0.35.1 (agents/workflows) and the Workers runtime types:
// - `AgentWorkflow<AgentType, Params, ProgressType>`; `run(event, step)` gets the params without the SDK's
//   `__agent*` fields and a step with `reportComplete(result?)`, `reportError(error)` and `mergeAgentState(partial)`.
// - `this.agent`: a typed Durable Object stub of the agent that started the run, found by binding and name.
// - `this.reportProgress(progress)`: calls the agent's onWorkflowProgress; throws if the agent can't be reached.
// - `this.waitForApproval(step, { timeout })`: `step.waitForEvent("wait-for-approval", { type: "approval" })`;
//   returns the approval's metadata, throws WorkflowRejectedError on a rejection.
// - `step.do(name, config, callback)` with `config.retries = { limit, delay, backoff }` and `config.timeout`.

import { AgentWorkflow, WorkflowRejectedError } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import type { WorkflowStepConfig } from "cloudflare:workers";

import type { CallOutcome } from "../agent/budget";
import type { PlanAgent } from "../agent/plan-agent";
import { runText } from "../ai/client";
import type { AiResult, Ledger, ModelRunner } from "../ai/client";
import { checkText, factsFrom, knownIds } from "../ai/fact-check";
import { reviewFacts } from "../ai/facts";
import { reviewMessages } from "../ai/prompts";
import type { ReviewRetry } from "../ai/prompts";
import { runnerFor } from "../ai/stub";
import { reviewAsks } from "../engine/asks";
import { calculate } from "../engine/calculate";
import { diff } from "../engine/diff";
import type { CalculatedResult } from "../engine/types";
import { todayUtc } from "../shared/clock";
import { log } from "../shared/log";
import type { ReviewStepId } from "../shared/protocol";
import { reviewDraft } from "../text/templates";
import { APPROVAL_TIMEOUT } from "./review-types";
import type {
  DraftReason,
  DraftResult,
  PublishOutcome,
  ReviewComparison,
  ReviewOutcome,
  ReviewParams,
  ReviewProgress,
  ReviewSnapshot,
} from "./review-types";

export type { ReviewParams } from "./review-types";

// Step settings. A step that calls the agent retries on a platform error; the pure steps never would succeed on a
// retry, so they have none. The draft steps never throw for a model failure, so their one retry is for the
// platform alone. Each draft step's timeout is above the AI_Client's own 45-second limit plus the ledger calls.
const RPC_STEP = { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;
const PURE_STEP = { retries: { limit: 0, delay: 0 }, timeout: "1 minute" } as const;
const DRAFT_STEP = { retries: { limit: 1, delay: "5 seconds", backoff: "constant" }, timeout: "2 minutes" } as const;

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** The final text in Approve's metadata, or null when it carries none. */
function finalTextOf(approval: unknown): string | null {
  if (typeof approval !== "object" || approval === null) return null;
  const text = (approval as { finalText?: unknown }).finalText;
  return typeof text === "string" ? text : null;
}

function templateDraft(template: string, reason: DraftReason | null): DraftResult {
  return { ok: true, text: template, unmatched: [], usedTemplate: true, reason };
}

export class ReviewWorkflow extends AgentWorkflow<PlanAgent, ReviewParams, ReviewProgress> {
  /**
   * The model runner for the draft steps; null uses `runnerFor(env)`: Workers AI, or the scripted stub when AI_STUB
   * is "1". A test seam: tests in the same isolate may set a scripted stub here. Nothing outside the Worker can.
   */
  static modelRunner: ModelRunner | null = null;

  override async run(event: AgentWorkflowEvent<ReviewParams>, step: AgentWorkflowStep): Promise<ReviewOutcome> {
    const { reviewId, scheduled } = event.payload;

    // The RPC results are typed as disposable (they could hold stubs); these are plain data, so each step's callback
    // declares the plain type it returns.
    const snapshot = await this.runStep(
      step,
      "snapshot",
      RPC_STEP,
      async (): Promise<ReviewSnapshot | null> => this.agent.reviewSnapshot(reviewId),
    );
    if (snapshot === null) return this.end(step, { status: "inactive" });

    const current = await this.runStep(step, "recalculate", PURE_STEP, async () =>
      calculate(snapshot.plan, snapshot.asOf),
    );
    const comparison = await this.runStep(step, "compare", PURE_STEP, async () => compare(snapshot, current));

    const first = await this.runStep(step, "draft-1", DRAFT_STEP, async () =>
      scheduled && !snapshot.activeWithin7Days
        ? templateDraft(comparison.template, "idle")
        : this.writeDraft(comparison, snapshot.asOf),
    );
    let draft = first;
    if (first.ok) {
      await this.progress({ step: "draft-2", status: "skipped" });
    } else {
      draft = await this.runStep(step, "draft-2", DRAFT_STEP, async () => {
        // A refusal by the Budget_Guard or a used-up daily allowance would only be refused again.
        if (first.reason === "budget" || first.reason === "quota") {
          return templateDraft(comparison.template, first.reason);
        }
        const retry: ReviewRetry | undefined =
          first.reason === "unmatched" ? { previous: first.text, unmatched: first.unmatched } : undefined;
        const second = await this.writeDraft(comparison, snapshot.asOf, retry);
        return second.ok ? second : templateDraft(comparison.template, second.reason);
      });
    }

    const saved = await this.runStep(step, "save-draft", RPC_STEP, async (): Promise<boolean> =>
      this.agent.saveReviewDraft(reviewId, {
        text: draft.text,
        usedTemplate: draft.usedTemplate,
        result: current,
        diffs: comparison.diffs,
        asks: comparison.asks,
      }),
    );
    if (!saved) return this.end(step, { status: "inactive" });

    await this.progress({ step: "approval", status: "waiting" });
    let approval: unknown;
    try {
      approval = await this.waitForApproval(step, { timeout: APPROVAL_TIMEOUT });
    } catch (error) {
      if (error instanceof WorkflowRejectedError) {
        await step.do("record-rejection", RPC_STEP, async (): Promise<boolean> =>
          this.agent.markReview(reviewId, "rejected"),
        );
        return this.end(step, { status: "rejected" });
      }
      log("review_expired", { code: errorName(error) });
      await step.do("record-expiry", RPC_STEP, async (): Promise<boolean> =>
        this.agent.markReview(reviewId, "expired"),
      );
      return this.end(step, { status: "expired" });
    }
    await this.progress({ step: "approval", status: "complete" });

    const published = await this.runStep(step, "publish", RPC_STEP, async (): Promise<PublishOutcome> =>
      this.agent.publishReview(reviewId, finalTextOf(approval)),
    );
    return this.end(step, { status: published });
  }

  /** Runs one step with its progress reports: running first, then complete, or error before the error goes on. */
  private async runStep<T extends Rpc.Serializable<T>>(
    step: AgentWorkflowStep,
    name: ReviewStepId,
    config: WorkflowStepConfig,
    fn: () => Promise<T>,
  ): Promise<T> {
    await this.progress({ step: name, status: "running" });
    let value: T;
    try {
      value = await step.do(name, config, fn);
    } catch (error) {
      await this.progress({ step: name, status: "error" });
      throw error;
    }
    await this.progress({ step: name, status: "complete" });
    return value;
  }

  /** Reports progress to the agent. Best effort: a failure is logged, never thrown. */
  private async progress(progress: ReviewProgress): Promise<void> {
    try {
      await this.reportProgress(progress);
    } catch (error) {
      log("review_progress_failed", { step: progress.step, status: progress.status, code: errorName(error) });
    }
  }

  /** Tells the agent the run has ended (durably), and returns the outcome. */
  private async end(step: AgentWorkflowStep, outcome: ReviewOutcome): Promise<ReviewOutcome> {
    await step.reportComplete(outcome);
    log("review_ended", { status: outcome.status });
    return outcome;
  }

  /**
   * One model draft, checked by the Fact_Checker. Never throws for a model failure: the result says why it failed.
   * The call is charged to the visitor's and the global ledgers through the agent, and the agent records its numbers.
   */
  private async writeDraft(comparison: ReviewComparison, asOf: string, retry?: ReviewRetry): Promise<DraftResult> {
    const runner = ReviewWorkflow.modelRunner ?? runnerFor(this.env);
    const ledger: Ledger = {
      reserve: (estimate) => this.agent.reserveAi(estimate),
      settle: (id, actualNeurons) => this.agent.settleAi(id, actualNeurons),
    };
    const result: AiResult<string> = await runText(
      runner,
      { kind: "review-draft", today: todayUtc(), ledger, model: this.env.MODEL_ID, log },
      reviewMessages(comparison.facts, retry),
    );
    const outcome: CallOutcome = result.ok
      ? { ok: true }
      : { ok: false, reason: result.reason, ...(result.resetsAt === undefined ? {} : { resetsAt: result.resetsAt }) };
    try {
      await this.agent.recordAiCall(result.usage ?? null, outcome);
    } catch (error) {
      // The draft is still good; only the call's record is missing.
      log("review_record_call_failed", { code: errorName(error) });
    }
    if (!result.ok) return { ok: false, text: "", unmatched: [], usedTemplate: false, reason: result.reason };
    const check = checkText(result.value, factsFrom(comparison.facts, comparison.ids, asOf));
    if (!check.ok) {
      return { ok: false, text: result.value, unmatched: check.unmatched, usedTemplate: false, reason: "unmatched" };
    }
    return { ok: true, text: result.value, unmatched: [], usedTemplate: false, reason: null };
  }
}

/** The compare step: what changed since the baseline, the asks, the model's facts and the template draft. */
export function compare(snapshot: ReviewSnapshot, current: CalculatedResult): ReviewComparison {
  const { plan, asOf, baselineDate } = snapshot;
  const diffs = snapshot.baselineResult === null ? [] : diff(snapshot.baselineResult, current);
  const asks = reviewAsks({
    plan,
    result: current,
    baselineDate,
    history: snapshot.history,
    transfers: snapshot.transfers,
  });
  const input = { plan, diffs, decisions: snapshot.decisions, asks };
  return {
    diffs,
    asks,
    facts: reviewFacts({ ...input, asOf, baselineDate }),
    template: reviewDraft(input),
    ids: knownIds(plan),
  };
}
