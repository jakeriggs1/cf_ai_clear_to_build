import { describe, expect, it } from "vitest";
import {
  formatDateLong,
  formatDateShort,
  formatDaysLate,
  formatQty,
  listText,
  plural,
  statusLabel,
} from "../../src/text/format";

// The plain-words formatters shared by the server and the Board_UI. Property 7 in dates.property.test.ts checks the
// date formatters against a Date.UTC reference on many dates; these are the examples.

describe("formatDateShort and formatDateLong", () => {
  it("write the weekday, the month and the day of the month", () => {
    expect(formatDateShort("2026-12-17")).toBe("Thu Dec 17");
    expect(formatDateLong("2026-12-15")).toBe("Tuesday, December 15");
  });

  it("write the day of the month without a leading zero, across a year end and a leap day", () => {
    expect(formatDateShort("2027-01-08")).toBe("Fri Jan 8");
    expect(formatDateShort("2028-02-29")).toBe("Tue Feb 29");
    expect(formatDateLong("2027-03-01")).toBe("Monday, March 1");
  });

  it("throw on a date that isn't real", () => {
    expect(() => formatDateShort("2026-02-30")).toThrow(/Invalid date/);
    expect(() => formatDateLong("Dec 17")).toThrow(/Invalid date/);
  });
});

describe("formatQty", () => {
  it("groups thousands with commas", () => {
    expect(formatQty(0)).toBe("0");
    expect(formatQty(56)).toBe("56");
    expect(formatQty(999)).toBe("999");
    expect(formatQty(1200)).toBe("1,200");
    expect(formatQty(12_345)).toBe("12,345");
    expect(formatQty(1_000_000)).toBe("1,000,000");
  });

  it("keeps a sign and a fraction, and leaves values it can't group as they are", () => {
    expect(formatQty(-1200)).toBe("-1,200");
    expect(formatQty(-0)).toBe("0");
    expect(formatQty(1234.5)).toBe("1,234.5");
    expect(formatQty(Number.NaN)).toBe("NaN");
    expect(formatQty(1e21)).toBe("1e+21");
  });
});

describe("plural", () => {
  it("uses the singular only for exactly one", () => {
    expect(plural(1, "rack")).toBe("1 rack");
    expect(plural(0, "rack")).toBe("0 racks");
    expect(plural(4, "rack")).toBe("4 racks");
    expect(plural(1200, "part")).toBe("1,200 parts");
    expect(plural(2, "delivery", "deliveries")).toBe("2 deliveries");
  });
});

describe("formatDaysLate", () => {
  it("says on time, 1 day late, n days late, or no supply", () => {
    expect(formatDaysLate(0)).toBe("on time");
    expect(formatDaysLate(1)).toBe("1 day late");
    expect(formatDaysLate(9)).toBe("9 days late");
    expect(formatDaysLate(1000)).toBe("1,000 days late");
    expect(formatDaysLate(null)).toBe("no supply");
  });

  it("reads a negative value as on time", () => {
    expect(formatDaysLate(-3)).toBe("on time");
  });
});

describe("statusLabel", () => {
  it("labels each status", () => {
    expect(statusLabel("Clear")).toBe("Clear");
    expect(statusLabel("AtRisk")).toBe("At risk");
    expect(statusLabel("Short")).toBe("Short");
  });
});

describe("listText", () => {
  it("joins with commas and a final and", () => {
    expect(listText([])).toBe("");
    expect(listText(["A"])).toBe("A");
    expect(listText(["A", "B"])).toBe("A and B");
    expect(listText(["A", "B", "C"])).toBe("A, B and C");
  });
});
