// Plain-words formatting, shared by the server and the Board_UI: dates, quantities, days late and status labels.
//
// Dates are UTC calendar dates in "YYYY-MM-DD" form. The weekday comes from the day number (see ../engine/dates), and
// the month and day of the month come straight from the string. There are no Date objects and no locale APIs, so the
// output is the same in every runtime and time zone. Quantities are grouped with commas by plain string work, for
// the same reason.

import { weekday } from "../engine/dates";
import type { IsoDate } from "../engine/dates";
import type { Status } from "../engine/types";

// Indexed by weekday(), 0 = Sunday.
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

// Indexed by month - 1.
const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

// The names in a date. weekday() throws first if `d` isn't a real "YYYY-MM-DD" date, so the slices below are safe.
function dateNames(d: IsoDate): { weekdayName: string; monthName: string; dayOfMonth: number } {
  const weekdayName = WEEKDAY_NAMES[weekday(d)];
  const monthName = MONTH_NAMES[Number(d.slice(5, 7)) - 1];
  const dayOfMonth = Number(d.slice(8, 10));
  return { weekdayName, monthName, dayOfMonth };
}

/** A date in full words, for example "Tuesday, December 15". Throws if `d` isn't a real "YYYY-MM-DD" date. */
export function formatDateLong(d: IsoDate): string {
  const { weekdayName, monthName, dayOfMonth } = dateNames(d);
  return `${weekdayName}, ${monthName} ${dayOfMonth}`;
}

/** A short date, for example "Thu Dec 17". Throws if `d` isn't a real "YYYY-MM-DD" date. */
export function formatDateShort(d: IsoDate): string {
  const { weekdayName, monthName, dayOfMonth } = dateNames(d);
  return `${weekdayName.slice(0, 3)} ${monthName.slice(0, 3)} ${dayOfMonth}`;
}

/**
 * A quantity with its thousands grouped by commas: 56, 1,200, 1,000,000. A fraction keeps its digits ("1,200.5"), and
 * a negative number keeps its sign. Values that aren't finite, and values of 1e21 or more that JavaScript writes in
 * exponent form, are written as String(n).
 */
export function formatQty(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) >= 1e21) return String(n);
  const sign = n < 0 ? "-" : "";
  const [whole, fraction] = String(Math.abs(n)).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fraction === undefined ? sign + grouped : `${sign}${grouped}.${fraction}`;
}

/**
 * A count with its noun: "1 rack", "4 racks", "1,200 parts". The plural form is the singular plus "s" unless given.
 */
export function plural(n: number, singular: string, pluralForm: string = singular + "s"): string {
  return `${formatQty(n)} ${n === 1 ? singular : pluralForm}`;
}

/**
 * Days late in plain words: "on time" for 0, "1 day late", "9 days late", and "no supply" for null, which is what the
 * engine returns when a part never arrives. Days late are never negative; a negative value reads as "on time".
 */
export function formatDaysLate(n: number | null): string {
  if (n === null) return "no supply";
  if (n <= 0) return "on time";
  return `${plural(n, "day")} late`;
}

const STATUS_LABELS: Record<Status, string> = { Clear: "Clear", AtRisk: "At risk", Short: "Short" };

/** The label shown for a status: "Clear", "At risk" or "Short". */
export function statusLabel(s: Status): string {
  return STATUS_LABELS[s];
}

/** A list in plain words: "A", "A and B", "A, B and C". An empty list gives "". */
export function listText(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
