// Feature: clear-to-build, Property 8: Likely dates follow the supplier record
//
// Validates: Requirements 4.2, 4.3, 4.7
//
// The reference below is written from the rules in the requirements, not from src/engine/likely.ts. It keeps a
// supplier's receipts, sorts them by received date (ISO strings sort by date), then by lot reference and days late in
// plain code-unit order, takes the last 8, and returns 0 below 4 receipts. Otherwise it returns the median (the mean
// of the two middle values for an even count), rounded up and never below 0.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { addDays, daysBetween, toDay, toIso } from "../../src/engine/dates";
import {
  daysLateAtReceipt,
  likelyDate,
  likelyDelay,
  MIN_RECEIPTS_FOR_LIKELY,
  SUPPLIER_RECORD_LENGTH,
  supplierRecord,
} from "../../src/engine/likely";
import type { Receipt, SupplierLot, TransferLot } from "../../src/engine/types";

const NUM_RUNS = 500;

// The rules, restated here so the reference doesn't read the constants it is checking.
const RECORD_LENGTH = 8;
const MIN_RECEIPTS = 4;

// The suppliers a history can have, plus one that never has receipts.
const SUPPLIERS = ["SUP-A", "SUP-B", "SUP-C"] as const;
const NO_RECEIPTS = "SUP-NONE";
// A supplier used only for extra receipts that must not count toward anyone else.
const OTHER = "SUP-X";

const FIRST_BASE = toDay("2020-01-01");
const LAST_BASE = toDay("2035-12-31");

// ---------------------------------------------------------------------------------------------------------------
// The reference
// ---------------------------------------------------------------------------------------------------------------

function referenceOrder(a: Receipt, b: Receipt): number {
  if (a.receivedDate !== b.receivedDate) return a.receivedDate < b.receivedDate ? -1 : 1;
  if (a.lotRef !== b.lotRef) return a.lotRef < b.lotRef ? -1 : 1;
  return a.daysLate - b.daysLate;
}

function referenceRecord(receipts: readonly Receipt[], supplierId: string): Receipt[] {
  const mine = receipts.filter((r) => r.supplierId === supplierId);
  mine.sort(referenceOrder);
  return mine.length > RECORD_LENGTH ? mine.slice(mine.length - RECORD_LENGTH) : mine;
}

function referenceDelay(receipts: readonly Receipt[], supplierId: string): number {
  const record = referenceRecord(receipts, supplierId);
  if (record.length < MIN_RECEIPTS) return 0;
  const late = record.map((r) => r.daysLate).sort((a, b) => a - b);
  const n = late.length;
  const median = n % 2 === 1 ? late[(n - 1) / 2] : (late[n / 2 - 1] + late[n / 2]) / 2;
  return Math.max(0, Math.ceil(median));
}

// ---------------------------------------------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------------------------------------------

// Short lot references in mixed case, so a locale-aware sort would order them differently from a code-unit sort.
const lotRefArb = fc.string({
  unit: fc.constantFrom("A", "a", "B", "b", "Z", "z", "0", "1", "9", "-", "."),
  minLength: 1,
  maxLength: 4,
});

interface ReceiptSpec {
  ref: string;
  receivedOffset: number;
  daysLate: number;
  earlyBy: number;
}

const receiptSpecArb: fc.Arbitrary<ReceiptSpec> = fc.record({
  ref: lotRefArb,
  // Mostly spread over 300 days, sometimes bunched into 5, so receipts often share a received date.
  receivedOffset: fc.oneof(fc.integer({ min: 0, max: 300 }), fc.integer({ min: 0, max: 4 })),
  daysLate: fc.integer({ min: 0, max: 30 }),
  // How early an on-time lot came. Ignored for a late lot.
  earlyBy: fc.integer({ min: 0, max: 10 }),
});

// 0 to 12 receipts for one supplier, with distinct lot references.
const specsArb = fc.uniqueArray(receiptSpecArb, { minLength: 0, maxLength: 12, selector: (s) => s.ref });

// A receipt whose first promised date agrees with its days late: a late lot was promised `daysLate` days before it
// came, and an on-time lot was promised on or after the day it came.
function toReceipt(base: number, supplierId: string, spec: ReceiptSpec): Receipt {
  const received = base + spec.receivedOffset;
  const firstPromised = spec.daysLate > 0 ? received - spec.daysLate : received + spec.earlyBy;
  return {
    supplierId,
    lotRef: `${supplierId}-${spec.ref}`,
    firstPromised: toIso(firstPromised),
    receivedDate: toIso(received),
    daysLate: spec.daysLate,
  };
}

interface History {
  base: number;
  receipts: Receipt[];
}

// Receipts for 1 to 3 suppliers, in a random order with the suppliers mixed together.
const historyArb: fc.Arbitrary<History> = fc
  .record({
    base: fc.integer({ min: FIRST_BASE, max: LAST_BASE }),
    supplierCount: fc.integer({ min: 1, max: 3 }),
    specs: fc.tuple(specsArb, specsArb, specsArb),
  })
  .map(({ base, supplierCount, specs }) => ({
    base,
    receipts: SUPPLIERS.slice(0, supplierCount).flatMap((id, i) => specs[i].map((s) => toReceipt(base, id, s))),
  }))
  .chain((h) =>
    fc
      .shuffledSubarray(h.receipts, { minLength: h.receipts.length, maxLength: h.receipts.length })
      .map((receipts) => ({ base: h.base, receipts })),
  );

// A supplier to ask about: one that may have receipts, or one that never does.
const supplierArb = fc.constantFrom<string>(...SUPPLIERS, NO_RECEIPTS);

interface LotSpec {
  supplierId: string;
  offset: number;
  slip: number;
  qty: number;
  n: number;
}

const lotSpecArb: fc.Arbitrary<LotSpec> = fc.record({
  supplierId: supplierArb,
  // From a month before the base date to five months after it, so some lots fall inside the receipt history.
  offset: fc.integer({ min: -30, max: 150 }),
  // How far the current date has moved from the first promised date.
  slip: fc.integer({ min: 0, max: 20 }),
  qty: fc.integer({ min: 1, max: 500 }),
  n: fc.integer({ min: 1, max: 9999 }),
});

function toSupplierLot(base: number, spec: LotSpec): SupplierLot {
  return {
    id: `PO-${spec.n}`,
    po: `PO-${spec.n}`,
    kind: "supplier",
    supplierId: spec.supplierId,
    partId: "PART-1",
    partnerId: "PTR-1",
    qtyOpen: spec.qty,
    date: toIso(base + spec.offset),
    firstPromised: toIso(base + spec.offset - spec.slip),
    status: "open",
  };
}

function toTransferLot(base: number, spec: LotSpec): TransferLot {
  const date = toIso(base + spec.offset);
  return {
    id: `TR-${spec.n}`,
    po: `TR-${spec.n}`,
    kind: "transfer",
    supplierId: null,
    partId: "PART-1",
    partnerId: "PTR-1",
    qtyOpen: spec.qty,
    date,
    firstPromised: date,
    status: "open",
  };
}

// A frozen copy, so any change the code under test makes to its input throws.
function frozen(receipts: readonly Receipt[]): readonly Receipt[] {
  return Object.freeze(receipts.map((r) => Object.freeze({ ...r })));
}

// ---------------------------------------------------------------------------------------------------------------
// The properties
// ---------------------------------------------------------------------------------------------------------------

describe("Property 8: Likely dates follow the supplier record", () => {
  it("uses the rules' constants", () => {
    expect(SUPPLIER_RECORD_LENGTH).toBe(RECORD_LENGTH);
    expect(MIN_RECEIPTS_FOR_LIKELY).toBe(MIN_RECEIPTS);
  });

  it("supplierRecord is the supplier's last 8 receipts by received date, oldest first", () => {
    fc.assert(
      fc.property(historyArb, supplierArb, (h, supplierId) => {
        const receipts = frozen(h.receipts);
        const record = supplierRecord(receipts, supplierId);
        const expected = referenceRecord(h.receipts, supplierId);
        expect(record).toEqual(expected);
        const count = h.receipts.filter((r) => r.supplierId === supplierId).length;
        expect(record).toHaveLength(Math.min(RECORD_LENGTH, count));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("likelyDelay is 0 below 4 receipts and otherwise the rounded-up median of the record", () => {
    fc.assert(
      fc.property(historyArb, supplierArb, (h, supplierId) => {
        const delay = likelyDelay(frozen(h.receipts), supplierId);
        expect(delay).toBe(referenceDelay(h.receipts, supplierId));
        expect(Number.isInteger(delay)).toBe(true);
        expect(delay).toBeGreaterThanOrEqual(0);
        const count = h.receipts.filter((r) => r.supplierId === supplierId).length;
        if (count < MIN_RECEIPTS) expect(delay).toBe(0);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("the order of the receipts doesn't change the record or the delay", () => {
    const shuffledArb = historyArb.chain((h) =>
      fc
        .shuffledSubarray(h.receipts, { minLength: h.receipts.length, maxLength: h.receipts.length })
        .map((shuffled) => ({ receipts: h.receipts, shuffled })),
    );
    fc.assert(
      fc.property(shuffledArb, supplierArb, ({ receipts, shuffled }, supplierId) => {
        expect(likelyDelay(shuffled, supplierId)).toBe(likelyDelay(receipts, supplierId));
        expect(supplierRecord(shuffled, supplierId)).toEqual(supplierRecord(receipts, supplierId));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("receipts of other suppliers don't change the delay", () => {
    const withOthersArb = fc.record({
      h: historyArb,
      before: specsArb,
      after: specsArb,
    });
    fc.assert(
      fc.property(withOthersArb, supplierArb, ({ h, before, after }, supplierId) => {
        const own = h.receipts.filter((r) => r.supplierId === supplierId);
        const others = (specs: ReceiptSpec[]) => specs.map((s) => toReceipt(h.base, OTHER, s));
        const padded = [...others(before), ...h.receipts, ...others(after)];
        const expected = likelyDelay(own, supplierId);
        expect(likelyDelay(h.receipts, supplierId)).toBe(expected);
        expect(likelyDelay(padded, supplierId)).toBe(expected);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("a supplier lot's likely date is its date plus its supplier's likely delay, never earlier", () => {
    fc.assert(
      fc.property(historyArb, lotSpecArb, (h, spec) => {
        const lot = Object.freeze(toSupplierLot(h.base, spec));
        const receipts = frozen(h.receipts);
        const likely = likelyDate(lot, receipts);
        expect(likely).toBe(addDays(lot.date, likelyDelay(receipts, lot.supplierId)));
        expect(daysBetween(lot.date, likely)).toBe(referenceDelay(h.receipts, lot.supplierId));
        expect(likely >= lot.date).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("a transfer lot's likely date is its own date, whatever the receipts", () => {
    fc.assert(
      fc.property(historyArb, lotSpecArb, (h, spec) => {
        const lot = Object.freeze(toTransferLot(h.base, spec));
        expect(likelyDate(lot, frozen(h.receipts))).toBe(lot.date);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("daysLateAtReceipt is max(0, received date - first promised date) and never negative", () => {
    const pairArb = fc.record({
      first: fc.integer({ min: FIRST_BASE, max: LAST_BASE }),
      delta: fc.integer({ min: -60, max: 60 }),
    });
    fc.assert(
      fc.property(pairArb, ({ first, delta }) => {
        const firstPromised = toIso(first);
        const received = toIso(first + delta);
        const late = daysLateAtReceipt(firstPromised, received);
        expect(late).toBe(Math.max(0, daysBetween(firstPromised, received)));
        expect(late).toBe(Math.max(0, delta));
        expect(late).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("daysLateAtReceipt agrees with the days late of every generated receipt", () => {
    fc.assert(
      fc.property(historyArb, (h) => {
        for (const r of h.receipts) {
          expect(daysLateAtReceipt(r.firstPromised, r.receivedDate)).toBe(r.daysLate);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
