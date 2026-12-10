// Plain-words date formatting, shared by the server and the Board_UI.
//
// Dates are UTC calendar dates in "YYYY-MM-DD" form. The weekday comes from the day number (see ../engine/dates), and
// the month and day of the month come straight from the string. There are no Date objects and no locale APIs, so the
// output is the same in every runtime and time zone.

import { weekday } from "../engine/dates";
import type { IsoDate } from "../engine/dates";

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
