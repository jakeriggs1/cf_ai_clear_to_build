// The visitor's Plan_Agent: one Agents SDK agent per Visitor_Id, backed by a SQLite Durable Object (Requirements 1.5,
// 2, 5, 6, 11.13 to 11.15, 12, 15 and 17.8).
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

import { Agent, callable, getCurrentAgent } from "agents";
import type { Connection, ConnectionContext } from "agents";
import { z } from "zod";

import type { ModelRunner } from "../ai/client";
import { runnerFor } from "../ai/stub";
import { currentAvailability, releaseOpenReservations } from "./budget";
import { applyCard, discardCard, editCard, explainFix, explainOptionsOnce, manualCard, sendMessage } from "./chat";
import type { ChatHost } from "./chat";
import {
  activeReview,
  addLotEvents,
  clearPlanData,
  createTables,
  getMeta,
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
import type { DecisionRecord } from "./store";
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
import type { Ack, CallableArgs, ChatMessage, ClientState, ErrorCode, UsageReport } from "../shared/protocol";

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

const SCHEDULE_OFF: ClientState["schedule"] = { on: false, nextRun: null, nextRunLabel: null };

function refusal(code: ErrorCode, message: string): Ack {
  return { ok: false, code, message };
}

/** The answer of a callable that a later task fills in. */
function notAvailableYet(): Ack {
  return refusal("BAD_INPUT", "Not available yet.");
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

  // The callables below are filled in by later tasks. They are declared now so the client protocol is complete.

  /** Task 10: start the weekly review. */
  @callable()
  async runReview(): Promise<Ack> {
    return notAvailableYet();
  }

  /** Task 10: approve the review draft. */
  @callable()
  async approveReview(_args: CallableArgs["approveReview"]): Promise<Ack> {
    return notAvailableYet();
  }

  /** Task 10: reject the review draft. */
  @callable()
  async rejectReview(_args: CallableArgs["rejectReview"]): Promise<Ack> {
    return notAvailableYet();
  }

  /** Task 9.9: turn the weekly schedule on or off. */
  @callable()
  async setSchedule(_args: CallableArgs["setSchedule"]): Promise<Ack> {
    return notAvailableYet();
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

  /** Records visitor activity (Requirement 14.4). Scheduled runs don't call this. */
  private markActivity(): void {
    setMeta(this.ctx.storage.sql, { lastActivityAt: Date.now() });
    // Task 9.9 hooks in here: on the first activity, schedule the 30-day idle check (meta.idleScheduleId).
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

  /** Cancels the weekly review schedule when one is set. Task 9.9 sets it; Load sample and Reset turn it off. */
  private async cancelWeeklySchedule(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const { scheduleId } = getMeta(sql);
    if (scheduleId === null) return;
    try {
      await this.cancelSchedule(scheduleId);
    } catch (error) {
      log("schedule_cancel_failed", { v: this.name, code: errorName(error) });
    }
    setMeta(sql, { scheduleId: null });
  }
}
