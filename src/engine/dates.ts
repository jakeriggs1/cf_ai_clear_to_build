// UTC calendar dates for the Planning_Engine.
//
// Every date crosses the engine's boundary as an ISO string ("YYYY-MM-DD") with no time of day. Inside the engine a
// date is a day number: the count of days since 1970-01-01, which is day 0. The conversion is plain integer
// arithmetic on the proleptic Gregorian calendar (the days-from-civil method), so it never depends on a time zone,
// and this module never reads the clock.
//
// Supported years are 0000 to 9999, the years a four-digit ISO date can hold.

/** A UTC calendar date in "YYYY-MM-DD" form. */
export type IsoDate = string;

/** Day of the week, 0 = Sunday through 6 = Saturday. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

const ISO_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

// Days in one 400-year cycle of the Gregorian calendar.
const DAYS_PER_ERA = 146_097;
// Days from 0000-03-01, where the algorithm starts counting, to 1970-01-01.
const EPOCH_SHIFT = 719_468;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

// Splits a strict ISO date into its parts, or returns null if it isn't a real calendar date.
function parse(s: unknown): { year: number; month: number; day: number } | null {
  if (typeof s !== "string") return null;
  const match = ISO_PATTERN.exec(s);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

// A short, quoted copy of a bad value for error messages.
function show(value: unknown): string {
  const text = typeof value === "string" ? value : String(value);
  return JSON.stringify(text.length > 40 ? text.slice(0, 40) + "..." : text);
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

/**
 * True when `s` is a strict "YYYY-MM-DD" string naming a real calendar date. "2026-02-30", "2026-2-3" and
 * "2026-12-09T00:00:00Z" are all false.
 */
export function isIsoDate(s: unknown): s is IsoDate {
  return parse(s) !== null;
}

/** Days since 1970-01-01 for a UTC calendar date. Throws if `d` isn't a real "YYYY-MM-DD" date. */
export function toDay(d: IsoDate): number {
  const parts = parse(d);
  if (parts === null) {
    throw new Error(`Invalid date ${show(d)}: expected a real calendar date in YYYY-MM-DD form`);
  }
  const { month, day } = parts;
  // Count years from March, so the leap day falls at the end of the counted year.
  const year = month <= 2 ? parts.year - 1 : parts.year;
  const era = Math.floor(year / 400);
  const yearOfEra = year - era * 400; // 0 to 399
  const dayOfYear = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1; // 0 to 365
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear; // 0 to 146096
  return era * DAYS_PER_ERA + dayOfEra - EPOCH_SHIFT;
}

/** The "YYYY-MM-DD" date for a day number. Throws if `day` isn't an integer or falls outside years 0000 to 9999. */
export function toIso(day: number): IsoDate {
  if (!Number.isInteger(day)) {
    throw new Error(`Invalid day number ${show(day)}: expected an integer`);
  }
  const z = day + EPOCH_SHIFT;
  const era = Math.floor(z / DAYS_PER_ERA);
  const dayOfEra = z - era * DAYS_PER_ERA; // 0 to 146096
  const yearOfEra = Math.floor(
    (dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365,
  ); // 0 to 399
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100)); // 0 to 365
  const monthFromMarch = Math.floor((5 * dayOfYear + 2) / 153); // 0 = March to 11 = February
  const dayOfMonth = dayOfYear - Math.floor((153 * monthFromMarch + 2) / 5) + 1;
  const month = monthFromMarch < 10 ? monthFromMarch + 3 : monthFromMarch - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  if (year < 0 || year > 9999) {
    throw new Error(`Day number ${day} is outside the supported years 0000 to 9999`);
  }
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(dayOfMonth, 2)}`;
}

/** The date `n` days after `d` (before it when `n` is negative). Throws if `d` is invalid or `n` isn't an integer. */
export function addDays(d: IsoDate, n: number): IsoDate {
  if (!Number.isInteger(n)) {
    throw new Error(`Invalid day count ${show(n)}: expected an integer`);
  }
  return toIso(toDay(d) + n);
}

/** The number of days from `a` to `b`: positive when `b` is later, negative when it is earlier. */
export function daysBetween(a: IsoDate, b: IsoDate): number {
  return toDay(b) - toDay(a);
}

/** The day of the week of `d`, 0 = Sunday through 6 = Saturday. */
export function weekday(d: IsoDate): Weekday {
  // 1970-01-01, day 0, was a Thursday.
  return ((((toDay(d) + 4) % 7) + 7) % 7) as Weekday;
}

/** The latest of one or more dates. Throws if any of them is invalid. */
export function maxDate(first: IsoDate, ...rest: IsoDate[]): IsoDate {
  let best = first;
  let bestDay = toDay(first);
  for (const d of rest) {
    const day = toDay(d);
    if (day > bestDay) {
      best = d;
      bestDay = day;
    }
  }
  return best;
}

/** The earliest of one or more dates. Throws if any of them is invalid. */
export function minDate(first: IsoDate, ...rest: IsoDate[]): IsoDate {
  let best = first;
  let bestDay = toDay(first);
  for (const d of rest) {
    const day = toDay(d);
    if (day < bestDay) {
      best = d;
      bestDay = day;
    }
  }
  return best;
}
