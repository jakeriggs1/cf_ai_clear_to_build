// The visitor's Plan_Agent: one Agents SDK agent per Visitor_Id, backed by a SQLite Durable Object (Requirements 1.5,
// 2, 5, 6, 11.13 to 11.15, 12, 14, 15 and 17.8).
//
// The agent holds the visitor's plan and history in SQLite (./store), calculates it with the Planning_Engine on
// today's UTC date, and keeps a view of the result in its synced state (./view, src/shared/protocol.ts). The SDK
// broadcasts every state change to all of the visitor's open tabs.
//
// Rules this class keeps:
// - Clients can't write the state. validateStateChange refuses every change that doesn't come from the server, so a
//   browser changes the plan only through the callables below, each of which checks its arguments with zod.
// - Every plan write is followed by refresh(), which recalculates, diffs against the baseline review and sets the
//   state. A plan write that spans several rows runs inside one storage transaction.
// - The client IP is hashed as soon as a connection opens. Only the first 16 hex characters of the hash are kept,
//   on the connection itself, for the per-IP turn limiter. The raw IP is never stored or logged.
// - Log lines carry only the event, the first 8 characters of the Visitor_Id, a code and a duration. No user text.
// - The chat and the change cards live in ./chat. Only applyCard, run when the planner clicks Apply, writes plan
//   data from a pasted message; the model's answer only ever becomes a pending card (Requirements 7.15 and 20.3).
//
// The SDK APIs used here were checked against agents 0.35.1: `Agent<Env, State>`, `initialState`, `state`,
// `setState`, `validateStateChange(next, source)` (source is "server" for the agent's own setState), `onStart`,
// `onConnect(connection, ctx)` with `ctx.request`, `connection.setState`, `@callable()` (a TC39 decorator from
// "agents"), `name`, `terminateWorkflow`, `cancelSchedule`, `broadcast(message)`, and `getCurrentAgent()`, whose
// `connection` is the calling WebSocket connection inside a callable (the SDK runs each WebSocket RPC inside an
// invocation context with that connection) and undefined over Durable Object RPC.
//
// Scheduling (Requirement 14), also checked against agents 0.35.1:
// - `schedule(when, callback, payload?, options?)`: `when` is a Date (type "scheduled"), a delay in seconds
//   ("delayed") or a cron string. Times are stored in whole seconds, rounded down. A one-shot schedule is not
//   idempotent unless `{ idempotent: true }` is passed, and its row is deleted after its callback returns.
// - `scheduleEvery(intervalSeconds, callback, payload?, options?)`: a recurring "interval" schedule whose first run is
//   one interval from now; at most 30 days. It is idempotent on callback, interval and payload: calling it again
//   returns the existing schedule.
// - `cancelSchedule(id)` resolves to false when no schedule has that id. `getSchedules()` is deprecated in favor of
//   `listSchedules(criteria?)` and `getScheduleById(id)`, both async.
// - A callback is the name of a public method (`keyof this`), called as `method(payload, schedule)`.
// - `destroy()` drops every table, deletes the alarm and all storage, then aborts the instance. The SDK documents it
//   as safe to call from a scheduled callback.
//
// The weekly review (Requirement 13), checked against agents 0.35.1:
// - `runWorkflow(bindingName, params, { id?, metadata?, agentBinding? })` creates the instance, records it in the
//   SDK's own table (cf_agents_workflows) and resolves to the instance id. Its callbacks and `this.agent` in the
//   workflow reach this agent through `agentBinding` (else the binding found from the class name) and the agent's
//   name. Passing "PlanAgent" explicitly keeps that working even if a bundler renamed the class.
// - `approveWorkflow(id, { reason?, metadata? })` and `rejectWorkflow(id, { reason? })` send the "approval" event
//   that waitForApproval waits for; a rejection makes it report the reason through onWorkflowError and then throw.
//   `terminateWorkflow(id)` stops an instance (not supported under `wrangler dev`). All three need the instance in
//   the SDK's table.
// - `getWorkflowStatus(bindingName, id)` asks the Workflows service; `getWorkflow(id)` reads the SDK's table.
// - Callbacks: `onWorkflowProgress(workflowName, instanceId, progress)`, `onWorkflowComplete(workflowName,
//   instanceId, result?)` and `onWorkflowError(workflowName, instanceId, error)`; workflowName is the binding name.
//   Progress is not durable and may repeat; complete comes only from the workflow's `step.reportComplete`.
// - Public async methods reached over Durable Object RPC run after the SDK has started the agent.

import { Agent, callable, getCurrentAgent } from "agents";
import type { Connection, ConnectionContext, Schedule } from "agents";
import { z } from "zod";

import type { Ledger, ModelRunner, UsageRecord } from "../ai/client";
import { runnerFor } from "../ai/stub";
import {
  availabilityAfter,
  budgetLedger,
  currentAvailability,
  GLOBAL_BUDGET_NAME,
  parseVisitorBudget,
  quotaPause,
  recordCall,
  releaseOpenReservations,
} from "./budget";
import type { CallOutcome } from "./budget";
import {
  applyCard,
  discardCard,
  editCard,
  explainFix,
  explainOptionsOnce,
  manualCard,
  RATE_LIMIT_RETRY_SEC,
  sendMessage,
  turnAllowed,
} from "./chat";
import type { ChatHost } from "./chat";
import {
  activeWithin,
  applyProgress,
  endedSteps,
  endingOf,
  isActiveStatus,
  isFinalText,
  parseProgress,
  queuedSteps,
  reviewSnapshotFrom,
  reviewView,
  stepsForStatus,
} from "./review";
import type { ReviewEnding } from "./review";
import {
  activeReview,
  addLotEvents,
  clearPlanData,
  createTables,
  getMeta,
  getReview,
  getUsageRow,
  inTransaction,
  insertDecision,
  insertReview,
  latestPublished,
  listCallRecords,
  listCards,
  listChat,
  listDecisions,
  listLotEvents,
  loadPlan,
  savePlan,
  setMeta,
  updateReview,
} from "./store";
import type { DecisionRecord, ReviewRecord } from "./store";
import {
  buildDiffViews,
  CHAT_HISTORY,
  chatMessageView,
  emptyPlanViews,
  initialClientState,
  planViews,
  USAGE_RECENT,
  usageReport,
} from "./view";
import type { DecisionDetails, PlanViews } from "./view";
import { applyOption as applyFixOption, ChangeError } from "../engine/apply";
import { calculate } from "../engine/calculate";
import { diff } from "../engine/diff";
import { fixOptions } from "../engine/options";
import type { Plan } from "../engine/types";
import { buildSample } from "../sample/sample";
import { startOfDayMs, todayUtc } from "../shared/clock";
import { hashIp } from "../shared/ip-hash";
import { log, logError } from "../shared/log";
import type {
  Ack,
  CallableArgs,
  ChatMessage,
  ClientState,
  EpochMs,
  ErrorCode,
  ScheduleView,
  StepView,
  UsageReport,
} from "../shared/protocol";
import { formatDateShort, formatQty } from "../text/format";
import { rateLimitNotice } from "../text/templates";
import {
  instanceIdFor,
  MAX_FINAL_TEXT_CHARS,
  PLAN_AGENT_BINDING,
  REJECT_REASON,
  REVIEW_WORKFLOW_BINDING,
  reviewIdOf,
} from "../workflow/review-types";
import type {
  PublishOutcome,
  ReviewDraftRecord,
  ReviewParams,
  ReviewSnapshot,
} from "../workflow/review-types";

/** What the agent keeps on each WebSocket connection: a hash prefix of the client IP, never the IP itself. */
export interface ConnectionInfo {
  readonly ipHash: string | null;
}

/** The per-IP key kept on a connection, or null when the request had no client IP. */
export function connectionIpHash(connection: Connection): string | null {
  const state = connection.state as Partial<ConnectionInfo> | null;
  return typeof state?.ipHash === "string" ? state.ipHash : null;
}

/** The id of the approved review that Load sample stores, dated D-7. */
export const SAMPLE_REVIEW_ID = "sample-baseline";

/** How many applied cards and decisions refresh reads for the panels. The panels show fewer. */
const HISTORY_READ_LIMIT = 50;

// The callables' arguments. Each callable takes one object, sent by the client as `client.call(name, [args])`.
const LoadSampleArgs = z.strictObject({ replace: z.boolean().optional() });
const SelectBuildArgs = z.strictObject({ buildId: z.string().min(1).max(40).nullable() });
const ApplyOptionArgs = z.strictObject({ buildId: z.string().min(1).max(40), optionId: z.string().min(1).max(200) });

/** What applyOption answers when the option is no longer among the build's options, or no longer applies. */
export const STALE_OPTION_TEXT = "This option no longer matches the plan. The options have been recalculated.";

const OK: Ack = { ok: true };

// The panels that no longer apply once the plan is replaced or deleted.
const CLEARED_PANELS: Partial<ClientState> = { pendingCard: null, lastChange: null, review: null, options: null };

const SCHEDULE_OFF: ScheduleView = { on: false, nextRun: null, nextRunLabel: null };

/** Days without visitor activity after which the idle check deletes the visitor's data (Requirement 14.5). */
export const IDLE_DAYS = 30;

/** Days between the weekly schedule's reviews (Requirement 14.2). */
export const SCHEDULE_DAYS = 7;

const DAY_MS = 86_400_000;
const IDLE_MS = IDLE_DAYS * DAY_MS;
const SCHEDULE_MS = SCHEDULE_DAYS * DAY_MS;

const SetScheduleArgs = z.strictObject({ on: z.boolean() });

// The review callables' arguments. A review id is a UUID; 64 characters leaves room without accepting long input.
const ReviewIdSchema = z.string().min(1).max(64);
const ApproveReviewArgs = z.strictObject({
  reviewId: ReviewIdSchema,
  finalText: z.string().min(1).max(MAX_FINAL_TEXT_CHARS).refine(isFinalText),
});
const RejectReviewArgs = z.strictObject({ reviewId: ReviewIdSchema });

/** What approveReview and rejectReview answer for a review that isn't waiting for a decision. */
export const REVIEW_NOT_WAITING_TEXT = "This review is no longer waiting for approval.";

// The endings markReview records. A publish goes through publishReview.
const REVIEW_ENDINGS: ReadonlySet<string> = new Set(["rejected", "expired", "failed"]);

// A Workflow instance status after which the instance will never call the agent again.
const ENDED_INSTANCE: ReadonlySet<string> = new Set(["complete", "errored", "terminated"]);

/**
 * When the idle check for an activity at `lastActivityAt` runs: IDLE_DAYS later, rounded up to a whole second. The
 * SDK stores schedule times in whole seconds, rounded down, which could otherwise run the check just before the
 * IDLE_DAYS are up.
 */
function idleCheckAt(lastActivityAt: EpochMs): Date {
  return new Date(Math.ceil((lastActivityAt + IDLE_MS) / 1000) * 1000);
}

/** The schedule view while the weekly schedule is on and next runs at `nextRunMs`. */
function scheduleOn(nextRunMs: EpochMs): ScheduleView {
  const nextRun = todayUtc(nextRunMs);
  return { on: true, nextRun, nextRunLabel: formatDateShort(nextRun) };
}

function refusal(code: ErrorCode, message: string): Ack {
  return { ok: false, code, message };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** The id of the lot that `after` has and `before` doesn't: the transfer lot a transfer option added. */
function addedLotId(before: Plan, after: Plan): string | null {
  const known = new Set(before.lots.map((l) => l.id));
  return after.lots.find((l) => !known.has(l.id))?.id ?? null;
}

export class PlanAgent extends Agent<Env, ClientState> {
  override initialState: ClientState = initialClientState();

  /**
   * The model runner: Workers AI, or the scripted stub when AI_STUB is "1" (src/ai/stub.ts). Created on first use.
   * Tests may set a scripted stub here through runInDurableObject. It is not a callable, so browsers can't reach it.
   */
  modelRunner: ModelRunner | null = null;

  /** Work still running after the callable that started it returned, such as an options explanation. */
  private readonly background = new Set<Promise<void>>();

  /** True while markActivity's first idle check is being scheduled, so overlapping activity schedules only one. */
  private idleCheckPending = false;

  /**
   * Resolves once all background work started so far has finished. Tests call it through runInDurableObject. It is
   * not a callable, so browsers can't reach it.
   */
  async whenIdle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  /**
   * Lets `task` run on after the current callable returns. It is passed to `ctx.waitUntil`, which keeps the Durable
   * Object from being evicted until it settles (https://developers.cloudflare.com/durable-objects/api/state/). A
   * failure is logged, never thrown.
   */
  private inBackground(task: Promise<unknown> | null): void {
    if (task === null) return;
    const tracked: Promise<void> = task
      .then(() => undefined)
      .catch((error: unknown) => logError("background_failed", { v: this.name, code: errorName(error) }))
      .finally(() => this.background.delete(tracked));
    this.background.add(tracked);
    this.ctx.waitUntil(tracked);
  }

  /** Clients can't write the state directly; only the agent's own setState passes (Requirement 15). */
  override validateStateChange(_nextState: ClientState, source: Connection | "server"): void {
    if (source !== "server") throw new Error("The plan state can only be changed through the agent's actions.");
  }

  /** Creates the tables if they are missing, then recalculates, so a reconnecting tab gets today's results. */
  override async onStart(): Promise<void> {
    createTables(this.ctx.storage.sql);
    // No model call of an earlier instance is still running, so its open reservations can only be leftovers.
    releaseOpenReservations(this.ctx.storage.sql, todayUtc());
    try {
      // A fresh start means no action is running, so a busy flag left from before is cleared.
      this.refresh({ busy: null });
    } catch (error) {
      // Startup must not fail, or the visitor could not even reset. The state stays as it was stored.
      logError("refresh_failed", { v: this.name, code: errorName(error) });
    }
  }

  /** Keeps a hash prefix of the client IP on the connection for the per-IP turn limiter, and records activity. */
  override async onConnect(connection: Connection, ctx: ConnectionContext): Promise<void> {
    const ip = ctx.request.headers.get("CF-Connecting-IP");
    const info: ConnectionInfo = { ipHash: ip === null || ip === "" ? null : await hashIp(ip) };
    connection.setState(info);
    this.markActivity();
  }

  // -------------------------------------------------------------------------------------------------------------
  // Callables
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Seeds the sample plan dated from today (Requirements 2.2 to 2.5): the plan, PO-4480's date history, the load
   * day, and the approved review of D-7 with its calculated baseline. When a plan exists, `replace` must be true;
   * the client asks the planner first (Requirement 2.6). The AI usage rows are kept (Requirement 2.9).
   */
  @callable()
  async loadSample(args?: CallableArgs["loadSample"]): Promise<Ack> {
    const parsed = LoadSampleArgs.safeParse(args ?? {});
    if (!parsed.success) return refusal("BAD_INPUT", "Load sample takes { replace?: boolean }.");
    this.markActivity();
    if (this.state.busy !== null) return refusal("BUSY", "Another action is still running. Try again in a moment.");

    const sql = this.ctx.storage.sql;
    if (getMeta(sql).hasPlan && parsed.data.replace !== true) {
      return refusal("BAD_INPUT", "A plan is already loaded. Confirm to replace it.");
    }

    const started = Date.now();
    this.setState({ ...this.state, busy: "loading" });
    try {
      await this.stopActiveReview();
      await this.cancelWeeklySchedule();
      const sample = buildSample(todayUtc(started));
      const baselineAt = startOfDayMs(sample.baseline.publishedAt);
      const baselineResult = calculate(sample.baseline.plan, sample.baseline.asOf);
      inTransaction(this.ctx.storage, () => {
        clearPlanData(sql);
        savePlan(sql, sample.plan);
        addLotEvents(sql, sample.history);
        setMeta(sql, { d0: sample.d0, loadedAt: started });
        insertReview(sql, {
          id: SAMPLE_REVIEW_ID,
          status: "published",
          createdAt: baselineAt,
          publishedAt: baselineAt,
          draftText: sample.baseline.summary,
          finalText: sample.baseline.summary,
          usedTemplate: true,
          result: baselineResult,
          diff: [],
          asks: [],
        });
      });
    } catch (error) {
      logError("load_sample_failed", { v: this.name, code: errorName(error) });
      this.refresh({ busy: null });
      return refusal("INTERNAL", "The sample could not be loaded. Try again.");
    }

    this.refresh({ ...CLEARED_PANELS, schedule: SCHEDULE_OFF, busy: null }, null);
    log("plan_loaded", { v: this.name, ms: Date.now() - started });
    return OK;
  }

  /**
   * Deletes the plan, the history, the change log, the decisions, the reviews and the chat, and turns the weekly
   * schedule off (Requirement 2.7). An active review is stopped and discarded first (Requirement 2.8). The AI usage
   * and call records are kept, so a reset can't refill the daily budget (Requirement 2.9).
   */
  @callable()
  async reset(): Promise<Ack> {
    this.markActivity();
    if (this.state.busy !== null) return refusal("BUSY", "Another action is still running. Try again in a moment.");

    const started = Date.now();
    try {
      await this.stopActiveReview();
      await this.cancelWeeklySchedule();
      const sql = this.ctx.storage.sql;
      inTransaction(this.ctx.storage, () => clearPlanData(sql));
    } catch (error) {
      logError("reset_failed", { v: this.name, code: errorName(error) });
      this.refresh();
      return refusal("INTERNAL", "The plan could not be reset. Try again.");
    }

    this.refresh({ ...CLEARED_PANELS, schedule: SCHEDULE_OFF, busy: null }, null);
    log("plan_reset", { v: this.name, ms: Date.now() - started });
    return OK;
  }

  /**
   * Shows one build's detail (Requirement 6) and, for a Short build, its fix options (Requirement 11.1). Null clears
   * the selection. For a Short build with options, the options explanation then streams into the chat in the
   * background, once per option set (Requirement 11.11, explainOptionsOnce in ./chat), so this returns without
   * waiting for the model.
   */
  @callable()
  async selectBuild(args: CallableArgs["selectBuild"]): Promise<Ack> {
    const parsed = SelectBuildArgs.safeParse(args);
    if (!parsed.success) return refusal("BAD_INPUT", "Select build takes { buildId: string | null }.");
    this.markActivity();

    const { buildId } = parsed.data;
    if (buildId !== null) {
      const plan = loadPlan(this.ctx.storage.sql);
      if (plan === null) return refusal("NO_PLAN", "There is no plan yet. Load the sample first.");
      if (!plan.builds.some((b) => b.id === buildId)) return refusal("UNKNOWN_BUILD", "That build is not in the plan.");
    }
    this.refresh({}, buildId);
    if (buildId !== null) {
      try {
        this.inBackground(explainOptionsOnce(this.chatHost(), buildId));
      } catch (error) {
        // The build and its options are shown; only the written explanation is missing.
        logError("explain_options_failed", { v: this.name, code: errorName(error) });
      }
    }
    return OK;
  }

  /** The last 100 chat messages, oldest first (Requirement 15.3). */
  @callable()
  async getChat(): Promise<ChatMessage[]> {
    this.markActivity();
    return listChat(this.ctx.storage.sql, CHAT_HISTORY).map(chatMessageView);
  }

  /** Today's Neurons for this visitor and the last 20 model calls, with no text. The smoke script reads it. */
  @callable()
  async getUsage(): Promise<UsageReport> {
    this.markActivity();
    const sql = this.ctx.storage.sql;
    const day = todayUtc();
    return usageReport(day, getUsageRow(sql, day), listCallRecords(sql, USAGE_RECENT));
  }

  /**
   * Reads one chat message (src/agent/chat.ts): an update becomes a pending change card, a question gets an answer.
   * Refused without a model call when it is over MAX_INPUT_CHARS or over a turn limit (Requirements 17.2 to 17.6).
   */
  @callable()
  async sendMessage(args: CallableArgs["sendMessage"]): Promise<Ack> {
    return sendMessage(this.chatHost(), args);
  }

  /** Replaces a pending card's changes with the planner's edit and runs the plan checks on it (Requirement 8.5). */
  @callable()
  async editCard(args: CallableArgs["editCard"]): Promise<Ack> {
    return editCard(this.chatHost(), args);
  }

  /** Applies a pending card as one unit, after checking it again against the current plan (Requirement 8.6). */
  @callable()
  async applyCard(args: CallableArgs["applyCard"]): Promise<Ack> {
    return applyCard(this.chatHost(), args);
  }

  /** Discards a pending card. The plan is unchanged (Requirement 8.9). */
  @callable()
  async discardCard(args: CallableArgs["discardCard"]): Promise<Ack> {
    return discardCard(this.chatHost(), args);
  }

  /** Starts an empty change card to fill in by hand (Requirement 16.3). */
  @callable()
  async manualCard(): Promise<Ack> {
    return manualCard(this.chatHost());
  }

  /**
   * Applies one of a Short build's fix options and records the decision (Requirements 11.13 to 11.15). The client
   * asks the planner first, with the option's `confirmText` (Requirement 11.12).
   *
   * 1. The options are calculated again on the current plan. An option id that is no longer among them, because the
   *    plan changed since the options were shown or the option was already applied, is refused with STALE, and the
   *    options panel is recalculated.
   * 2. The plan with the option applied and the decision are written in one storage transaction. A transfer takes
   *    the shipped quantity off the sending partner's stock and adds a transfer lot (TR-n) at the receiving partner;
   *    first in line stores the build's rank for that partner and part. The decision's details hold the option's
   *    action, its id and, for a transfer, the new lot's id.
   * 3. The builds whose headline changed go into `lastChange`, the board and the selected build are recalculated,
   *    and the fix explanation streams into the chat in the background, as for selectBuild.
   */
  @callable()
  async applyOption(args: CallableArgs["applyOption"]): Promise<Ack> {
    const parsed = ApplyOptionArgs.safeParse(args);
    if (!parsed.success) return refusal("BAD_INPUT", "Apply option takes { buildId: string, optionId: string }.");
    this.markActivity();
    if (this.state.busy !== null) return refusal("BUSY", "Another action is still running. Try again in a moment.");

    const sql = this.ctx.storage.sql;
    const plan = loadPlan(sql);
    if (plan === null) return refusal("NO_PLAN", "There is no plan yet. Load the sample first.");
    const { buildId, optionId } = parsed.data;
    if (!plan.builds.some((b) => b.id === buildId)) return refusal("UNKNOWN_BUILD", "That build is not in the plan.");

    const today = todayUtc();
    const option = fixOptions(plan, today, buildId).options.find((o) => o.id === optionId);
    if (option === undefined) return this.staleOption();

    let fixed: Plan;
    try {
      fixed = applyFixOption(plan, option.action);
    } catch (error) {
      if (error instanceof ChangeError) return this.staleOption();
      logError("apply_option_failed", { v: this.name, code: errorName(error) });
      return refusal("INTERNAL", "The option could not be applied. Try again.");
    }

    const lotId = option.action.type === "transfer" ? addedLotId(plan, fixed) : null;
    const details: DecisionDetails =
      lotId === null
        ? { action: option.action, optionId: option.id }
        : { action: option.action, optionId: option.id, lotId };
    const decision: DecisionRecord<DecisionDetails> = {
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      buildId,
      optionType: option.type,
      details,
    };
    try {
      inTransaction(this.ctx.storage, () => {
        savePlan(sql, fixed);
        insertDecision(sql, decision);
      });
    } catch (error) {
      logError("apply_option_failed", { v: this.name, code: errorName(error) });
      return refusal("INTERNAL", "The option could not be applied. Try again.");
    }

    const after = calculate(fixed, today);
    const diffs = diff(calculate(plan, today), after);
    this.refresh({ lastChange: { builds: buildDiffViews(diffs, fixed) } });
    log("option_applied", { v: this.name, kind: option.type });
    try {
      this.inBackground(explainFix(this.chatHost(), option, diffs, fixed, after));
    } catch (error) {
      // The fix is applied and shown; only its written explanation is missing.
      logError("explain_fix_failed", { v: this.name, code: errorName(error) });
    }
    return OK;
  }

  /**
   * Run weekly review (Requirements 13.1 to 13.3). While a review is running or waiting for approval, no other starts:
   * the answer is ok and `state.review` shows that one. Otherwise a new Review_Workflow instance starts. A review
   * whose instance has already ended without telling the agent is marked failed first, so it can't block new ones.
   * Starting one takes a model turn from both turn limiters, because its draft calls the model.
   */
  @callable()
  async runReview(): Promise<Ack> {
    this.markActivity();
    if (this.state.busy !== null) return refusal("BUSY", "Another action is still running. Try again in a moment.");
    if (!getMeta(this.ctx.storage.sql).hasPlan) {
      return refusal("NO_PLAN", "There is no plan yet. Load the sample first.");
    }

    const active = await this.settleActiveReview();
    if (active !== null) {
      this.showReview(active, this.stepsOf(active));
      return OK;
    }
    if (!(await turnAllowed(this.chatHost()))) {
      log("review_rate_limited", { v: this.name, code: "RATE_LIMITED" });
      return {
        ok: false,
        code: "RATE_LIMITED",
        message: rateLimitNotice(RATE_LIMIT_RETRY_SEC),
        retryAfterSec: RATE_LIMIT_RETRY_SEC,
      };
    }
    return this.startReview(false);
  }

  /**
   * Approve (Requirement 13.12): only for the review waiting for approval, with the planner's final text of 1 to
   * 4,000 characters. The final text is stored, then sent as the approval's metadata; the workflow's publish step
   * stores the review as the new baseline. If the approval can't be sent, the review waits again.
   */
  @callable()
  async approveReview(args: CallableArgs["approveReview"]): Promise<Ack> {
    const parsed = ApproveReviewArgs.safeParse(args);
    if (!parsed.success) {
      return refusal(
        "BAD_INPUT",
        `Approve takes { reviewId: string, finalText: string }, with 1 to ${formatQty(MAX_FINAL_TEXT_CHARS)} ` +
          "characters of text.",
      );
    }
    this.markActivity();
    const { reviewId, finalText } = parsed.data;
    const sql = this.ctx.storage.sql;
    const review = getReview(sql, reviewId);
    if (review === null) return refusal("UNKNOWN_REVIEW", "That review is not in this plan.");
    if (review.status !== "waiting" || review.instanceId === null) return refusal("STALE", REVIEW_NOT_WAITING_TEXT);

    // From here the review is publishing, so a second Approve or a Reject from another tab is refused.
    const waitingSteps = this.stepsOf(review);
    updateReview(sql, reviewId, { status: "running", finalText });
    this.showReview(this.reviewRecord(reviewId), applyProgress(waitingSteps, { step: "approval", status: "complete" }));
    try {
      await this.approveWorkflow(review.instanceId, { metadata: { finalText } });
    } catch (error) {
      logError("review_approve_failed", { v: this.name, code: errorName(error) });
      // Only a review that is still publishing goes back to waiting; one the workflow already moved on stays.
      const now = getReview(sql, reviewId);
      if (now !== null && now.status === "running") {
        updateReview(sql, reviewId, { status: "waiting", finalText: null });
        this.showReview(this.reviewRecord(reviewId), waitingSteps);
      }
      return refusal("INTERNAL", "The approval could not be sent. Try again.");
    }
    log("review_approved", { v: this.name });
    return OK;
  }

  /**
   * Reject (Requirement 13.13): only for the review waiting for approval. The review is stored as rejected at once
   * and the baseline is kept. The rejection is then sent to the workflow; if that fails, the instance is stopped
   * instead, and if that fails too, it ends by itself at the approval timeout, with no effect on a rejected review.
   */
  @callable()
  async rejectReview(args: CallableArgs["rejectReview"]): Promise<Ack> {
    const parsed = RejectReviewArgs.safeParse(args);
    if (!parsed.success) return refusal("BAD_INPUT", "Reject takes { reviewId: string }.");
    this.markActivity();
    const { reviewId } = parsed.data;
    const review = getReview(this.ctx.storage.sql, reviewId);
    if (review === null) return refusal("UNKNOWN_REVIEW", "That review is not in this plan.");
    if (review.status !== "waiting" || review.instanceId === null) return refusal("STALE", REVIEW_NOT_WAITING_TEXT);

    this.endReview(review, "rejected");
    try {
      await this.rejectWorkflow(review.instanceId, { reason: REJECT_REASON });
    } catch (error) {
      logError("review_reject_failed", { v: this.name, code: errorName(error) });
      try {
        await this.terminateWorkflow(review.instanceId);
      } catch (stopError) {
        log("review_terminate_failed", { v: this.name, code: errorName(stopError) });
      }
    }
    log("review_rejected", { v: this.name });
    return OK;
  }

  /**
   * Turns the weekly review schedule on or off (Requirements 14.1 and 14.2). It is off until the planner turns it on.
   * On starts a recurring schedule that calls scheduledReview every SCHEDULE_DAYS days, stores its id and shows the
   * next run. Turning it on again keeps the one schedule and its next run, because `scheduleEvery` returns the
   * existing schedule for the same callback and interval. Off cancels it. Either way a plan is required.
   */
  @callable()
  async setSchedule(args: CallableArgs["setSchedule"]): Promise<Ack> {
    const parsed = SetScheduleArgs.safeParse(args);
    if (!parsed.success) return refusal("BAD_INPUT", "Set schedule takes { on: boolean }.");
    this.markActivity();
    if (this.state.busy !== null) return refusal("BUSY", "Another action is still running. Try again in a moment.");

    const sql = this.ctx.storage.sql;
    if (!getMeta(sql).hasPlan) return refusal("NO_PLAN", "There is no plan yet. Load the sample first.");

    try {
      if (!parsed.data.on) {
        await this.cancelWeeklySchedule();
        this.refresh({ schedule: SCHEDULE_OFF });
      } else {
        const weekly = await this.scheduleEvery(SCHEDULE_MS / 1000, "scheduledReview");
        const { scheduleId } = getMeta(sql);
        // Only one weekly schedule is kept. A different stored one can only be left over, so it is cancelled.
        if (scheduleId !== null && scheduleId !== weekly.id) await this.cancelQuietly(scheduleId);
        setMeta(sql, { scheduleId: weekly.id });
        this.refresh({ schedule: scheduleOn(weekly.time * 1000) });
      }
    } catch (error) {
      logError("set_schedule_failed", { v: this.name, code: errorName(error) });
      return refusal("INTERNAL", "The weekly schedule could not be changed. Try again.");
    }
    log("schedule_set", { v: this.name, status: parsed.data.on ? "on" : "off" });
    return OK;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Scheduler callbacks
  //
  // The scheduler calls these by name, so they are public methods. They are not callables: a browser can't reach
  // them. Neither is visitor activity, so neither calls markActivity.
  // -------------------------------------------------------------------------------------------------------------

  /**
   * The weekly schedule's callback (Requirement 14.2), run every SCHEDULE_DAYS days while the schedule is on. A run
   * of a schedule that is no longer the stored one (its cancel failed earlier) cancels that schedule and stops. A
   * direct call, with no `schedule`, does nothing while the schedule is off.
   */
  async scheduledReview(_payload?: unknown, schedule?: Schedule<unknown>): Promise<void> {
    const sql = this.ctx.storage.sql;
    const { scheduleId, hasPlan } = getMeta(sql);
    if (schedule !== undefined && schedule.id !== scheduleId) {
      await this.cancelQuietly(schedule.id);
      return;
    }
    if (scheduleId === null || !hasPlan) return;

    // The SDK moves the schedule's next run to one interval after this run returns.
    this.refresh({ schedule: scheduleOn(Date.now() + SCHEDULE_MS) });
    log("scheduled_review", { v: this.name });
    // A Review_Workflow with `scheduled: true`, unless one is running or waiting for approval. It uses the template
    // draft and makes no model call when the visitor has had no activity for 7 days (Requirement 14.3). No turn
    // limiter applies: the schedule is not a visitor turn, and it runs once a week.
    try {
      if ((await this.settleActiveReview()) !== null) return;
      const started = await this.startReview(true);
      if (!started.ok) log("scheduled_review_not_started", { v: this.name, code: started.code });
    } catch (error) {
      logError("scheduled_review_failed", { v: this.name, code: errorName(error) });
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // The Review_Workflow's calls into the agent
  //
  // Durable Object RPC from src/workflow/review-workflow.ts. They are public so the workflow's `this.agent` stub can
  // call them, and they are not callables, so a browser can't: the WebSocket protocol only runs `@callable()`
  // methods, and the Worker passes HTTP only to the SDK's request handler, which answers 404. Each one is async, so
  // the SDK starts the agent (onStart) before running it on a cold instance. None of them is visitor activity.
  // Each checks that the review is still the active one, so a workflow left running after Reset or Load sample
  // changes nothing.
  // -------------------------------------------------------------------------------------------------------------

  /** The snapshot step: the plan, today and the baseline, or null when the review is no longer starting. */
  async reviewSnapshot(reviewId: string): Promise<ReviewSnapshot | null> {
    if (typeof reviewId !== "string") throw new TypeError("reviewSnapshot takes a review id");
    return reviewSnapshotFrom(this.ctx.storage.sql, reviewId, Date.now());
  }

  /**
   * Reserves Neurons for the draft's model call on the visitor's ledger and the global one, as the chat does. While
   * Workers AI's daily allowance is used up, the reservation is refused, so no call is made (Requirement 16.5).
   */
  async reserveAi(estimate: number): Promise<Awaited<ReturnType<Ledger["reserve"]>>> {
    if (typeof estimate !== "number" || !Number.isFinite(estimate) || estimate < 0) {
      throw new RangeError("reserveAi takes a non-negative number of Neurons");
    }
    const paused = quotaPause(this.state.ai, Date.now());
    if (paused !== null) return { ok: false, reason: "budget", resetsAt: paused };
    return this.reviewLedger().reserve(estimate);
  }

  /** Settles a reservation made by reserveAi with the Neurons the call used. */
  async settleAi(reservationId: string, actualNeurons: number): Promise<void> {
    if (typeof reservationId !== "string" || reservationId.length > 64) throw new TypeError("Bad reservation id");
    if (typeof actualNeurons !== "number" || !Number.isFinite(actualNeurons) || actualNeurons < 0) {
      throw new RangeError("settleAi takes a non-negative number of Neurons");
    }
    await this.reviewLedger().settle(reservationId, actualNeurons);
  }

  /**
   * Records the draft call's numbers (no text) in the call log, and updates whether model-written text is available,
   * as after a chat call. A refusal while Workers AI's allowance is used up keeps the "quota" notice.
   */
  async recordAiCall(usage: UsageRecord | null, outcome: CallOutcome): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    recordCall(sql, usage ?? undefined, todayUtc(now));
    const current = this.state.ai;
    if (!outcome.ok && outcome.reason === "budget" && quotaPause(current, now) !== null) return;
    const next = availabilityAfter(current, outcome, now);
    if (JSON.stringify(next) !== JSON.stringify(current)) this.setState({ ...this.state, ai: next });
  }

  /**
   * The save-draft step: stores the draft, the result it compared, the what-changed list and the asks, and shows the
   * draft with Approve and Reject (Requirement 13.11). True when the draft is saved, now or before (a retried step);
   * false when the review is no longer active.
   */
  async saveReviewDraft(reviewId: string, draft: ReviewDraftRecord): Promise<boolean> {
    if (typeof draft?.text !== "string" || typeof draft.usedTemplate !== "boolean") {
      throw new TypeError("saveReviewDraft takes { text, usedTemplate, result, diffs, asks }");
    }
    const sql = this.ctx.storage.sql;
    const review = getReview(sql, reviewId);
    if (review === null || !isActiveStatus(review.status)) return false;
    if (review.draftText !== null) return true;

    updateReview(sql, reviewId, {
      status: "waiting",
      draftText: draft.text,
      usedTemplate: draft.usedTemplate,
      result: draft.result,
      diff: draft.diffs,
      asks: draft.asks,
    });
    const steps = applyProgress(this.stepsOf(review), { step: "approval", status: "waiting" });
    this.showReview(this.reviewRecord(reviewId), steps);
    log("review_drafted", { v: this.name, kind: draft.usedTemplate ? "template" : "model" });
    return true;
  }

  /**
   * The publish step (Requirements 13.12 and 13.16): stores the review as published with its final text and the plan's
   * result now, which makes it the baseline for "What changed since last review". The final text is the approval's,
   * else the one stored at Approve, else the draft. Idempotent by review id: a retried step finds it published.
   */
  async publishReview(reviewId: string, finalText: string | null): Promise<PublishOutcome> {
    const sql = this.ctx.storage.sql;
    const review = getReview(sql, reviewId);
    if (review === null) return "inactive";
    if (review.status === "published") return "published";
    if (!isActiveStatus(review.status) || review.draftText === null) return "inactive";

    const text = isFinalText(finalText)
      ? finalText
      : isFinalText(review.finalText)
        ? review.finalText
        : review.draftText;
    const now = Date.now();
    const plan = loadPlan(sql);
    updateReview(sql, reviewId, {
      status: "published",
      publishedAt: now,
      finalText: text,
      ...(plan === null ? {} : { result: calculate(plan, todayUtc(now)) }),
    });
    // The new baseline changes the since-review and memory panels, so the plan views are rebuilt with the review.
    const steps = endedSteps(this.stepsOf(review), "published");
    this.refresh({ review: reviewView(this.reviewRecord(reviewId), steps, this.scheduledOf(review)) });
    log("review_published", { v: this.name, kind: review.usedTemplate ? "template" : "model" });
    return "published";
  }

  /**
   * Records how a review ended without a publish: rejected, expired (Requirement 13.15) or failed. True when it
   * changed the review; false when the review had already ended.
   */
  async markReview(reviewId: string, status: "rejected" | "expired" | "failed"): Promise<boolean> {
    if (!REVIEW_ENDINGS.has(status)) throw new TypeError("markReview takes rejected, expired or failed");
    const review = getReview(this.ctx.storage.sql, reviewId);
    if (review === null || !isActiveStatus(review.status)) return false;
    this.endReview(review, status);
    return true;
  }

  /** True when the visitor had activity in the last `days` days. */
  async isActiveWithin(days: number): Promise<boolean> {
    if (typeof days !== "number" || !Number.isFinite(days) || days < 0) throw new RangeError("Bad number of days");
    return activeWithin(getMeta(this.ctx.storage.sql).lastActivityAt, days, Date.now());
  }

  // -------------------------------------------------------------------------------------------------------------
  // Workflow callbacks
  //
  // The SDK calls these when a workflow this agent started reports progress, completes or fails. Each one ignores
  // other workflows, unknown instances and reviews that have already ended (after Reset, Requirement 2.8).
  // -------------------------------------------------------------------------------------------------------------

  /** Moves the review's step list forward (Requirement 13.5). */
  override async onWorkflowProgress(workflowName: string, instanceId: string, progress: unknown): Promise<void> {
    if (workflowName !== REVIEW_WORKFLOW_BINDING) return;
    const parsed = parseProgress(progress);
    const review = this.reviewForInstance(instanceId);
    if (parsed === null || review === null || !isActiveStatus(review.status)) return;
    this.showReview(review, applyProgress(this.stepsOf(review), parsed));
  }

  /**
   * A workflow that ended with an error (Requirement 13.14). A step failed after its retries: the review is marked
   * failed, with that step failed, and nothing is published. While the review waits for approval, the only error
   * reported is the rejection that waitForApproval reports, so that one marks it rejected. The error text is not
   * logged or stored.
   */
  override async onWorkflowError(workflowName: string, instanceId: string, _error: string): Promise<void> {
    if (workflowName !== REVIEW_WORKFLOW_BINDING) return;
    const review = this.reviewForInstance(instanceId);
    if (review === null || !isActiveStatus(review.status)) return;
    const approval = this.stepsOf(review).find((s) => s.id === "approval");
    const ending: ReviewEnding = review.status === "waiting" && approval?.status === "waiting" ? "rejected" : "failed";
    this.endReview(review, ending);
  }

  /**
   * A workflow that ended by calling reportComplete. Every ending records itself first, so the review has normally
   * ended; the panel is brought up to date. A review still active here ended without a record, so it is marked
   * failed, and Run weekly review can start a new one.
   */
  override async onWorkflowComplete(workflowName: string, instanceId: string, _result?: unknown): Promise<void> {
    if (workflowName !== REVIEW_WORKFLOW_BINDING) return;
    const review = this.reviewForInstance(instanceId);
    if (review === null) return;
    if (isActiveStatus(review.status)) {
      this.endReview(review, "failed");
      return;
    }
    const ending = endingOf(review.status);
    if (ending !== null && this.state.review?.reviewId === review.id) {
      this.showReview(review, endedSteps(this.stepsOf(review), ending));
    }
  }

  /**
   * The idle check (Requirement 14.5), scheduled IDLE_DAYS after the first visitor activity. With visitor activity
   * less than IDLE_DAYS ago, it schedules itself again for IDLE_DAYS after that activity and stores the new id.
   * Otherwise it turns the weekly schedule off, stops an active review, and calls `destroy()`, which deletes all of the
   * visitor's storage and alarms and then ends this instance.
   *
   * Tests may call it directly after setting `lastActivityAt` through the store. A direct call has no `schedule`, so
   * the stored check is still pending; when this one reschedules, the stored check is cancelled, leaving one.
   */
  async idleCheck(_payload?: unknown, schedule?: Schedule<unknown>): Promise<void> {
    const sql = this.ctx.storage.sql;
    const { lastActivityAt, idleScheduleId } = getMeta(sql);
    if (lastActivityAt !== null && Date.now() - lastActivityAt < IDLE_MS) {
      try {
        const next = await this.schedule(idleCheckAt(lastActivityAt), "idleCheck");
        setMeta(sql, { idleScheduleId: next.id });
      } catch (error) {
        // With no id stored, the next visitor activity schedules a new check.
        setMeta(sql, { idleScheduleId: null });
        logError("idle_check_failed", { v: this.name, code: errorName(error) });
        return;
      }
      if (idleScheduleId !== null && idleScheduleId !== schedule?.id) await this.cancelQuietly(idleScheduleId);
      return;
    }

    log("idle_cleanup", { v: this.name });
    await this.cancelWeeklySchedule();
    // A review left running would call back into this agent later and store its tables again.
    await this.stopActiveReview();
    await this.destroy();
  }

  // -------------------------------------------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Recalculates the plan on today's UTC date and sets the state: the header, the board, the since-review panel, the
   * selected build's detail and options, and the memory panel. `patch` sets other fields first; the pending card,
   * the review, `ai`, `schedule` and `busy` otherwise stay as they are. `select` changes the selected build (null
   * clears it); without it the current selection is kept, and dropped if the build is gone. With no plan, the plan
   * panels are emptied, along with the pending card and the last change. The state is only written when it changed.
   */
  private refresh(patch: Partial<ClientState> = {}, select?: string | null): void {
    const sql = this.ctx.storage.sql;
    const merged: ClientState = { ...this.state, ...patch };
    // A model pause that has ended (an "error" after 60 s, "budget" or "quota" after 00:00 UTC) is lifted here.
    const base: ClientState = { ...merged, ai: currentAvailability(merged.ai, Date.now()) };
    const plan = loadPlan(sql);

    let views: PlanViews;
    let next: ClientState;
    if (plan === null) {
      views = emptyPlanViews();
      next = { ...base, ...views, pendingCard: null, lastChange: null };
    } else {
      const meta = getMeta(sql);
      const baseline = latestPublished(sql);
      views = planViews({
        plan,
        asOf: todayUtc(),
        d0: meta.d0,
        history: listLotEvents(sql),
        baseline:
          baseline === null
            ? null
            : {
                publishedAt: baseline.publishedAt ?? baseline.createdAt,
                summary: baseline.finalText ?? baseline.draftText ?? "",
                result: baseline.result,
              },
        cards: listCards(sql, { status: "applied", limit: HISTORY_READ_LIMIT }),
        decisions: listDecisions(sql).slice(-HISTORY_READ_LIMIT),
        selectedBuildId: select === undefined ? (base.selected?.buildId ?? null) : select,
      });
      next = { ...base, ...views };
    }

    if (JSON.stringify(next) !== JSON.stringify(this.state)) this.setState(next);
  }

  /**
   * What the chat pipeline needs from this agent, for one callable. The IP hash comes from the calling WebSocket
   * connection, which the SDK puts in the invocation context of every callable (`getCurrentAgent().connection`).
   * A call over Durable Object RPC has no connection, and its IP hash is null.
   */
  private chatHost(): ChatHost {
    const { connection } = getCurrentAgent();
    return {
      sql: this.ctx.storage.sql,
      storage: this.ctx.storage,
      env: this.env,
      visitorId: this.name,
      runner: (this.modelRunner ??= runnerFor(this.env)),
      ipHash: connection === undefined ? null : connectionIpHash(connection),
      state: () => this.state,
      patch: (fields) => this.setState({ ...this.state, ...fields }),
      refresh: (fields) => this.refresh(fields),
      broadcast: (message) => this.broadcast(JSON.stringify(message)),
      markActivity: () => this.markActivity(),
    };
  }

  /** Recalculates the options panel and refuses an option that no longer matches the plan. */
  private staleOption(): Ack {
    this.refresh();
    return refusal("STALE", STALE_OPTION_TEXT);
  }

  /**
   * Records visitor activity (Requirement 14.4). Scheduled runs don't call this. On the first activity, when no idle
   * check is stored, the idle check is scheduled IDLE_DAYS out, in the background so this stays synchronous for the
   * chat pipeline; `whenIdle()` waits for it. The check stays scheduled through Reset (store.clearPlanData keeps its
   * id), because the AI usage rows a reset keeps must still be deleted after IDLE_DAYS idle.
   */
  private markActivity(): void {
    const sql = this.ctx.storage.sql;
    setMeta(sql, { lastActivityAt: Date.now() });
    if (this.idleCheckPending || getMeta(sql).idleScheduleId !== null) return;
    this.idleCheckPending = true;
    this.inBackground(
      this.startIdleCheck().finally(() => {
        this.idleCheckPending = false;
      }),
    );
  }

  /** Schedules the idle check IDLE_DAYS after the latest activity and stores its id. */
  private async startIdleCheck(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const { lastActivityAt } = getMeta(sql);
    const check = await this.schedule(idleCheckAt(lastActivityAt ?? Date.now()), "idleCheck");
    setMeta(sql, { idleScheduleId: check.id });
  }

  // -------------------------------------------------------------------------------------------------------------
  // The weekly review
  // -------------------------------------------------------------------------------------------------------------

  /**
   * The review that is running or waiting for approval, or null. When the Workflows service says that review's
   * instance has already ended (its error report to the agent is best effort and can be lost), it is marked failed
   * and null is returned. A status that can't be read keeps the review active.
   */
  private async settleActiveReview(): Promise<ReviewRecord | null> {
    const sql = this.ctx.storage.sql;
    const active = activeReview(sql);
    if (active === null || active.instanceId === null) return active;
    let ended = false;
    try {
      const status = await this.getWorkflowStatus(REVIEW_WORKFLOW_BINDING, active.instanceId);
      ended = ENDED_INSTANCE.has(status.status);
    } catch (error) {
      log("review_status_failed", { v: this.name, code: errorName(error) });
    }
    if (!ended) return getReview(sql, active.id);
    const now = getReview(sql, active.id);
    if (now !== null && isActiveStatus(now.status)) {
      log("review_instance_ended", { v: this.name, status: now.status });
      this.endReview(now, "failed");
    }
    return activeReview(sql);
  }

  /**
   * Starts a review: stores it as running with its instance id, shows every step queued, and starts the
   * Review_Workflow. The check for an active review and the insert run with no await between them, so two calls at
   * once can't both start one (Requirement 13.2). The instance id is chosen here, before the instance exists, so the
   * first progress report already finds its review. If the instance can't be created, the review is marked failed.
   */
  private async startReview(scheduled: boolean): Promise<Ack> {
    const sql = this.ctx.storage.sql;
    if (!getMeta(sql).hasPlan) return refusal("NO_PLAN", "There is no plan yet. Load the sample first.");
    const active = activeReview(sql);
    if (active !== null) {
      this.showReview(active, this.stepsOf(active));
      return OK;
    }

    const reviewId = crypto.randomUUID();
    const instanceId = instanceIdFor(reviewId);
    insertReview(sql, { id: reviewId, instanceId, status: "running", createdAt: Date.now() });
    this.showReview(this.reviewRecord(reviewId), queuedSteps(), scheduled);
    const params: ReviewParams = { reviewId, scheduled };
    try {
      await this.runWorkflow(REVIEW_WORKFLOW_BINDING, params, {
        id: instanceId,
        metadata: { reviewId, scheduled },
        agentBinding: PLAN_AGENT_BINDING,
      });
    } catch (error) {
      logError("review_start_failed", { v: this.name, code: errorName(error) });
      const review = getReview(sql, reviewId);
      if (review !== null && isActiveStatus(review.status)) this.endReview(review, "failed");
      return refusal("INTERNAL", "The weekly review could not be started. Try again.");
    }
    log("review_started", { v: this.name, kind: scheduled ? "scheduled" : "manual" });
    return OK;
  }

  /** Stores how a review ended and shows it, with its steps settled for that ending. */
  private endReview(review: ReviewRecord, ending: Exclude<ReviewEnding, "published">): void {
    const steps = endedSteps(this.stepsOf(review), ending);
    updateReview(this.ctx.storage.sql, review.id, { status: ending });
    this.showReview(this.reviewRecord(review.id), steps);
    log("review_ended", { v: this.name, status: ending, step: steps.find((s) => s.status === "failed")?.id ?? "" });
  }

  /** A stored review that must exist: one this agent just read or wrote. */
  private reviewRecord(reviewId: string): ReviewRecord {
    const review = getReview(this.ctx.storage.sql, reviewId);
    if (review === null) throw new Error("The review is missing");
    return review;
  }

  /** The review a workflow instance runs: its id is in the instance id (instanceIdFor). Null for any other id. */
  private reviewForInstance(instanceId: string): ReviewRecord | null {
    const reviewId = reviewIdOf(instanceId);
    const review = reviewId === null ? null : getReview(this.ctx.storage.sql, reviewId);
    return review !== null && review.instanceId === instanceId ? review : null;
  }

  /** The review's steps as shown, or the steps its status implies when the panel shows another review. */
  private stepsOf(review: ReviewRecord): StepView[] {
    const shown = this.state.review;
    if (shown === null || shown.reviewId !== review.id) return stepsForStatus(review.status);
    return shown.steps.map((s) => ({ ...s }));
  }

  /** Whether the schedule started the review: from the panel, else from the metadata runWorkflow stored. */
  private scheduledOf(review: ReviewRecord): boolean {
    const shown = this.state.review;
    if (shown !== null && shown.reviewId === review.id) return shown.scheduled;
    if (review.instanceId === null) return false;
    try {
      return this.getWorkflow(review.instanceId)?.metadata?.scheduled === true;
    } catch {
      return false;
    }
  }

  /**
   * Shows a review in the panel. A review older than the one shown is left out of it: only the newest run is shown.
   * The state is only written when the panel changed.
   */
  private showReview(review: ReviewRecord, steps: readonly StepView[], scheduled?: boolean): void {
    const shown = this.state.review;
    if (shown !== null && shown.reviewId !== review.id && shown.createdAt > review.createdAt) return;
    const view = reviewView(review, steps, scheduled ?? this.scheduledOf(review));
    if (JSON.stringify(view) !== JSON.stringify(shown)) this.setState({ ...this.state, review: view });
  }

  /** The Ledger the review's draft calls are charged to: the visitor's ledger and the global BudgetCounter. */
  private reviewLedger(): Ledger {
    return budgetLedger({
      sql: this.ctx.storage.sql,
      global: this.env.BUDGET.getByName(GLOBAL_BUDGET_NAME),
      visitorBudget: parseVisitorBudget(this.env.VISITOR_DAILY_NEURONS),
    });
  }

  /**
   * Stops every review that is running or waiting for approval and marks it discarded, so its later callbacks are
   * ignored (Requirement 2.8). Terminating isn't supported under `wrangler dev`, so a failure there is logged and the
   * review is still discarded.
   */
  private async stopActiveReview(): Promise<void> {
    const sql = this.ctx.storage.sql;
    for (let review = activeReview(sql); review !== null; review = activeReview(sql)) {
      if (review.instanceId !== null) {
        try {
          await this.terminateWorkflow(review.instanceId);
        } catch (error) {
          log("review_terminate_failed", { v: this.name, code: errorName(error) });
        }
      }
      updateReview(sql, review.id, { status: "discarded" });
    }
  }

  /**
   * Cancels the weekly review schedule when one is set (setSchedule sets it). Load sample, Reset, setSchedule off and
   * the idle cleanup turn it off. The id is cleared even when the cancel fails; scheduledReview then cancels the
   * schedule on its next run, because its id is no longer the stored one.
   */
  private async cancelWeeklySchedule(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const { scheduleId } = getMeta(sql);
    if (scheduleId === null) return;
    await this.cancelQuietly(scheduleId);
    setMeta(sql, { scheduleId: null });
  }

  /** Cancels one schedule. A failure is logged, never thrown. */
  private async cancelQuietly(id: string): Promise<void> {
    try {
      await this.cancelSchedule(id);
    } catch (error) {
      log("schedule_cancel_failed", { v: this.name, code: errorName(error) });
    }
  }
}
