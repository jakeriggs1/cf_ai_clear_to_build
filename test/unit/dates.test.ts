import { describe, expect, it } from "vitest";
import { addDays, daysBetween, isIsoDate, maxDate, minDate, toDay, toIso, weekday } from "../../src/engine/dates";

describe("toDay and toIso", () => {
  it("counts days from 1970-01-01", () => {
    expect(toDay("1970-01-01")).toBe(0);
    expect(toDay("1970-01-02")).toBe(1);
    expect(toDay("1969-12-31")).toBe(-1);
    expect(toDay("2000-03-01")).toBe(11_017);
    expect(toDay("2026-12-09")).toBe(20_796);
  });

  it("agrees with Date.UTC on a few known dates", () => {
    const msPerDay = 86_400_000;
    expect(toDay("2026-12-09")).toBe(Date.UTC(2026, 11, 9) / msPerDay);
    expect(toDay("2028-02-29")).toBe(Date.UTC(2028, 1, 29) / msPerDay);
    expect(toDay("2100-03-01")).toBe(Date.UTC(2100, 2, 1) / msPerDay);
  });

  it("turns day numbers back into dates", () => {
    expect(toIso(0)).toBe("1970-01-01");
    expect(toIso(-1)).toBe("1969-12-31");
    expect(toIso(20_796)).toBe("2026-12-09");
    expect(toIso(toDay("2028-02-29"))).toBe("2028-02-29");
    expect(toIso(toDay("2100-12-31"))).toBe("2100-12-31");
  });

  it("handles the ends of the supported range", () => {
    expect(toIso(toDay("0000-01-01"))).toBe("0000-01-01");
    expect(toIso(toDay("9999-12-31"))).toBe("9999-12-31");
    expect(() => toIso(toDay("0000-01-01") - 1)).toThrow(/outside the supported years/);
    expect(() => toIso(toDay("9999-12-31") + 1)).toThrow(/outside the supported years/);
  });

  it("rejects anything that isn't a real YYYY-MM-DD date", () => {
    const bad = [
      "2026-02-30",
      "2027-02-29",
      "2100-02-29",
      "2026-04-31",
      "2026-2-3",
      "2026-13-01",
      "2026-00-10",
      "2026-12-00",
      "2026-12-32",
      "26-12-09",
      "2026/12/09",
      "2026-12-09T00:00:00Z",
      " 2026-12-09",
      "",
      "abcd-ef-gh",
    ];
    for (const d of bad) {
      expect(() => toDay(d), d).toThrow(/Invalid date/);
    }
    expect(() => toDay(20261209 as unknown as string)).toThrow(/Invalid date/);
  });

  it("rejects day numbers that aren't integers", () => {
    for (const n of [1.5, -0.25, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => toIso(n), String(n)).toThrow(/expected an integer/);
    }
  });
});

describe("isIsoDate", () => {
  it("accepts real dates, including leap days", () => {
    for (const d of ["2026-12-09", "2026-12-31", "2028-02-29", "2000-02-29", "2100-02-28"]) {
      expect(isIsoDate(d), d).toBe(true);
    }
  });

  it("rejects impossible dates, loose formats and non-strings", () => {
    for (const d of ["2026-02-30", "2027-02-29", "2100-02-29", "2026-2-3", "2026-12-9", "2026-12-09 "]) {
      expect(isIsoDate(d), d).toBe(false);
    }
    for (const value of [null, undefined, 20261209, {}]) {
      expect(isIsoDate(value)).toBe(false);
    }
  });
});

describe("addDays", () => {
  it("crosses month ends", () => {
    expect(addDays("2026-01-31", 1)).toBe("2026-02-01");
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
    expect(addDays("2026-04-30", 1)).toBe("2026-05-01");
    expect(addDays("2026-12-09", 22)).toBe("2026-12-31");
  });

  it("follows leap years, where 2028 is one and 2100 is not", () => {
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2028-02-29", 1)).toBe("2028-03-01");
    expect(addDays("2100-02-28", 1)).toBe("2100-03-01");
    expect(addDays("2000-02-28", 1)).toBe("2000-02-29");
  });

  it("rolls over the year", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-12-09", 30)).toBe("2027-01-08");
    expect(addDays("2026-12-09", 365)).toBe("2027-12-09");
  });

  it("goes backward with negative numbers", () => {
    expect(addDays("2027-01-01", -1)).toBe("2026-12-31");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
    expect(addDays("2026-12-09", -7)).toBe("2026-12-02");
    expect(addDays("1970-01-01", -1)).toBe("1969-12-31");
  });

  it("returns the same date for zero", () => {
    expect(addDays("2026-12-09", 0)).toBe("2026-12-09");
  });

  it("throws for an invalid date or a fractional count", () => {
    expect(() => addDays("2026-02-30", 1)).toThrow(/Invalid date/);
    expect(() => addDays("2026-12-09", 0.5)).toThrow(/expected an integer/);
  });
});

describe("daysBetween", () => {
  it("is b minus a", () => {
    expect(daysBetween("2026-12-09", "2026-12-17")).toBe(8);
    expect(daysBetween("2026-12-17", "2026-12-09")).toBe(-8);
    expect(daysBetween("2026-12-09", "2026-12-09")).toBe(0);
  });

  it("counts 366 days in a leap year and 365 otherwise", () => {
    expect(daysBetween("2028-01-01", "2029-01-01")).toBe(366);
    expect(daysBetween("2027-01-01", "2028-01-01")).toBe(365);
    expect(daysBetween("2100-01-01", "2101-01-01")).toBe(365);
    expect(daysBetween("2000-01-01", "2001-01-01")).toBe(366);
  });

  it("throws for an invalid date", () => {
    expect(() => daysBetween("2026-12-09", "2026-12-32")).toThrow(/Invalid date/);
  });
});

describe("weekday", () => {
  it("names known weekdays, with 0 for Sunday", () => {
    expect(weekday("2026-12-09")).toBe(3); // Wednesday
    expect(weekday("2026-12-13")).toBe(0); // Sunday
    expect(weekday("2026-12-17")).toBe(4); // Thursday
    expect(weekday("2026-12-26")).toBe(6); // Saturday
    expect(weekday("2026-12-28")).toBe(1); // Monday
    expect(weekday("1970-01-01")).toBe(4); // Thursday
    expect(weekday("1969-12-31")).toBe(3); // Wednesday
    expect(weekday("2000-01-01")).toBe(6); // Saturday
    expect(weekday("2100-01-01")).toBe(5); // Friday
  });
});

describe("maxDate and minDate", () => {
  it("pick the latest and earliest dates", () => {
    expect(maxDate("2026-12-09", "2027-01-02", "2026-12-31")).toBe("2027-01-02");
    expect(minDate("2026-12-09", "2027-01-02", "2026-12-01")).toBe("2026-12-01");
    expect(maxDate("2026-12-09")).toBe("2026-12-09");
    expect(minDate("2026-12-09")).toBe("2026-12-09");
  });

  it("throw for an invalid date", () => {
    expect(() => maxDate("2026-12-09", "2026-02-30")).toThrow(/Invalid date/);
    expect(() => minDate("2026-13-01")).toThrow(/Invalid date/);
  });
});
