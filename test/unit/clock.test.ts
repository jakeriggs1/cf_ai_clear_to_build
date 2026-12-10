import { describe, expect, it } from "vitest";

import { startOfDayMs, todayUtc } from "../../src/shared/clock";
import { hashIp, IP_HASH_CHARS } from "../../src/shared/ip-hash";

describe("todayUtc and startOfDayMs", () => {
  it("gives the UTC calendar date of a time, at both ends of the day", () => {
    expect(todayUtc(Date.UTC(2026, 11, 9, 0, 0, 0))).toBe("2026-12-09");
    expect(todayUtc(Date.UTC(2026, 11, 9, 23, 59, 59, 999))).toBe("2026-12-09");
    expect(todayUtc(Date.UTC(2028, 1, 29, 12))).toBe("2028-02-29");
  });

  it("round trips a date through 00:00 UTC", () => {
    expect(startOfDayMs("2026-12-09")).toBe(Date.UTC(2026, 11, 9));
    expect(todayUtc(startOfDayMs("2027-02-27"))).toBe("2027-02-27");
  });

  it("refuses dates that aren't real", () => {
    expect(() => startOfDayMs("2026-02-30")).toThrow(/Invalid date/);
    expect(() => startOfDayMs("2026-12-09T10:00:00Z")).toThrow(/Invalid date/);
    expect(() => todayUtc(Number.NaN)).toThrow(/Invalid time/);
  });
});

describe("hashIp", () => {
  it("keeps 16 hex characters that are stable per IP", async () => {
    const a = await hashIp("203.0.113.7");
    expect(a).toMatch(new RegExp(`^[0-9a-f]{${IP_HASH_CHARS}}$`));
    expect(await hashIp("203.0.113.7")).toBe(a);
    expect(await hashIp("203.0.113.8")).not.toBe(a);
  });

  it("is not a plain SHA-256 of the address", async () => {
    const plain = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("203.0.113.7")));
    const plainHex = [...plain].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(await hashIp("203.0.113.7")).not.toBe(plainHex.slice(0, IP_HASH_CHARS));
  });
});
