// The global daily Neuron budget, shared by every visitor. The App uses one instance, named "global":
// `env.BUDGET.getByName("global")`. The Worker never routes requests to it; only the App's own code calls it, over RPC.
//
// Each model call reserves a worst-case estimate here before it runs and settles with its actual cost after it,
// through the pure functions in ledger.ts. The caller passes today's UTC date, so the totals start again at 00:00 UTC
// and tests can choose the day.
//
// Storage. The whole ledger is one value under one key in the object's synchronous key-value storage
// (`ctx.storage.kv`, which SQLite-backed Durable Objects have). Each method reads the value, works out the new one and
// writes it back without awaiting anything, so two calls can't interleave, and the runtime holds the reply until the
// write is durable.
//
// What is stored: the day, the committed total, and for each open reservation its id, its Neurons and the time it was
// made. Reservation ids are random strings chosen by the caller, limited to letters, digits and hyphens. The object
// never receives a visitor id, an IP address or any text.
//
// Stale reservations. A reservation that is never settled, because its caller crashed or lost its connection, would
// hold its Neurons until the day ends. Every call first releases the reservations made 5 minutes or more earlier,
// without committing anything for them. The longest model call is a stream with a 45 s limit, so a live call is never
// released. The time comes from Date.now() in this file, which keeps ledger.ts pure. If a released call settles
// later, its actual cost is still added, as for any settle.

import { DurableObject } from "cloudflare:workers";

import { isIsoDate } from "../engine/dates";
import type { IsoDate } from "../engine/dates";
import * as ledger from "./ledger";
import type { LedgerState } from "./ledger";

/** The storage key of the one stored value. */
export const STATE_KEY = "ledger";

/** A reservation this old, in milliseconds, is released on the next call. */
export const STALE_AFTER_MS = 5 * 60 * 1000;

/** The global daily budget when GLOBAL_DAILY_NEURONS is missing or invalid. */
export const DEFAULT_DAILY_NEURONS = 8000;

// The Workers AI Free plan's daily allocation. The budget must stay below it (Requirement 18.4).
const FREE_PLAN_DAILY_NEURONS = 10_000;

// A UUID fits. Excluding underscores also rules out "__proto__", which can't be a plain object key.
const RESERVATION_ID = /^[A-Za-z0-9-]{1,64}$/;

/** The stored value: the ledger, and the time each open reservation was made. */
export interface StoredLedger {
  state: LedgerState;
  /** Milliseconds since the epoch, from Date.now(), for each id in `state.reserved` and no others. */
  reservedAt: Record<string, number>;
}

/** What `usage` reports: today's committed total, the sum of the open reservations, and the budget. */
export interface BudgetUsage {
  day: IsoDate;
  committed: number;
  reserved: number;
  budget: number;
}

/**
 * The global daily budget from GLOBAL_DAILY_NEURONS: a whole number of Neurons from 1 up to, but not including, the
 * Free plan's 10,000 a day. A missing value, or anything else, gives the default of 8,000.
 */
export function parseBudget(raw: unknown): number {
  const value = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(value) && value >= 1 && value < FREE_PLAN_DAILY_NEURONS ? value : DEFAULT_DAILY_NEURONS;
}

function checkToday(today: unknown): void {
  if (!isIsoDate(today)) {
    const text = String(today);
    const shown = JSON.stringify(text.length > 40 ? text.slice(0, 40) + "..." : text);
    throw new Error(`Invalid today ${shown}: expected a real calendar date in YYYY-MM-DD form`);
  }
}

// The message leaves the id out, so a caller's mistake can't put text into a log.
function checkReservationId(id: unknown): void {
  if (typeof id !== "string" || !RESERVATION_ID.test(id)) {
    throw new Error("Invalid reservation id: expected 1 to 64 letters, digits or hyphens, such as a UUID");
  }
}

// `stored` without the reservations made STALE_AFTER_MS or more before `now`. A reservation with no recorded time is
// released too, since its age is unknown. Returns `stored` itself when nothing is released.
function releaseStale(stored: StoredLedger, now: number): StoredLedger {
  const all = Object.entries(stored.state.reserved);
  const kept = all.filter(([id]) => {
    const at = Object.hasOwn(stored.reservedAt, id) ? stored.reservedAt[id] : undefined;
    return typeof at === "number" && now - at < STALE_AFTER_MS;
  });
  if (kept.length === all.length) return stored;
  return {
    state: { day: stored.state.day, committed: stored.state.committed, reserved: Object.fromEntries(kept) },
    reservedAt: Object.fromEntries(kept.map(([id]) => [id, stored.reservedAt[id]])),
  };
}

export class BudgetCounter extends DurableObject<Env> {
  private readonly budget: number;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.budget = parseBudget(env.GLOBAL_DAILY_NEURONS);
  }

  /**
   * Reserves `estimate` Neurons for the call `id` on `today`. Refuses, with the date the totals start again, when the
   * committed total plus the open reservations plus `estimate` would go over the budget. Also refuses when `id`
   * already holds a reservation today, which doesn't happen with random ids.
   *
   * Throws if `today` isn't a real "YYYY-MM-DD" date, `id` isn't 1 to 64 letters, digits or hyphens, or `estimate`
   * isn't a finite number of at least 0.
   */
  async reserve(
    id: string,
    estimate: number,
    today: IsoDate,
  ): Promise<{ ok: true } | { ok: false; resetsAt: IsoDate }> {
    checkToday(today);
    checkReservationId(id);
    const now = Date.now();
    const stored = this.load(today, now);
    const result = ledger.reserve(stored.state, today, id, estimate, this.budget);
    this.save(result.state, result.ok ? { ...stored.reservedAt, [id]: now } : stored.reservedAt);
    return result.ok ? { ok: true } : { ok: false, resetsAt: ledger.resetsAt(today) };
  }

  /**
   * Settles the call `id`: releases its reservation, if it still has one, and adds `actual` to the committed total for
   * `today`. Callers settle each id once.
   *
   * Throws if `today` isn't a real "YYYY-MM-DD" date, `id` isn't 1 to 64 letters, digits or hyphens, or `actual`
   * isn't a finite number of at least 0.
   */
  async settle(id: string, actual: number, today: IsoDate): Promise<void> {
    checkToday(today);
    checkReservationId(id);
    const stored = this.load(today, Date.now());
    this.save(ledger.settle(stored.state, today, id, actual), stored.reservedAt);
  }

  /** Today's totals and the budget. A stored ledger for another day counts as empty. Throws if `today` is invalid. */
  async usage(today: IsoDate): Promise<BudgetUsage> {
    checkToday(today);
    const stored = this.load(today, Date.now());
    const current = stored.state.day === today ? stored.state : ledger.emptyLedger(today);
    let reserved = 0;
    for (const amount of Object.values(current.reserved)) reserved += amount;
    return { day: today, committed: current.committed, reserved, budget: this.budget };
  }

  // The stored ledger with stale reservations released, and the release saved. Nothing stored yet means an empty
  // ledger for today.
  private load(today: IsoDate, now: number): StoredLedger {
    const stored = this.ctx.storage.kv.get<StoredLedger>(STATE_KEY);
    if (stored === undefined) return { state: ledger.emptyLedger(today), reservedAt: {} };
    const kept = releaseStale(stored, now);
    if (kept !== stored) this.ctx.storage.kv.put(STATE_KEY, kept);
    return kept;
  }

  // Keeps a time only for the ids still reserved, which drops the times of settled calls and of an earlier day.
  private save(state: LedgerState, reservedAt: Record<string, number>): void {
    const times = Object.entries(reservedAt).filter(([id]) => Object.hasOwn(state.reserved, id));
    this.ctx.storage.kv.put<StoredLedger>(STATE_KEY, { state, reservedAt: Object.fromEntries(times) });
  }
}
