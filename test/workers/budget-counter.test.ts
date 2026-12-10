import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { parseBudget, STALE_AFTER_MS, STATE_KEY } from "../../src/budget/budget-counter";
import type { StoredLedger } from "../../src/budget/budget-counter";

const DAY = "2026-12-09";
const NEXT_DAY = "2026-12-10";

// Each test uses its own object, so no test sees another's totals. The App itself uses the one named "global".
function newCounter() {
  return env.BUDGET.getByName(`budget-test-${crypto.randomUUID()}`);
}

describe("BudgetCounter", () => {
  it("reports an empty day and the budget from GLOBAL_DAILY_NEURONS", async () => {
    const counter = newCounter();
    expect(await counter.usage(DAY)).toEqual({ day: DAY, committed: 0, reserved: 0, budget: 8000 });
  });

  it("reserves within the budget, up to the budget exactly", async () => {
    const counter = newCounter();
    expect(await counter.reserve("a", 5000, DAY)).toEqual({ ok: true });
    expect(await counter.reserve("b", 3000, DAY)).toEqual({ ok: true });
    expect(await counter.usage(DAY)).toEqual({ day: DAY, committed: 0, reserved: 8000, budget: 8000 });
  });

  it("refuses a reservation that would go over the budget, with the next day as the reset date", async () => {
    const counter = newCounter();
    expect(await counter.reserve("a", 7000, DAY)).toEqual({ ok: true });
    expect(await counter.reserve("b", 1001, DAY)).toEqual({ ok: false, resetsAt: NEXT_DAY });
    expect(await counter.reserve("c", 1000, DAY)).toEqual({ ok: true });
    expect(await counter.usage(DAY)).toMatchObject({ committed: 0, reserved: 8000 });
  });

  it("settles by releasing the reservation and committing the actual cost", async () => {
    const counter = newCounter();
    await counter.reserve("a", 6000, DAY);
    await counter.settle("a", 1200, DAY);
    expect(await counter.usage(DAY)).toMatchObject({ committed: 1200, reserved: 0 });
    expect(await counter.reserve("b", 6800, DAY)).toEqual({ ok: true });
    expect(await counter.reserve("c", 1, DAY)).toEqual({ ok: false, resetsAt: NEXT_DAY });
  });

  it("starts new totals when the UTC day changes", async () => {
    const counter = newCounter();
    await counter.reserve("a", 8000, DAY);
    await counter.settle("a", 8000, DAY);
    expect(await counter.reserve("b", 1, DAY)).toEqual({ ok: false, resetsAt: NEXT_DAY });
    expect(await counter.usage(NEXT_DAY)).toEqual({ day: NEXT_DAY, committed: 0, reserved: 0, budget: 8000 });
    expect(await counter.reserve("c", 8000, NEXT_DAY)).toEqual({ ok: true });
    expect(await counter.usage(NEXT_DAY)).toMatchObject({ committed: 0, reserved: 8000 });
  });

  it("throws on an invalid today or reservation id, and stores nothing", async () => {
    const counter = newCounter();
    // Each call is wrapped in a function. A stub call returns a callable RPC promise, and `expect(...).rejects` calls
    // a function it is given, so passing the RPC promise itself would start a second call and leave the first
    // rejection unhandled.
    for (const today of ["2026-02-30", "2026-12-9", "2026-12-09T00:00:00Z", ""]) {
      await expect(() => counter.reserve("a", 10, today)).rejects.toThrow(/Invalid today/);
      await expect(() => counter.settle("a", 10, today)).rejects.toThrow(/Invalid today/);
      await expect(() => counter.usage(today)).rejects.toThrow(/Invalid today/);
    }
    for (const id of ["", "has space", "__proto__", "x".repeat(65)]) {
      await expect(() => counter.reserve(id, 10, DAY)).rejects.toThrow(/Invalid reservation id/);
    }
    await expect(() => counter.reserve("a", -1, DAY)).rejects.toThrow(/Invalid estimate/);
    const stored = await runInDurableObject(counter, (_instance, state) => state.storage.kv.get(STATE_KEY));
    expect(stored).toBeUndefined();
  });

  it("keeps its totals across stubs and after the object is evicted", async () => {
    const name = `budget-test-${crypto.randomUUID()}`;
    const first = env.BUDGET.getByName(name);
    await first.reserve("a", 3000, DAY);
    await first.settle("a", 2500, DAY);
    await first.reserve("b", 400, DAY);

    expect(await env.BUDGET.getByName(name).usage(DAY)).toMatchObject({ committed: 2500, reserved: 400 });
    await evictDurableObject(first);
    const again = env.BUDGET.get(env.BUDGET.idFromName(name));
    expect(await again.usage(DAY)).toMatchObject({ committed: 2500, reserved: 400 });

    // Only the day, numbers and reservation ids are stored.
    const stored = await runInDurableObject(again, (_instance, state) => state.storage.kv.get<StoredLedger>(STATE_KEY));
    expect(stored).toEqual({
      state: { day: DAY, committed: 2500, reserved: { b: 400 } },
      reservedAt: { b: expect.any(Number) },
    });
  });

  it("releases a reservation made 5 minutes or more earlier, without committing it", async () => {
    const counter = newCounter();
    await counter.reserve("old", 5000, DAY);
    await counter.reserve("recent", 2000, DAY);
    expect(await counter.reserve("new", 6000, DAY)).toEqual({ ok: false, resetsAt: NEXT_DAY });

    // Move the reservation times back: "old" past the limit, "recent" a minute inside it.
    await runInDurableObject(counter, (_instance, state) => {
      const stored = state.storage.kv.get<StoredLedger>(STATE_KEY)!;
      const now = Date.now();
      stored.reservedAt.old = now - STALE_AFTER_MS - 60_000;
      stored.reservedAt.recent = now - STALE_AFTER_MS + 60_000;
      state.storage.kv.put(STATE_KEY, stored);
    });

    expect(await counter.usage(DAY)).toMatchObject({ committed: 0, reserved: 2000 });
    expect(await counter.reserve("new", 6000, DAY)).toEqual({ ok: true });
    const stored = await runInDurableObject(counter, (_instance, state) => state.storage.kv.get<StoredLedger>(STATE_KEY));
    expect(Object.keys(stored!.state.reserved).sort()).toEqual(["new", "recent"]);
    expect(Object.keys(stored!.reservedAt).sort()).toEqual(["new", "recent"]);
  });
});

describe("parseBudget", () => {
  it("reads a whole number of Neurons below the Free plan's 10,000", () => {
    expect(parseBudget("8000")).toBe(8000);
    expect(parseBudget("1")).toBe(1);
    expect(parseBudget("9999")).toBe(9999);
    expect(parseBudget(5000)).toBe(5000);
  });

  it("falls back to 8,000 for a missing or invalid value", () => {
    for (const raw of [undefined, null, "", "0", "-1", "12.5", "1e3", " 8000", "abc", "10000", 0, 10_000, 2.5]) {
      expect(parseBudget(raw)).toBe(8000);
    }
  });
});
