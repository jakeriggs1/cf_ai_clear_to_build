import { describe, expect, it } from "vitest";
import {
  available,
  emptyLedger,
  estimateInputTokens,
  NEURONS_PER_M_INPUT,
  NEURONS_PER_M_OUTPUT,
  neuronsFor,
  reserve,
  resetsAt,
  settle,
} from "../../src/budget/ledger";
import type { LedgerState } from "../../src/budget/ledger";

const DAY = "2026-12-09";
const NEXT_DAY = "2026-12-10";
const BUDGET = 100;

// A frozen copy, so any attempt to change the input throws.
function frozen(s: LedgerState): LedgerState {
  return Object.freeze({ ...s, reserved: Object.freeze({ ...s.reserved }) });
}

describe("emptyLedger", () => {
  it("starts with nothing committed or reserved", () => {
    expect(emptyLedger(DAY)).toEqual({ day: DAY, committed: 0, reserved: {} });
  });

  it("rejects a day that isn't a real date", () => {
    expect(() => emptyLedger("2026-02-30")).toThrow(/Invalid day/);
  });
});

describe("reserve", () => {
  it("records a reservation within the budget", () => {
    const start = frozen(emptyLedger(DAY));
    const result = reserve(start, DAY, "a", 40, BUDGET);
    expect(result.ok).toBe(true);
    expect(result.state).toEqual({ day: DAY, committed: 0, reserved: { a: 40 } });
    expect(start).toEqual(emptyLedger(DAY));
  });

  it("allows reaching the budget exactly and refuses one Neuron more", () => {
    let s = settle(emptyLedger(DAY), DAY, "done", 60);
    s = reserve(s, DAY, "a", 30, BUDGET).state;

    const atEdge = reserve(frozen(s), DAY, "b", 10, BUDGET);
    expect(atEdge.ok).toBe(true);
    expect(atEdge.state.reserved).toEqual({ a: 30, b: 10 });

    const over = reserve(frozen(s), DAY, "b", 11, BUDGET);
    expect(over.ok).toBe(false);
    expect(over.state).toEqual(s);

    expect(reserve(emptyLedger(DAY), DAY, "a", BUDGET, BUDGET).ok).toBe(true);
    expect(reserve(emptyLedger(DAY), DAY, "a", BUDGET + 1, BUDGET).ok).toBe(false);
  });

  it("refuses a second reservation for an id that is still reserved and keeps the first", () => {
    const s = reserve(emptyLedger(DAY), DAY, "a", 20, BUDGET).state;
    const again = reserve(frozen(s), DAY, "a", 5, BUDGET);
    expect(again.ok).toBe(false);
    expect(again.state.reserved).toEqual({ a: 20 });
  });

  it("stores an id such as __proto__ as an ordinary key", () => {
    const result = reserve(emptyLedger(DAY), DAY, "__proto__", 7, BUDGET);
    expect(result.ok).toBe(true);
    expect(Object.hasOwn(result.state.reserved, "__proto__")).toBe(true);
    expect(available(result.state, DAY, BUDGET)).toBe(93);
  });

  it("throws for an invalid estimate, budget, id or date", () => {
    const s = emptyLedger(DAY);
    expect(() => reserve(s, DAY, "a", -1, BUDGET)).toThrow(/Invalid estimate/);
    expect(() => reserve(s, DAY, "a", Number.NaN, BUDGET)).toThrow(/Invalid estimate/);
    expect(() => reserve(s, DAY, "a", Number.POSITIVE_INFINITY, BUDGET)).toThrow(/Invalid estimate/);
    expect(() => reserve(s, DAY, "a", 1, Number.NaN)).toThrow(/Invalid budget/);
    expect(() => reserve(s, DAY, "", 1, BUDGET)).toThrow(/Invalid call id/);
    expect(() => reserve(s, "2026-12-09T00:00:00Z", "a", 1, BUDGET)).toThrow(/Invalid today/);
  });
});

describe("settle", () => {
  it("releases the reservation and adds the actual cost to committed", () => {
    const s = reserve(emptyLedger(DAY), DAY, "a", 50, BUDGET).state;
    const settled = settle(frozen(s), DAY, "a", 32);
    expect(settled).toEqual({ day: DAY, committed: 32, reserved: {} });
    expect(available(settled, DAY, BUDGET)).toBe(68);
  });

  it("leaves other reservations alone", () => {
    let s = reserve(emptyLedger(DAY), DAY, "a", 20, BUDGET).state;
    s = reserve(s, DAY, "b", 30, BUDGET).state;
    expect(settle(s, DAY, "a", 15)).toEqual({ day: DAY, committed: 15, reserved: { b: 30 } });
  });

  it("adds the actual cost for an id that was never reserved", () => {
    expect(settle(frozen(emptyLedger(DAY)), DAY, "unknown", 12)).toEqual({ day: DAY, committed: 12, reserved: {} });
  });

  it("adds the actual cost again when the same id is settled twice", () => {
    const s = reserve(emptyLedger(DAY), DAY, "a", 50, BUDGET).state;
    const once = settle(s, DAY, "a", 30);
    const twice = settle(once, DAY, "a", 30);
    expect(twice).toEqual({ day: DAY, committed: 60, reserved: {} });
  });

  it("throws for an invalid actual cost", () => {
    const s = emptyLedger(DAY);
    expect(() => settle(s, DAY, "a", -0.5)).toThrow(/Invalid actual/);
    expect(() => settle(s, DAY, "a", Number.NaN)).toThrow(/Invalid actual/);
  });
});

describe("the day roll", () => {
  // Yesterday ended with 90 committed and 10 still reserved.
  const yesterday = frozen({ day: DAY, committed: 90, reserved: { late: 10 } });

  it("starts a fresh ledger before reserving", () => {
    expect(reserve(yesterday, DAY, "a", 1, BUDGET).ok).toBe(false);
    const result = reserve(yesterday, NEXT_DAY, "a", BUDGET, BUDGET);
    expect(result.ok).toBe(true);
    expect(result.state).toEqual({ day: NEXT_DAY, committed: 0, reserved: { a: BUDGET } });
  });

  it("returns the fresh ledger when a reserve is refused after the roll", () => {
    const result = reserve(yesterday, NEXT_DAY, "a", BUDGET + 1, BUDGET);
    expect(result.ok).toBe(false);
    expect(result.state).toEqual(emptyLedger(NEXT_DAY));
  });

  it("adds a settle after the roll to the new day", () => {
    expect(settle(yesterday, NEXT_DAY, "late", 8)).toEqual({ day: NEXT_DAY, committed: 8, reserved: {} });
  });

  it("makes the whole budget available again", () => {
    expect(available(yesterday, DAY, BUDGET)).toBe(0);
    expect(available(yesterday, NEXT_DAY, BUDGET)).toBe(BUDGET);
  });
});

describe("available", () => {
  it("subtracts committed and reserved and never goes below 0", () => {
    let s = settle(emptyLedger(DAY), DAY, "a", 30);
    s = reserve(s, DAY, "b", 25, BUDGET).state;
    expect(available(s, DAY, BUDGET)).toBe(45);
    expect(available(settle(s, DAY, "b", 200), DAY, BUDGET)).toBe(0);
  });
});

describe("resetsAt", () => {
  it("names the next UTC day", () => {
    expect(resetsAt(DAY)).toBe(NEXT_DAY);
    expect(resetsAt("2026-12-31")).toBe("2027-01-01");
    expect(resetsAt("2028-02-28")).toBe("2028-02-29");
  });

  it("rejects a date that isn't real", () => {
    expect(() => resetsAt("2026-13-01")).toThrow(/Invalid today/);
  });
});

describe("neuronsFor and estimateInputTokens", () => {
  it("prices Llama 3.3 70B fp8-fast tokens", () => {
    expect(NEURONS_PER_M_INPUT).toBe(26_668);
    expect(NEURONS_PER_M_OUTPUT).toBe(204_805);
  });

  it("matches the design's estimate for the route call", () => {
    expect(neuronsFor(1500, 180)).toBe(Math.ceil((1500 * 26668) / 1e6 + (180 * 204805) / 1e6));
    expect(neuronsFor(1500, 180)).toBe(77);
  });

  it("rounds up to a whole Neuron", () => {
    expect(neuronsFor(0, 0)).toBe(0);
    expect(neuronsFor(1, 0)).toBe(1);
    expect(neuronsFor(0, 1)).toBe(1);
  });

  it("estimates one input token per 3.5 characters, rounded up", () => {
    expect(estimateInputTokens(0)).toBe(0);
    expect(estimateInputTokens(1)).toBe(1);
    expect(estimateInputTokens(3500)).toBe(1000);
    expect(estimateInputTokens(4000)).toBe(1143);
  });

  it("throws for counts that aren't finite and at least 0", () => {
    expect(() => neuronsFor(-1, 0)).toThrow(/Invalid input token count/);
    expect(() => neuronsFor(0, Number.NaN)).toThrow(/Invalid output token count/);
    expect(() => estimateInputTokens(Number.POSITIVE_INFINITY)).toThrow(/Invalid character count/);
  });
});
