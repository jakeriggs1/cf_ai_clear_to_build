import { describe, expect, it } from "vitest";
import { addDays } from "../../src/engine/dates";
import {
  daysLateAtReceipt,
  likelyDate,
  likelyDelay,
  MIN_RECEIPTS_FOR_LIKELY,
  SUPPLIER_RECORD_LENGTH,
  supplierRecord,
} from "../../src/engine/likely";
import type { IsoDate, Receipt, SupplierLot, TransferLot } from "../../src/engine/types";

const D0 = "2026-12-09";

// Receipts for one supplier, oldest first, one week apart and ending a week before D0. Each value is that receipt's
// days late. The first promised date is set so the stored days late match daysLateAtReceipt.
function history(supplierId: string, daysLate: readonly number[], firstWeeksAgo = daysLate.length): Receipt[] {
  return daysLate.map((late, i) => {
    const receivedDate = addDays(D0, -7 * (firstWeeksAgo - i));
    return {
      supplierId,
      lotRef: `${supplierId}-H${String(i + 1).padStart(2, "0")}`,
      firstPromised: addDays(receivedDate, -late),
      receivedDate,
      daysLate: late,
    };
  });
}

function supplierLot(supplierId: string, date: IsoDate): SupplierLot {
  return {
    id: "PO-4480",
    po: "PO-4480",
    kind: "supplier",
    supplierId,
    partId: "PDU-3P",
    partnerId: "RNO",
    qtyOpen: 12,
    date,
    firstPromised: addDays(D0, 13),
    status: "open",
  };
}

function transferLot(date: IsoDate): TransferLot {
  return {
    id: "TR-1",
    po: "TR-1",
    kind: "transfer",
    supplierId: null,
    partId: "OPT-SR8",
    partnerId: "VNL",
    qtyOpen: 56,
    date,
    firstPromised: date,
    status: "open",
  };
}

describe("likelyDelay", () => {
  it("is 0 with no receipts or fewer than 4", () => {
    expect(MIN_RECEIPTS_FOR_LIKELY).toBe(4);
    expect(likelyDelay([], "KES")).toBe(0);
    expect(likelyDelay(history("KES", [10]), "KES")).toBe(0);
    expect(likelyDelay(history("KES", [10, 12, 16]), "KES")).toBe(0);
  });

  it("uses the record once it has exactly 4 receipts", () => {
    expect(likelyDelay(history("KES", [0, 2, 6, 10]), "KES")).toBe(4);
  });

  it("takes the middle value for an odd count", () => {
    expect(likelyDelay(history("KES", [9, 0, 8, 1, 7]), "KES")).toBe(7);
  });

  it("rounds a half-day median up", () => {
    // The two middle values are 3 and 4, so the median is 3.5 and the delay is 4.
    expect(likelyDelay(history("KES", [9, 3, 1, 4]), "KES")).toBe(4);
    expect(likelyDelay(history("KES", [0, 0, 1, 1, 1, 5]), "KES")).toBe(1);
  });

  it("is 0 when every receipt was on time", () => {
    expect(likelyDelay(history("KES", [0, 0, 0, 0, 0, 0, 0, 0]), "KES")).toBe(0);
  });

  it("is never below 0", () => {
    const early = history("KES", [0, 0, 0, 0]).map((r) => ({ ...r, daysLate: -3 }));
    expect(likelyDelay(early, "KES")).toBe(0);
  });

  it("keeps only the last 8 receipts by received date", () => {
    expect(SUPPLIER_RECORD_LENGTH).toBe(8);
    // The 4 oldest receipts were 20 days late and the 8 newest 1 day late. Only the newest 8 count.
    const receipts = history("KES", [20, 20, 20, 20, 1, 1, 1, 1, 1, 1, 1, 1]);
    expect(likelyDelay(receipts, "KES")).toBe(1);
    // The input order doesn't matter: newest first gives the same answer.
    expect(likelyDelay([...receipts].reverse(), "KES")).toBe(1);

    const record = supplierRecord([...receipts].reverse(), "KES");
    expect(record).toHaveLength(8);
    expect(record.map((r) => r.lotRef)).toEqual(receipts.slice(4).map((r) => r.lotRef));
  });

  it("breaks a tie on received date by lot reference, whatever the input order", () => {
    const sameDay = addDays(D0, -70);
    const a: Receipt = {
      supplierId: "KES",
      lotRef: "L-A",
      firstPromised: addDays(sameDay, -40),
      receivedDate: sameDay,
      daysLate: 40,
    };
    const b: Receipt = { supplierId: "KES", lotRef: "L-B", firstPromised: sameDay, receivedDate: sameDay, daysLate: 0 };
    const later = history("KES", [0, 0, 0, 40, 40, 40, 40]);
    // Nine receipts: L-A sorts before L-B on the same day, so L-A is the one dropped. The record is
    // 0, 0, 0, 0, 40, 40, 40, 40 with a median of 20.
    expect(likelyDelay([a, b, ...later], "KES")).toBe(20);
    expect(likelyDelay([...later, b, a], "KES")).toBe(20);
  });

  it("does not change its input", () => {
    const receipts = Object.freeze(history("KES", [16, 12, 10, 9, 9, 6, 0, 0]).map((r) => Object.freeze(r)));
    expect(likelyDelay(receipts, "KES")).toBe(9);
  });

  it("matches each sample supplier's record in IDEA.md", () => {
    const receipts = [
      ...history("VAR", [0, 0, 1, 0, 2, 0, 0, 1]),
      ...history("MBN", [0, 3, 0, 0, 1, 0, 0, 2]),
      ...history("PRS", [0, 0, 0, 1, 0, 0, 0, 0]),
      ...history("KES", [0, 0, 6, 9, 9, 10, 12, 16]),
      ...history("KCC", [0, 0, 0, 0, 2, 0, 1, 0]),
    ];
    expect(likelyDelay(receipts, "VAR")).toBe(0); // Varnholm Compute
    expect(likelyDelay(receipts, "MBN")).toBe(0); // Marrow Bay Networks
    expect(likelyDelay(receipts, "PRS")).toBe(0); // Prismline Optics
    expect(likelyDelay(receipts, "KES")).toBe(9); // Kestrand Power
    expect(likelyDelay(receipts, "KCC")).toBe(0); // Kettle Creek Cable & Rack
    expect(likelyDelay(receipts, "UNKNOWN")).toBe(0);
  });
});

describe("daysLateAtReceipt", () => {
  it("is 0 for a lot that came early", () => {
    expect(daysLateAtReceipt("2026-12-20", "2026-12-17")).toBe(0);
  });

  it("is 0 for a lot that came on the promised date", () => {
    expect(daysLateAtReceipt("2026-12-20", "2026-12-20")).toBe(0);
  });

  it("counts the days after the first promised date", () => {
    expect(daysLateAtReceipt("2026-12-20", "2026-12-29")).toBe(9);
    expect(daysLateAtReceipt("2026-12-28", "2027-01-13")).toBe(16);
    expect(daysLateAtReceipt("2028-02-27", "2028-03-01")).toBe(3);
  });
});

describe("likelyDate", () => {
  const kestrand = history("KES", [0, 0, 6, 9, 9, 10, 12, 16]);

  it("adds the supplier's likely delay to a supplier lot's date", () => {
    // PO-4480 is promised for D+27. With Kestrand's 9-day delay it is likely on D+36.
    expect(likelyDate(supplierLot("KES", addDays(D0, 27)), kestrand)).toBe(addDays(D0, 36));
    expect(likelyDate(supplierLot("KES", "2027-01-05"), kestrand)).toBe("2027-01-14");
  });

  it("keeps a supplier lot's date when the supplier has too few receipts", () => {
    const lot = supplierLot("KES", addDays(D0, 27));
    expect(likelyDate(lot, kestrand.slice(0, 3))).toBe(lot.date);
    expect(likelyDate(lot, [])).toBe(lot.date);
  });

  it("uses only the lot's own supplier", () => {
    const lot = supplierLot("PRS", addDays(D0, 6));
    expect(likelyDate(lot, [...kestrand, ...history("PRS", [0, 0, 0, 1, 0, 0, 0, 0])])).toBe(lot.date);
  });

  it("keeps a transfer lot on its own date", () => {
    const lot = transferLot(addDays(D0, 8));
    expect(likelyDate(lot, kestrand)).toBe(addDays(D0, 8));
  });

  it("does not move a past-due lot to the as-of date", () => {
    const lot = supplierLot("KES", addDays(D0, -5));
    expect(likelyDate(lot, kestrand)).toBe(addDays(D0, 4));
  });
});
