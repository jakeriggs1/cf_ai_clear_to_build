// The Fact_Checker (Requirement 10.2): every quantity, day count and date in model-written text must be a value in
// the facts object the code built for that model call (see ./facts).
//
// How a text is read, in this order:
//
// 1. A few always-allowed pieces are set aside. This list is kept very small on purpose:
//    - the numbers 0 and 1 (ALWAYS_ALLOWED_NUMBERS), which ordinary wording uses ("1 day late", "0 days");
//    - a list marker of one or two digits at the start of a line, such as "1." or "2)", which numbers the options;
//    - the time "00:00", as in "resets at 00:00 UTC".
// 2. Known ids are set aside, ignoring case: builds, sites, parts, POs and lot ids, rack types, and partner and
//    supplier ids, names and cities (see knownIds). So is every token in which a digit touches a letter, such as
//    "400G", "48U", "OPT-SR8", "1U" or "3m". A token is a run of letters and digits, joined by single hyphens.
//    Ordinals such as "17th" are kept, because they are day numbers.
// 3. Dates are found in these forms: "Dec 17", "December 17", "17 Dec", "Thu Dec 17", "Thursday, December 17",
//    "2026-12-17" and "12/17" (month first). Ordinals ("Dec 17th") and a trailing year ("December 17, 2026") are
//    read too. Without a year, the year is the one that puts the date nearest the as-of date, so with an as-of date
//    of Dec 30, "Jan 2" is in the next year. A date written with a weekday must fall on that weekday. Each date found
//    must be in the facts.
// 4. The remaining numbers ("56", "1,200", "2.5") must be in the facts. Commas group thousands.
//
// Numbers written as words ("nine days") are not read. The model is asked to write digits, and the check is about
// the digits it writes.
//
// factsFrom reads a facts object the same way: it keeps every finite number in it, and every date and number found
// in its strings after the ids are set aside. So a template written only from the facts always passes.
//
// Everything here is a pure function of its inputs. Nothing reads a clock.

import { isIsoDate, toDay, weekday } from "../engine/dates";
import type { IsoDate } from "../engine/dates";
import type { Plan } from "../engine/types";

/** What a piece of model-written text may contain. */
export interface Facts {
  /** Every number the text may use. */
  numbers: Set<number>;
  /** Every date the text may use, as "YYYY-MM-DD". */
  dates: Set<IsoDate>;
  /** Ids whose digits are not numbers: build, part, PO and site ids, and partner and supplier names. */
  ids: string[];
  /** The as-of date. It sets the year of a date written without one, and it is always one of the dates. */
  asOf: IsoDate;
}

/** The result of checkText. `unmatched` lists each value that is not in the facts, as written in the text, once
 * each, in the order they appear. */
export type CheckResult = { ok: true } | { ok: false; unmatched: string[] };

/** Numbers any text may use without a fact: 0 and 1. List markers at the start of a line and "00:00" are allowed
 * as well (see the top of this file). */
export const ALWAYS_ALLOWED_NUMBERS: ReadonlySet<number> = new Set([0, 1]);

/**
 * The ids in a plan whose digits the Fact_Checker ignores: build ids and their sites, partner ids, names and cities,
 * supplier ids and names, part ids, rack type ids, lot ids and POs, and the lot references in the supplier records.
 * Only ids with at least one letter are kept, so an id can never hide a plain number. Sorted, without repeats.
 */
export function knownIds(plan: Plan): string[] {
  const out = new Set<string>();
  const add = (value: string): void => {
    const id = value.trim();
    if (/[A-Za-z]/.test(id)) out.add(id);
  };
  for (const b of plan.builds) {
    add(b.id);
    add(b.destSite);
    add(b.partnerId);
    add(b.rackTypeId);
  }
  for (const p of plan.partners) {
    add(p.id);
    add(p.name);
    add(p.city);
  }
  for (const s of plan.suppliers) {
    add(s.id);
    add(s.name);
  }
  for (const p of plan.parts) add(p.id);
  for (const r of plan.rackTypes) add(r.id);
  for (const l of plan.lots) {
    add(l.id);
    add(l.po);
    add(l.partId);
  }
  for (const r of plan.receipts) add(r.lotRef);
  return [...out].sort(compareText);
}

/**
 * The facts in `obj`: every finite number in it, and every date and number found in its strings, read the way
 * checkText reads text (with `ids` set aside first). The as-of date is always one of the dates. Arrays and objects
 * are walked to any depth; keys are not read. Throws if `asOf` isn't a real "YYYY-MM-DD" date.
 */
export function factsFrom(obj: unknown, ids: readonly string[], asOf: IsoDate): Facts {
  const read = makeReader(ids, asOf);
  const numbers = new Set<number>();
  const dates = new Set<IsoDate>([asOf]);
  const seen = new Set<object>();

  const walk = (value: unknown): void => {
    if (typeof value === "number") {
      if (Number.isFinite(value)) numbers.add(value === 0 ? 0 : value);
      return;
    }
    if (typeof value === "string") {
      if (isIsoDate(value)) {
        dates.add(value);
        return;
      }
      const reading = read(value);
      for (const d of reading.dates) if (d.iso !== null) dates.add(d.iso);
      for (const n of reading.numbers) numbers.add(n.value);
      return;
    }
    if (value === null || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    for (const item of Array.isArray(value) ? value : Object.values(value)) walk(item);
  };

  walk(obj);
  return { numbers, dates, ids: [...ids], asOf };
}

/**
 * Checks model-written text against its facts (Requirement 10.2). The text passes when every date and number in it,
 * after the always-allowed pieces and the ids are set aside, is in the facts. Otherwise the result lists what didn't
 * match, as written ("60", "Fri Dec 18"), once each and in text order. Throws if `facts.asOf` isn't a real date.
 */
export function checkText(text: string, facts: Facts): CheckResult {
  const reading = makeReader(facts.ids, facts.asOf)(text);
  const misses: Hit[] = [];
  for (const d of reading.dates) {
    if (d.iso === null || !d.weekdayOk || !facts.dates.has(d.iso)) misses.push(d);
  }
  for (const n of reading.numbers) {
    if (!ALWAYS_ALLOWED_NUMBERS.has(n.value) && !facts.numbers.has(n.value)) misses.push(n);
  }
  if (misses.length === 0) return { ok: true };
  misses.sort((a, b) => a.index - b.index);
  return { ok: false, unmatched: [...new Set(misses.map((m) => m.written))] };
}

// ---------------------------------------------------------------------------------------------------------------
// Reading a text
// ---------------------------------------------------------------------------------------------------------------

// A value found in a text: where it starts and how it is written there.
interface Hit {
  index: number;
  written: string;
}

interface DateHit extends Hit {
  /** The date, or null when the written date isn't a real date ("Feb 30", "13/45"). */
  iso: IsoDate | null;
  /** False when a weekday was written and the date doesn't fall on it. */
  weekdayOk: boolean;
}

interface NumberHit extends Hit {
  value: number;
}

interface Reading {
  dates: DateHit[];
  numbers: NumberHit[];
}

// The patterns. Each is used only through String.prototype.matchAll, which works on a copy, so the shared `g` flag
// state is never changed.

// Step 1: the always-allowed pieces.
const LIST_MARKER = /^[ \t]*\d{1,2}[.)](?=[ \t])/gm;
const MIDNIGHT = /(?<!\d)00:00(?!\d)/g;

// Step 2: tokens, and the test for a digit touching a letter.
const TOKEN = /[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g;
const DIGIT_TOUCHES_LETTER = /[0-9][A-Za-z]|[A-Za-z][0-9]/;
const ORDINAL_TOKEN = /^\d+(?:st|nd|rd|th)$/i;

// Step 3: dates. The longer names come first in each list, so "December" is read whole.
const WEEKDAY =
  "(sunday|sun|monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat)";
const MONTH =
  "(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|" +
  "november|nov|december|dec)";
const ORDINAL = "(?:st|nd|rd|th)?";
const YEAR = "(?:,?\\s+((?:19|20)\\d{2})(?!\\d))?";
const WEEKDAY_PREFIX = `(?:${WEEKDAY}\\.?,?\\s+)?`;

const ISO_DATE = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g;
// "Dec 17", "December 17", "Thu Dec 17", "Thursday, December 17", "Dec 17th", "December 17, 2026".
const MONTH_DAY = new RegExp(`\\b${WEEKDAY_PREFIX}${MONTH}\\.?\\s+(\\d{1,2})${ORDINAL}(?!\\d)${YEAR}`, "gi");
// "17 Dec", "17th December", "Thu 17 Dec", "17 Dec 2026".
const DAY_MONTH = new RegExp(
  `(?<![\\d.,])\\b${WEEKDAY_PREFIX}(\\d{1,2})${ORDINAL}\\s+(?:of\\s+)?${MONTH}\\b\\.?${YEAR}`,
  "gi",
);
// "12/17" and "12/17/2026", month first.
const SLASH_DATE = /(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/((?:19|20)\d{2}))?(?![\d/])/g;

// Step 4: numbers, with commas grouping thousands ("1,200") and an optional fraction ("2.5").
const NUMBER = /\d{1,3}(?:,\d{3})+(?:\.\d+)?(?!\d)|\d+(?:\.\d+)?/g;

const MONTH_KEYS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

// A reader for one set of ids and one as-of date. Throws if `asOf` isn't a real date.
function makeReader(ids: readonly string[], asOf: IsoDate): (text: string) => Reading {
  toDay(asOf);
  const idPattern = idRegex(ids);

  return (text: string): Reading => {
    const dates: DateHit[] = [];
    const numbers: NumberHit[] = [];
    const hit = (m: RegExpMatchArray): Hit => {
      const index = m.index ?? 0;
      return { index, written: text.slice(index, index + m[0].length) };
    };
    const addDate = (m: RegExpMatchArray, iso: IsoDate | null, weekdayWord: string | undefined): boolean => {
      const weekdayOk = iso === null || weekdayWord === undefined || weekday(iso) === weekdayIndex(weekdayWord);
      dates.push({ ...hit(m), iso, weekdayOk });
      return true;
    };

    // Each step blanks out what it reads with spaces of the same length, so positions still match the text.
    let work = text;
    work = blank(work, LIST_MARKER, () => true);
    work = blank(work, MIDNIGHT, () => true);
    if (idPattern !== null) work = blank(work, idPattern, () => true);
    work = blank(work, TOKEN, (m) => DIGIT_TOUCHES_LETTER.test(m[0]) && !ORDINAL_TOKEN.test(m[0]));

    work = blank(work, ISO_DATE, (m) => addDate(m, isIsoDate(m[0]) ? m[0] : null, undefined));
    work = blank(work, MONTH_DAY, (m) => {
      const [, weekdayWord, monthWord, day, year] = m;
      if (monthWord === "may") return false; // "may" in lower case is the verb, not the month.
      return addDate(m, resolveDate(asOf, monthNumber(monthWord), Number(day), year), weekdayWord);
    });
    work = blank(work, DAY_MONTH, (m) => {
      const [, weekdayWord, day, monthWord, year] = m;
      if (monthWord === "may") return false;
      return addDate(m, resolveDate(asOf, monthNumber(monthWord), Number(day), year), weekdayWord);
    });
    work = blank(work, SLASH_DATE, (m) => {
      const [, month, day, year] = m;
      return addDate(m, resolveDate(asOf, Number(month), Number(day), year), undefined);
    });

    for (const m of work.matchAll(NUMBER)) {
      numbers.push({ ...hit(m), value: Number(m[0].replace(/,/g, "")) });
    }
    return { dates, numbers };
  };
}

// Replaces each match that `take` accepts with spaces of the same length.
function blank(work: string, pattern: RegExp, take: (m: RegExpMatchArray) => boolean): string {
  let out = "";
  let last = 0;
  for (const m of work.matchAll(pattern)) {
    if (!take(m)) continue;
    const start = m.index ?? 0;
    out += work.slice(last, start) + " ".repeat(m[0].length);
    last = start + m[0].length;
  }
  return out + work.slice(last);
}

// One pattern for every id, longest first so "PO-4471.1" is read before "PO-4471", matched without regard to case
// and only as a whole token. Null when there are no ids with a letter.
function idRegex(ids: readonly string[]): RegExp | null {
  const list = [...new Set(ids.map((id) => id.trim()).filter((id) => /[A-Za-z]/.test(id)))].sort(
    (a, b) => b.length - a.length || compareText(a, b),
  );
  if (list.length === 0) return null;
  return new RegExp(`(?<![A-Za-z0-9])(?:${list.map(escapeRegex).join("|")})(?![A-Za-z0-9])`, "gi");
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The date for a month and day, in the given year or else the year that puts it nearest the as-of date (the earlier
// year on a tie). Null when no such date exists.
function resolveDate(asOf: IsoDate, month: number, day: number, year: string | undefined): IsoDate | null {
  if (year !== undefined) {
    const iso = isoFrom(Number(year), month, day);
    return isIsoDate(iso) ? iso : null;
  }
  const base = Number(asOf.slice(0, 4));
  const asOfDay = toDay(asOf);
  let best: IsoDate | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const y of [base - 1, base, base + 1]) {
    const iso = isoFrom(y, month, day);
    if (!isIsoDate(iso)) continue;
    const distance = Math.abs(toDay(iso) - asOfDay);
    if (distance < bestDistance) {
      best = iso;
      bestDistance = distance;
    }
  }
  return best;
}

function isoFrom(year: number, month: number, day: number): string {
  const pad = (n: number, width: number): string => String(n).padStart(width, "0");
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

// 1 to 12 from a month name or abbreviation.
function monthNumber(word: string): number {
  return MONTH_KEYS.indexOf(word.slice(0, 3).toLowerCase()) + 1;
}

// 0 (Sunday) to 6 from a weekday name or abbreviation.
function weekdayIndex(word: string): number {
  return WEEKDAY_KEYS.indexOf(word.slice(0, 3).toLowerCase());
}

// Plain text order by UTF-16 code units, the same on every machine and in every locale.
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
