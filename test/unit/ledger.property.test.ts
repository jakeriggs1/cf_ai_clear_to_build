// Feature: clear-to-build, Property 25: The budget ledger never overspends
//
// For any sequence of reserve and settle calls with non-negative estimates and actual costs:
// - a reservation is refused whenever committed plus reserved plus the estimate would exceed the budget;
// - committed grows by exactly the settled actual costs;
// - the totals start again when the UTC day changes.
//
// **Validates: Requirements 18.1, 18.2, 18.3, 18.5**
//
// Each run builds a sequence of 1 to 40 calls and runs it through src/budget/ledger.ts and through a small model in
// this file, which keeps the open reservations in a Map. After every call the ledger is checked against the model,
// against the history of calls made so far that day, and against the budget.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { available, emptyLedger, neuronsFor, reserve, settle } from "../../src/budget/ledger";
import type { LedgerState } from "../../src/budget/ledger";
import { addDays, toDay, toIso } from "../../src/engine/dates";
import type { IsoDate } from "../../src/engine/dates";

const NUM_RUNS = 500;

// A small pool, so the same id gets reserved twice, settled twice, or settled with no reservation. "__proto__" checks
// that an id is stored as an ordinary key.
const IDS = ["a", "b", "c", "__proto__"];

// A fixed amount from 0 to 500, or one placed at the budget's edge when the call runs: exactly the room left today,
// one less, or one more (never below 0).
type Amount = { kind: "fixed"; value: number } | { kind: "edge"; offset: -1 | 0 | 1 };

interface Op {
  kind: "reserve" | "settle";
  id: string;
  amount: Amount;
  // Days to move `today` forward before this call.
  step: number;
}

const amountArb: fc.Arbitrary<Amount> = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 0, max: 500 }).map((value): Amount => ({ kind: "fixed", value })) },
  { weight: 1, arbitrary: fc.constantFrom(0, 500).map((value): Amount => ({ kind: "fixed", value })) },
  {
    weight: 2,
    arbitrary: fc.constantFrom<-1 | 0 | 1>(-1, 0, 1).map((offset): Amount => ({ kind: "edge", offset })),
  },
);

// Mostly the same day, so totals build up, and now and then one or two days later.
const stepArb = fc.oneof(
  { weight: 8, arbitrary: fc.constant(0) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 2 }) },
);

const opArb: fc.Arbitrary<Op> = fc.record({
  kind: fc.constantFrom<"reserve" | "settle">("reserve", "settle"),
  id: fc.constantFrom<string>(...IDS),
  amount: amountArb,
  step: stepArb,
});

// Small budgets are reached often; 0 refuses every estimate above 0.
const budgetArb = fc.oneof(
  fc.integer({ min: 0, max: 2000 }),
  fc.integer({ min: 0, max: 60 }),
  fc.constantFrom(0, 2000),
);

// 2024-01-01 to 2030-12-31, so sequences cross month ends, year ends and 29 February.
const startDayArb = fc.integer({ min: toDay("2024-01-01"), max: toDay("2030-12-31") }).map(toIso);

// The model.

interface Model {
  day: IsoDate;
  committed: number;
  reserved: Map<string, number>;
  // The actual cost settled today beyond the reservation each settle released. For an id with no open reservation,
  // the whole actual cost.
  excess: number;
}

function freshModel(day: IsoDate): Model {
  return { day, committed: 0, reserved: new Map(), excess: 0 };
}

function modelFor(m: Model, today: IsoDate): Model {
  return m.day === today ? m : freshModel(today);
}

function sum(values: Iterable<number>): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

function wouldExceed(m: Model, estimate: number, budget: number): boolean {
  return m.committed + sum(m.reserved.values()) + estimate > budget;
}

function modelReserve(
  m: Model,
  today: IsoDate,
  id: string,
  estimate: number,
  budget: number,
): { model: Model; ok: boolean } {
  const current = modelFor(m, today);
  if (current.reserved.has(id) || wouldExceed(current, estimate, budget)) return { model: current, ok: false };
  const reserved = new Map(current.reserved);
  reserved.set(id, estimate);
  return { model: { ...current, reserved }, ok: true };
}

function modelSettle(m: Model, today: IsoDate, id: string, actual: number): Model {
  const current = modelFor(m, today);
  const released = current.reserved.get(id) ?? 0;
  const reserved = new Map(current.reserved);
  reserved.delete(id);
  return {
    day: current.day,
    committed: current.committed + actual,
    reserved,
    excess: current.excess + Math.max(0, actual - released),
  };
}

function resolveAmount(amount: Amount, m: Model, budget: number): number {
  if (amount.kind === "fixed") return amount.value;
  return Math.max(0, budget - m.committed - sum(m.reserved.values()) + amount.offset);
}

// Comparing ledger states.

type Entries = Array<[string, number]>;

function sortedEntries(entries: Iterable<[string, number]>): Entries {
  return [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

// A plain copy of a state. Object.entries lists own keys only, so an id such as "__proto__" shows up only when it was
// stored as an own key.
function snapshot(s: LedgerState): { day: IsoDate; committed: number; reserved: Entries } {
  return { day: s.day, committed: s.committed, reserved: sortedEntries(Object.entries(s.reserved)) };
}

function modelSnapshot(m: Model): { day: IsoDate; committed: number; reserved: Entries } {
  return { day: m.day, committed: m.committed, reserved: sortedEntries(m.reserved) };
}

// Freezes a state in place, so any attempt by the ledger to change it throws (test files are ES modules, so strict).
function freeze(s: LedgerState): LedgerState {
  Object.freeze(s.reserved);
  return Object.freeze(s);
}

// One call that was made, with the amount it was given and whether a reserve was accepted.
interface Done {
  day: IsoDate;
  kind: "reserve" | "settle";
  id: string;
  amount: number;
  ok: boolean;
}

// The state must follow from today's calls alone: committed is the sum of today's settles, and an id is reserved
// when its last accepted reserve or settle today was a reserve, for that reserve's amount.
function expectFollowsToday(state: LedgerState, today: IsoDate, history: readonly Done[]): void {
  const todays = history.filter((done) => done.day === today);
  expect(state.committed).toBe(sum(todays.filter((done) => done.kind === "settle").map((done) => done.amount)));
  const open = new Map<string, number>();
  for (const done of todays) {
    if (done.kind === "settle") open.delete(done.id);
    else if (done.ok) open.set(done.id, done.amount);
  }
  expect(sortedEntries(Object.entries(state.reserved))).toEqual(sortedEntries(open));
}

describe("Property 25: the budget ledger never overspends", () => {
  it("matches the model, refuses exactly what would go over, and starts again each UTC day", () => {
    fc.assert(
      fc.property(
        startDayArb,
        budgetArb,
        fc.array(opArb, { minLength: 1, maxLength: 40 }),
        // When true, every settle's actual cost equals its open reservation (0 for an id with none), so the ledger
        // must stay within the budget outright.
        fc.boolean(),
        (startDay, budget, ops, exact) => {
          let state = freeze(emptyLedger(startDay));
          let model = freshModel(startDay);
          let today = startDay;
          const history: Done[] = [];

          for (const op of ops) {
            today = addDays(today, op.step);
            const input = state;
            const before = snapshot(input);
            const dayChanged = input.day !== today;
            const current = modelFor(model, today);

            if (op.kind === "reserve") {
              const estimate = resolveAmount(op.amount, current, budget);
              const expected = modelReserve(model, today, op.id, estimate, budget);
              const result = reserve(input, today, op.id, estimate, budget);

              // Refused exactly when the estimate would go over the budget or the id already holds a reservation.
              expect(result.ok).toBe(!current.reserved.has(op.id) && !wouldExceed(current, estimate, budget));
              expect(result.ok).toBe(expected.ok);
              if (!result.ok) {
                // A refused reserve returns today's state unchanged: the same object on the same day, and a fresh
                // ledger after the day rolled.
                if (dayChanged) expect(snapshot(result.state)).toEqual(snapshot(emptyLedger(today)));
                else expect(result.state).toBe(input);
              }
              // A reserve never changes committed, apart from the reset when the day rolls.
              expect(result.state.committed).toBe(current.committed);

              history.push({ day: today, kind: "reserve", id: op.id, amount: estimate, ok: result.ok });
              state = result.state;
              model = expected.model;
            } else {
              const actual = exact ? (current.reserved.get(op.id) ?? 0) : resolveAmount(op.amount, current, budget);
              const next = settle(input, today, op.id, actual);

              // Committed grows by exactly the actual cost, counted from 0 when the day rolled.
              expect(next.committed).toBe(current.committed + actual);
              expect(Object.hasOwn(next.reserved, op.id)).toBe(false);

              history.push({ day: today, kind: "settle", id: op.id, amount: actual, ok: true });
              state = next;
              model = modelSettle(model, today, op.id, actual);
            }

            // The input state was not changed.
            expect(snapshot(input)).toEqual(before);
            freeze(state);

            expect(state.day).toBe(today);
            expect(snapshot(state)).toEqual(modelSnapshot(model));
            expectFollowsToday(state, today, history);

            // Committed plus reserved stays within the budget, except for actual costs settled today beyond their
            // reservations.
            const used = state.committed + sum(Object.values(state.reserved));
            expect(used).toBeLessThanOrEqual(budget + model.excess);
            if (exact) expect(used).toBeLessThanOrEqual(budget);

            const left = available(state, today, budget);
            expect(left).toBeGreaterThanOrEqual(0);
            expect(left).toBe(Math.max(0, budget - used));
            // The next UTC day starts again with the whole budget.
            expect(available(state, addDays(today, 1), budget)).toBe(budget);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  // Token counts are usually whole numbers; fractions are included because neuronsFor accepts any finite count >= 0.
  const tokenCount = fc.oneof(
    { weight: 3, arbitrary: fc.integer({ min: 0, max: 200_000 }) },
    { weight: 1, arbitrary: fc.integer({ min: 0, max: 50 }) },
    { weight: 1, arbitrary: fc.double({ min: 0, max: 200_000, noNaN: true, noDefaultInfinity: true }) },
  );

  it("prices a call as Math.ceil of the published prices, never falling when either count grows", () => {
    fc.assert(
      fc.property(tokenCount, tokenCount, tokenCount, tokenCount, (input, output, moreInput, moreOutput) => {
        const neurons = neuronsFor(input, output);
        // 26,668 Neurons per million input tokens and 204,805 per million output tokens.
        expect(neurons).toBe(Math.ceil((input * 26_668) / 1e6 + (output * 204_805) / 1e6));
        expect(Number.isInteger(neurons)).toBe(true);
        expect(neuronsFor(input + moreInput, output)).toBeGreaterThanOrEqual(neurons);
        expect(neuronsFor(input, output + moreOutput)).toBeGreaterThanOrEqual(neurons);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
