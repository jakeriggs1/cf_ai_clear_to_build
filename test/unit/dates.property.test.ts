// Feature: clear-to-build, Property 7: Date helpers round trip and agree on weekdays
//
// Validates: Requirements 3.14, 5.5
//
// The reference for every check is the built-in Date in UTC, which shares no code with src/engine/dates.ts or
// src/text/format.ts. The label check (a date shown with its weekday, Requirement 5.5) takes the weekday and month
// names from Intl.DateTimeFormat in UTC and the day of the month from getUTCDate, so the formatters' own name tables
// are checked against an independent source.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { addDays, daysBetween, isIsoDate, toDay, toIso, weekday } from "../../src/engine/dates";
import { formatDateLong, formatDateShort } from "../../src/text/format";

const MS_PER_DAY = 86_400_000;
const NUM_RUNS = 1000;

// 1900-01-01 to 2200-12-31, well inside the module's years 0000 to 9999.
const FIRST_DAY = Date.UTC(1900, 0, 1) / MS_PER_DAY;
const LAST_DAY = Date.UTC(2200, 11, 31) / MS_PER_DAY;

const dayNumber = fc.integer({ min: FIRST_DAY, max: LAST_DAY });
const dayOffset = fc.integer({ min: -1000, max: 1000 });

function referenceIso(n: number): string {
  return new Date(n * MS_PER_DAY).toISOString().slice(0, 10);
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

// The weekday and month names of a day number in English, in UTC, from Intl. formatToParts keeps the check
// independent of Intl's punctuation between the parts.
const LONG_NAMES = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long" });
const SHORT_NAMES = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short" });

function referenceNames(format: Intl.DateTimeFormat, n: number): { weekday: string; month: string } {
  const parts = format.formatToParts(new Date(n * MS_PER_DAY));
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
  return { weekday: part("weekday"), month: part("month") };
}

function referenceLong(n: number): string {
  const { weekday: w, month: m } = referenceNames(LONG_NAMES, n);
  return `${w}, ${m} ${new Date(n * MS_PER_DAY).getUTCDate()}`;
}

function referenceShort(n: number): string {
  const { weekday: w, month: m } = referenceNames(SHORT_NAMES, n);
  return `${w} ${m} ${new Date(n * MS_PER_DAY).getUTCDate()}`;
}

// A year, a month and a day from 29 to 31 that the month doesn't have, by Date.UTC: an impossible date rolls over
// into the next month.
const impossibleDate = fc
  .record({
    year: fc.integer({ min: 1900, max: 2200 }),
    month: fc.integer({ min: 1, max: 12 }),
    day: fc.integer({ min: 29, max: 31 }),
  })
  .filter(({ year, month, day }) => new Date(Date.UTC(year, month - 1, day)).getUTCMonth() !== month - 1);

describe("Property 7: Date helpers round trip and agree on weekdays", () => {
  it("toDay undoes toIso", () => {
    fc.assert(
      fc.property(dayNumber, (n) => {
        expect(toDay(toIso(n))).toBe(n);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("toIso writes a strict YYYY-MM-DD date that matches the Date.UTC reference", () => {
    fc.assert(
      fc.property(dayNumber, (n) => {
        const d = toIso(n);
        expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(isIsoDate(d)).toBe(true);
        expect(d).toBe(referenceIso(n));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("addDays moves by whole days on the day number", () => {
    fc.assert(
      fc.property(dayNumber, dayOffset, (n, k) => {
        expect(addDays(toIso(n), k)).toBe(toIso(n + k));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("daysBetween is the difference of the day numbers", () => {
    fc.assert(
      fc.property(dayNumber, dayNumber, (a, b) => {
        expect(daysBetween(toIso(a), toIso(b))).toBe(b - a);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("weekday matches getUTCDay", () => {
    fc.assert(
      fc.property(dayNumber, (n) => {
        expect(weekday(toIso(n))).toBe(new Date(n * MS_PER_DAY).getUTCDay());
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("formatDateShort and formatDateLong agree with the Date.UTC reference on weekday, month and day", () => {
    fc.assert(
      fc.property(dayNumber, (n) => {
        const d = toIso(n);
        expect(formatDateShort(d)).toBe(referenceShort(n));
        expect(formatDateLong(d)).toBe(referenceLong(n));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("isIsoDate rejects a day the month doesn't have", () => {
    fc.assert(
      fc.property(impossibleDate, ({ year, month, day }) => {
        const d = `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
        expect(isIsoDate(d)).toBe(false);
        expect(() => toDay(d)).toThrow(/Invalid date/);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
