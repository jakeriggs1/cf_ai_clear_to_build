// The Plan_Agent's side of the Budget_Guard and of model availability (Requirements 16.5 and 18.1 to 18.3).
//
// budgetLedger builds the Ledger the AI_Client charges each model call to. It is two ledgers in one:
// - the visitor's own daily ledger, kept in the agent's SQLite (ctb_ai_usage) with the pure functions of
//   src/budget/ledger.ts and a budget of VISITOR_DAILY_NEURONS (default 1,500);
// - the global daily ledger in the BudgetCounter Durable Object named "global", shared by every visitor.
// A call reserves on the visitor's ledger first, then on the global one. When the global ledger refuses, or can't be
// reached, the visitor's reservation is released again, so a refused call costs the visitor nothing. Settling
// settles both. The ids are random UUIDs, which fit the BudgetCounter's id rule (1 to 64 letters, digits or hyphens).
// The BudgetCounter never sees the Visitor_Id.
//
// The availability helpers are pure. They turn a call's result into the `ai` field of the synced state:
// - a refusal by either ledger ("budget") and Workers AI's used-up daily allocation ("quota") last until 00:00 UTC;
// - a failed or timed-out call ("error") lasts 60 seconds;
// - any call that reached the model and answered, even with JSON that failed the schema, makes it available again.
// Every unavailable state carries `until`, the time it ends, so the agent can lift it on its next action.

import type { AiFailureReason, Ledger, UsageRecord } from "../ai/client";
import { emptyLedger, reserve, resetsAt, settle } from "../budget/ledger";
import type { LedgerState } from "../budget/ledger";
import { startOfDayMs, todayUtc } from "../shared/clock";
import type { AiAvailability, EpochMs, IsoDate } from "../shared/protocol";
import { addCallRecord, getUsageRow, putUsageRow } from "./store";

/** The visitor's daily budget when VISITOR_DAILY_NEURONS is missing or invalid. */
export const DEFAULT_VISITOR_DAILY_NEURONS = 1500;

/** The name of the one BudgetCounter instance: `env.BUDGET.getByName(GLOBAL_BUDGET_NAME)`. */
export const GLOBAL_BUDGET_NAME = "global";

/** How long a failed or timed-out call marks model-written text unavailable. */
export const AI_ERROR_PAUSE_MS = 60_000;

/**
 * The visitor's daily budget from VISITOR_DAILY_NEURONS: a whole number of Neurons of at least 1. A missing value,
 * or anything else, gives the default of 1,500.
 */
export function parseVisitorBudget(raw: unknown): number {
  const value =
    typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isSafeInteger(value) && value >= 1 ? value : DEFAULT_VISITOR_DAILY_NEURONS;
}

/** What budgetLedger needs from the BudgetCounter: its two RPC methods. */
export interface GlobalBudget {
  reserve(id: string, estimate: number, today: IsoDate): Promise<{ ok: true } | { ok: false; resetsAt: IsoDate }>;
  settle(id: string, actual: number, today: IsoDate): Promise<void>;
}

export interface BudgetLedgerOptions {
  /** The Plan_Agent's `ctx.storage.sql`. */
  readonly sql: SqlStorage;
  /** The BudgetCounter named "global", or a stand-in with the same methods. */
  readonly global: GlobalBudget;
  /** The visitor's daily budget in Neurons. */
  readonly visitorBudget: number;
  /** The clock, for the UTC day. Defaults to Date.now. */
  readonly now?: () => EpochMs;
  /** The reservation id. Defaults to crypto.randomUUID. */
  readonly newId?: () => string;
}

/**
 * The Ledger for one visitor's model calls: the visitor's ledger in SQLite and the global BudgetCounter together.
 *
 * - reserve(estimate) reserves on the visitor's ledger, then on the global one. Either refusing gives
 *   `{ ok: false, reason: "budget", resetsAt }` with the day the totals start again. If the global ledger refuses
 *   or throws, the visitor's reservation is released first; a throw is passed on, and the AI_Client turns it into
 *   reason "error".
 * - settle(id, actual) commits `actual` on both ledgers on today's UTC day and counts one call on the visitor's
 *   row. The visitor's row is written before the global call is awaited.
 */
export function budgetLedger(options: BudgetLedgerOptions): Ledger {
  const { sql, global, visitorBudget } = options;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());

  // Reads the visitor's row for `day`, applies `change` to its ledger, and writes it back with `addCalls` more calls.
  const updateVisitor = (day: IsoDate, change: (state: LedgerState) => LedgerState, addCalls: number): void => {
    const row = getUsageRow(sql, day);
    putUsageRow(sql, { ledger: change(row?.ledger ?? emptyLedger(day)), calls: (row?.calls ?? 0) + addCalls });
  };

  // Gives back a reservation without committing anything or counting a call.
  const release = (id: string): void => {
    const day = todayUtc(now());
    updateVisitor(day, (state) => settle(state, day, id, 0), 0);
  };

  return {
    async reserve(estimate) {
      const day = todayUtc(now());
      const id = newId();
      const row = getUsageRow(sql, day);
      const visitor = reserve(row?.ledger ?? emptyLedger(day), day, id, estimate, visitorBudget);
      if (!visitor.ok) return { ok: false, reason: "budget", resetsAt: resetsAt(day) };
      putUsageRow(sql, { ledger: visitor.state, calls: row?.calls ?? 0 });

      let answer: Awaited<ReturnType<GlobalBudget["reserve"]>>;
      try {
        answer = await global.reserve(id, estimate, day);
      } catch (error) {
        release(id);
        throw error;
      }
      if (!answer.ok) {
        release(id);
        return { ok: false, reason: "budget", resetsAt: answer.resetsAt };
      }
      return { ok: true, id };
    },

    async settle(id, actualNeurons) {
      const day = todayUtc(now());
      updateVisitor(day, (state) => settle(state, day, id, actualNeurons), 1);
      await global.settle(id, actualNeurons, day);
    },
  };
}

/**
 * Releases every open reservation on the visitor's ledger for `day`, without committing anything. The agent calls
 * this when it starts: a fresh start means no model call of the old instance is still running, so its reservations
 * would otherwise hold Neurons until the day ends.
 */
export function releaseOpenReservations(sql: SqlStorage, day: IsoDate): void {
  const row = getUsageRow(sql, day);
  if (row === null || Object.keys(row.ledger.reserved).length === 0) return;
  putUsageRow(sql, { ledger: { ...row.ledger, reserved: {} }, calls: row.calls });
}

/** Records one model call's numbers, with no text, when the call reached the model (`usage` is present). */
export function recordCall(sql: SqlStorage, usage: UsageRecord | undefined, day: IsoDate): void {
  if (usage === undefined) return;
  addCallRecord(sql, { ...usage, day });
}

// ---------------------------------------------------------------------------------------------------------------
// Model availability
// ---------------------------------------------------------------------------------------------------------------

/** A model call's result, as far as availability is concerned. "invalid" means the model answered. */
export type CallOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AiFailureReason | "invalid"; readonly resetsAt?: IsoDate };

const AVAILABLE: AiAvailability = Object.freeze({ available: true, reason: "ok" }) as AiAvailability;

/**
 * The `ai` state after a call with this outcome, at time `now`.
 * - A success, or an answer that failed the schema, makes the model available.
 * - "budget" and "quota" make it unavailable until 00:00 UTC on `resetsAt` (the next UTC day when not given).
 * - "timeout" and "error" make it unavailable, with reason "error", for AI_ERROR_PAUSE_MS.
 * Returns `current` itself when it is already available and the call succeeded.
 */
export function availabilityAfter(current: AiAvailability, outcome: CallOutcome, now: EpochMs): AiAvailability {
  if (outcome.ok || outcome.reason === "invalid") return current.available ? current : { ...AVAILABLE };
  if (outcome.reason === "budget" || outcome.reason === "quota") {
    const day = outcome.resetsAt ?? resetsAt(todayUtc(now));
    return { available: false, reason: outcome.reason, resetsAt: day, until: startOfDayMs(day) };
  }
  return { available: false, reason: "error", until: now + AI_ERROR_PAUSE_MS };
}

/**
 * `ai` with an ended pause lifted: an unavailable state whose `until` has passed, or that has no `until`, becomes
 * available. Returns `ai` itself when nothing changes.
 */
export function currentAvailability(ai: AiAvailability, now: EpochMs): AiAvailability {
  if (ai.available) return ai;
  if (ai.until !== undefined && now < ai.until) return ai;
  return { ...AVAILABLE };
}

/**
 * When Workers AI has reported its daily allocation used up and 00:00 UTC hasn't come yet, the day the model comes
 * back; otherwise null. Model calls are not made while this is set (Requirement 16.5).
 */
export function quotaPause(ai: AiAvailability, now: EpochMs): IsoDate | null {
  if (ai.available || ai.reason !== "quota" || ai.until === undefined || now >= ai.until) return null;
  return ai.resetsAt ?? todayUtc(ai.until);
}
