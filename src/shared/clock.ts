// The App's only reading of the clock, turned into UTC calendar dates.
//
// The Planning_Engine never reads the clock: the Plan_Agent passes it today's UTC date (the as-of date) from here.
// Timestamps stored with records are epoch milliseconds, as Date.now() returns them.

import type { EpochMs, IsoDate } from "./protocol";

/** The UTC calendar date ("YYYY-MM-DD") of `nowMs`, which defaults to now. */
export function todayUtc(nowMs: EpochMs = Date.now()): IsoDate {
  if (!Number.isFinite(nowMs)) throw new Error(`Invalid time ${String(nowMs)}: expected epoch milliseconds`);
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** 00:00 UTC on `day`, in epoch milliseconds. Throws if `day` isn't a real "YYYY-MM-DD" date. */
export function startOfDayMs(day: IsoDate): EpochMs {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(ms) || todayUtc(ms) !== day) {
    throw new Error(`Invalid date ${JSON.stringify(day)}: expected a real calendar date in YYYY-MM-DD form`);
  }
  return ms;
}
