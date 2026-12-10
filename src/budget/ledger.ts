// The daily Neuron ledger, shared by the global BudgetCounter and the Plan_Agent's per-visitor ledger.
//
// A model call reserves a worst-case estimate before it runs and settles with its actual cost after it. A
// reservation is refused when the Neurons already committed today, plus every open reservation, plus the new estimate
// would go over the budget. Totals start again at 00:00 UTC: the caller passes today's UTC date, and any function
// that sees a date different from the ledger's day starts from a fresh ledger for that date first.
//
// Everything here is pure. Nothing reads the clock or draws random numbers, and no function changes the state it is
// given; each returns a new state instead (or the same object when nothing changed).

import { addDays, isIsoDate } from "../engine/dates";
import type { IsoDate } from "../engine/dates";

/** One day's ledger. `reserved` maps a call id to the Neurons reserved for it and not yet settled. */
export interface LedgerState {
  day: IsoDate;
  committed: number;
  reserved: Record<string, number>;
}

// Workers AI prices for @cf/meta/llama-3.3-70b-instruct-fp8-fast, in Neurons per million tokens, from the Workers AI
// pricing page.
export const NEURONS_PER_M_INPUT = 26_668;
export const NEURONS_PER_M_OUTPUT = 204_805;

// Characters per input token for the up-front estimate. A low ratio, so the estimate errs high.
const CHARS_PER_TOKEN = 3.5;

// A short, quoted copy of a bad value for error messages.
function show(value: unknown): string {
  const text = typeof value === "string" ? value : String(value);
  return JSON.stringify(text.length > 40 ? text.slice(0, 40) + "..." : text);
}

function checkAmount(name: string, value: number): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${name} ${show(value)}: expected a finite number of at least 0`);
  }
}

function checkDay(name: string, value: IsoDate): void {
  if (!isIsoDate(value)) {
    throw new Error(`Invalid ${name} ${show(value)}: expected a real calendar date in YYYY-MM-DD form`);
  }
}

function checkId(id: string): void {
  if (typeof id !== "string" || id.length === 0) {
    throw new Error(`Invalid call id ${show(id)}: expected a non-empty string`);
  }
}

// The state to work from on `today`: the given state when it is for today, otherwise a fresh one. Any change of day
// starts fresh, including a date earlier than the stored one, which only happens if the clock goes back across
// midnight.
function forDay(s: LedgerState, today: IsoDate): LedgerState {
  return s.day === today ? s : emptyLedger(today);
}

function sumReserved(reserved: Record<string, number>): number {
  let total = 0;
  for (const amount of Object.values(reserved)) total += amount;
  return total;
}

/** A ledger for `day` with nothing committed or reserved. Throws if `day` isn't a real "YYYY-MM-DD" date. */
export function emptyLedger(day: IsoDate): LedgerState {
  checkDay("day", day);
  return { day, committed: 0, reserved: {} };
}

/**
 * Reserves `estimate` Neurons for the call `id` against `budget`.
 *
 * Refuses (`ok` false) when `committed + sum(reserved) + estimate` would exceed `budget`; reaching the budget exactly
 * is allowed. Also refuses when `id` already holds a reservation today: the first reservation stays as it was, so a
 * repeated reserve can't change or double an amount that is still open. A refused reserve returns the state for
 * today unchanged, which is a fresh state when the day rolled.
 *
 * Throws if `today` isn't a real date, `id` is empty, or `estimate` or `budget` isn't a finite number of at least 0.
 */
export function reserve(
  s: LedgerState,
  today: IsoDate,
  id: string,
  estimate: number,
  budget: number,
): { state: LedgerState; ok: boolean } {
  checkDay("today", today);
  checkId(id);
  checkAmount("estimate", estimate);
  checkAmount("budget", budget);
  const current = forDay(s, today);
  if (Object.hasOwn(current.reserved, id)) return { state: current, ok: false };
  if (current.committed + sumReserved(current.reserved) + estimate > budget) return { state: current, ok: false };
  // A computed key in a literal always makes an own property, even for an id such as "__proto__".
  return {
    state: { day: current.day, committed: current.committed, reserved: { ...current.reserved, [id]: estimate } },
    ok: true,
  };
}

/**
 * Settles the call `id`: releases its reservation, if it has one today, and adds `actual` to today's committed total.
 *
 * The actual cost is always added, because the call happened. That holds for an id with no reservation, and for a
 * reservation made before the day rolled, whose actual cost counts toward the new day.
 *
 * Settling the same id twice releases the reservation once but adds `actual` both times. After the first settle the
 * id is no longer reserved, and the ledger keeps no record of settled ids, so a repeat looks the same as a call that
 * was never reserved. Counting it again can only make the ledger stricter. Callers settle each id once.
 *
 * Throws if `today` isn't a real date, `id` is empty, or `actual` isn't a finite number of at least 0.
 */
export function settle(s: LedgerState, today: IsoDate, id: string, actual: number): LedgerState {
  checkDay("today", today);
  checkId(id);
  checkAmount("actual", actual);
  const current = forDay(s, today);
  const reserved = Object.hasOwn(current.reserved, id)
    ? Object.fromEntries(Object.entries(current.reserved).filter(([key]) => key !== id))
    : { ...current.reserved };
  return { day: current.day, committed: current.committed + actual, reserved };
}

/**
 * The Neurons left today after the committed total and the open reservations, never below 0. A ledger for another
 * day counts as empty, so the whole budget is available.
 *
 * Throws if `today` isn't a real date or `budget` isn't a finite number of at least 0.
 */
export function available(s: LedgerState, today: IsoDate, budget: number): number {
  checkDay("today", today);
  checkAmount("budget", budget);
  const current = forDay(s, today);
  return Math.max(0, budget - current.committed - sumReserved(current.reserved));
}

/** The date the totals start again, at 00:00 UTC: the day after `today`. Throws if `today` isn't a real date. */
export function resetsAt(today: IsoDate): IsoDate {
  checkDay("today", today);
  return addDays(today, 1);
}

/**
 * The Neurons for a call with the given token counts at the published prices, rounded up to a whole Neuron.
 * Throws if either count isn't a finite number of at least 0.
 */
export function neuronsFor(inputTokens: number, outputTokens: number): number {
  checkAmount("input token count", inputTokens);
  checkAmount("output token count", outputTokens);
  return Math.ceil((inputTokens * NEURONS_PER_M_INPUT) / 1e6 + (outputTokens * NEURONS_PER_M_OUTPUT) / 1e6);
}

/**
 * The input tokens to assume for `chars` characters of prompt before the model reports its usage: one token per
 * 3.5 characters, rounded up. Throws if `chars` isn't a finite number of at least 0.
 */
export function estimateInputTokens(chars: number): number {
  checkAmount("character count", chars);
  return Math.ceil(chars / CHARS_PER_TOKEN);
}
