import { describe, expect, it } from "vitest";
import { applyChanges, applyOption, ChangeError } from "../../src/engine/apply";
import { calculate } from "../../src/engine/calculate";
import type { OptionAction, ResolvedChange } from "../../src/engine/changes";
import { addDays } from "../../src/engine/dates";
import type { Lot, Plan } from "../../src/engine/types";
import { buildSample } from "../../src/sample/sample";

const D0 = "2026-12-09";
const d = (n: number) => addDays(D0, n);
const fresh = (): Plan => buildSample(D0).plan;

// Freezes a value and everything inside it, so any write to it throws a TypeError.
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

function lotOf(plan: Plan, id: string): Lot {
  const lot = plan.lots.find((l) => l.id === id);
  if (lot === undefined) throw new Error(`no lot ${id}`);
  return lot;
}

function onHand(plan: Plan, partnerId: string, partId: string): number | undefined {
  return plan.stock.find((s) => s.partnerId === partnerId && s.partId === partId)?.onHand;
}

// The thrown ChangeError, or a test failure when nothing (or something else) is thrown.
function changeError(fn: () => unknown): ChangeError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ChangeError);
    return error as ChangeError;
  }
  throw new Error("expected a ChangeError");
}

// The sample email's change: PO-4471 (120 due D+6) splits into 72 on D+16 and 48 on D+30.
const sampleSplit: ResolvedChange = {
  type: "lot_split",
  lotId: "PO-4471",
  splits: [
    { qty: 72, date: d(16) },
    { qty: 48, date: d(30) },
  ],
};

describe("applyChanges: the sample email's split", () => {
  it("replaces PO-4471 with PO-4471.1 and PO-4471.2 and records two history events", () => {
    const plan = fresh();
    const result = applyChanges(plan, [sampleSplit], D0);
    const ids = result.plan.lots.map((l) => l.id);

    expect(ids).not.toContain("PO-4471");
    // The rows sit where the lot was.
    expect(ids.indexOf("PO-4471.1")).toBe(plan.lots.findIndex((l) => l.id === "PO-4471"));
    expect(ids.indexOf("PO-4471.2")).toBe(ids.indexOf("PO-4471.1") + 1);
    const common = {
      po: "PO-4471",
      kind: "supplier",
      supplierId: "PRISMLINE",
      partId: "OPT-SR8",
      partnerId: "VNL",
      firstPromised: d(6),
      status: "open",
    };
    expect(lotOf(result.plan, "PO-4471.1")).toEqual({ ...common, id: "PO-4471.1", qtyOpen: 72, date: d(16) });
    expect(lotOf(result.plan, "PO-4471.2")).toEqual({ ...common, id: "PO-4471.2", qtyOpen: 48, date: d(30) });

    expect(result.history).toEqual([
      { lotId: "PO-4471.1", po: "PO-4471", oldDate: d(6), newDate: d(16), changedAt: D0 },
      { lotId: "PO-4471.2", po: "PO-4471", oldDate: d(6), newDate: d(30), changedAt: D0 },
    ]);
    expect(result.receipts).toEqual([]);
    expect(result.plan.lots).toHaveLength(plan.lots.length + 1);
  });

  it("makes VNL-2071, VNL-2072 and VNL-2073 Short and leaves VNL-2074 Clear", () => {
    const { builds } = calculate(applyChanges(fresh(), [sampleSplit], D0).plan, D0);
    expect(builds["VNL-2071"].status).toBe("Short");
    expect(builds["VNL-2071"].views.promised.daysLate).toBe(9);
    expect(builds["VNL-2072"].status).toBe("Short");
    expect(builds["VNL-2072"].views.promised.daysLate).toBe(6);
    expect(builds["VNL-2073"].status).toBe("Short");
    expect(builds["VNL-2073"].views.promised.daysLate).toBe(2);
    expect(builds["VNL-2074"].status).toBe("Clear");
  });

  it("numbers the pieces of a split row after the highest existing row of its PO", () => {
    const afterEmail = applyChanges(fresh(), [sampleSplit], D0).plan;
    const result = applyChanges(
      afterEmail,
      [{ type: "lot_split", lotId: "PO-4471.1", splits: [{ qty: 40, date: d(14) }, { qty: 32, date: d(18) }] }],
      d(1),
    );
    const rows = result.plan.lots.filter((l) => l.po === "PO-4471");
    expect(rows.map((l) => [l.id, l.qtyOpen, l.date])).toEqual([
      ["PO-4471.3", 40, d(14)],
      ["PO-4471.4", 32, d(18)],
      ["PO-4471.2", 48, d(30)],
    ]);
    expect(result.history).toEqual([
      { lotId: "PO-4471.3", po: "PO-4471", oldDate: d(16), newDate: d(14), changedAt: d(1) },
      { lotId: "PO-4471.4", po: "PO-4471", oldDate: d(16), newDate: d(18), changedAt: d(1) },
    ]);
    // The PO's total open quantity is unchanged.
    expect(rows.reduce((sum, l) => sum + l.qtyOpen, 0)).toBe(120);
  });
});

describe("applyChanges: each change type", () => {
  it("moves a lot's date and records the old and new dates", () => {
    const result = applyChanges(fresh(), [{ type: "lot_date", lotId: "PO-4480", newDate: d(34) }], D0);
    expect(lotOf(result.plan, "PO-4480")).toMatchObject({ date: d(34), firstPromised: d(13), qtyOpen: 12 });
    expect(result.history).toEqual([
      { lotId: "PO-4480", po: "PO-4480", oldDate: d(27), newDate: d(34), changedAt: D0 },
    ]);
    expect(calculate(result.plan, D0).builds["RNO-1044"].status).toBe("Short");
  });

  it("sets a lot's open quantity", () => {
    const result = applyChanges(fresh(), [{ type: "lot_qty", lotId: "PO-4472", newQty: 10 }], D0);
    expect(lotOf(result.plan, "PO-4472")).toMatchObject({ qtyOpen: 10, status: "open", date: d(20) });
    expect(result.history).toEqual([]);
  });

  it("closes a supplier lot received in full and adds a receipt with its days late", () => {
    const plan = fresh();
    // PO-4480 was first promised for D+13. Received on D+29, it is 16 days late.
    const result = applyChanges(plan, [{ type: "lot_received", lotId: "PO-4480", qty: 12, receivedDate: d(29) }], d(29));
    expect(onHand(result.plan, "RNO", "PDU-3P")).toBe(14 + 12);
    expect(lotOf(result.plan, "PO-4480")).toMatchObject({ qtyOpen: 0, status: "closed" });
    const receipt = {
      supplierId: "KESTRAND",
      lotRef: "PO-4480",
      firstPromised: d(13),
      receivedDate: d(29),
      daysLate: 16,
    };
    expect(result.receipts).toEqual([receipt]);
    expect(result.plan.receipts).toHaveLength(plan.receipts.length + 1);
    expect(result.plan.receipts.at(-1)).toEqual(receipt);
    expect(result.history).toEqual([]);
  });

  it("moves a partial receipt to stock without a receipt record, and adds one when the rest arrives", () => {
    const plan = fresh();
    const partial = applyChanges(plan, [{ type: "lot_received", lotId: "PO-4478", qty: 50, receivedDate: D0 }], D0);
    expect(onHand(partial.plan, "VNL", "CBL-DAC")).toBe(184 + 50);
    expect(lotOf(partial.plan, "PO-4478")).toMatchObject({ qtyOpen: 120 - 50, status: "open" });
    expect(partial.receipts).toEqual([]);
    expect(partial.plan.receipts).toEqual(plan.receipts);

    // The last 70 arrive on D+14, 2 days after the first promised D+12.
    const rest = applyChanges(
      partial.plan,
      [{ type: "lot_received", lotId: "PO-4478", qty: 70, receivedDate: d(14) }],
      d(14),
    );
    expect(onHand(rest.plan, "VNL", "CBL-DAC")).toBe(184 + 120);
    expect(lotOf(rest.plan, "PO-4478")).toMatchObject({ qtyOpen: 0, status: "closed" });
    expect(rest.receipts).toEqual([
      { supplierId: "KETTLE-CREEK", lotRef: "PO-4478", firstPromised: d(12), receivedDate: d(14), daysLate: 2 },
    ]);
  });

  it("creates the stock row when the partner has none of the part", () => {
    const base = fresh();
    const plan: Plan = { ...base, stock: base.stock.filter((s) => !(s.partnerId === "VNL" && s.partId === "SW-TOR")) };
    const result = applyChanges(plan, [{ type: "lot_received", lotId: "PO-4472", qty: 12, receivedDate: D0 }], D0);
    expect(result.plan.stock.filter((s) => s.partnerId === "VNL" && s.partId === "SW-TOR")).toEqual([
      { partnerId: "VNL", partId: "SW-TOR", onHand: 12 },
    ]);
  });

  it("adds a new lot with the PO as its id, or the next row number when the PO is in use", () => {
    const newLot = (po: string, partId = "SRV-C4", partnerId = "RNO", supplierId = "VARNHOLM"): ResolvedChange => ({
      type: "new_lot",
      po,
      partId,
      partnerId,
      supplierId,
      qty: 32,
      date: d(40),
    });
    const expected = {
      kind: "supplier",
      supplierId: "VARNHOLM",
      partId: "SRV-C4",
      partnerId: "RNO",
      qtyOpen: 32,
      date: d(40),
      firstPromised: d(40),
      status: "open",
    };

    const onNewPo = applyChanges(fresh(), [newLot("PO-4500")], D0).plan;
    expect(onNewPo.lots.at(-1)).toEqual({ ...expected, id: "PO-4500", po: "PO-4500" });

    const onExistingPo = applyChanges(fresh(), [newLot("PO-4460")], D0).plan;
    expect(onExistingPo.lots.at(-1)).toEqual({ ...expected, id: "PO-4460.1", po: "PO-4460" });
    expect(lotOf(onExistingPo, "PO-4460")).toMatchObject({ qtyOpen: 96, date: d(24) });

    // After the split, PO-4471's rows are .1 and .2, so a new lot on it is .3.
    const afterEmail = applyChanges(fresh(), [sampleSplit], D0).plan;
    const onSplitPo = applyChanges(afterEmail, [newLot("PO-4471", "OPT-SR8", "VNL", "PRISMLINE")], D0).plan;
    expect(onSplitPo.lots.at(-1)).toMatchObject({ id: "PO-4471.3", po: "PO-4471" });
  });

  it("moves a build's planned start and keeps its site date", () => {
    const result = applyChanges(fresh(), [{ type: "build_start", buildId: "VNL-2072", newDate: d(14) }], D0);
    const build = result.plan.builds.find((b) => b.id === "VNL-2072");
    expect(build).toMatchObject({ plannedStart: d(14), siteDate: d(22) });
  });

  it("sets a build's rack count", () => {
    const result = applyChanges(fresh(), [{ type: "build_racks", buildId: "VNL-2074", racks: 5 }], D0);
    expect(result.plan.builds.find((b) => b.id === "VNL-2074")?.racks).toBe(5);
  });

  it("applies several changes in order", () => {
    const result = applyChanges(
      fresh(),
      [sampleSplit, { type: "lot_date", lotId: "PO-4480", newDate: d(34) }, { type: "build_racks", buildId: "RNO-1041", racks: 3 }],
      D0,
    );
    expect(result.history.map((e) => e.lotId)).toEqual(["PO-4471.1", "PO-4471.2", "PO-4480"]);
    expect(result.plan.builds.find((b) => b.id === "RNO-1041")?.racks).toBe(3);
  });
});

describe("applyChanges: changes that can't be applied", () => {
  const cases: [name: string, changes: ResolvedChange[], index: number, message: RegExp][] = [
    ["an unknown lot", [{ type: "lot_date", lotId: "PO-9999", newDate: d(10) }], 0, /no lot "PO-9999"/],
    ["an unknown build", [{ type: "build_racks", buildId: "VNL-9999", racks: 2 }], 0, /no build "VNL-9999"/],
    [
      "a split that doesn't add up",
      [{ type: "lot_split", lotId: "PO-4471", splits: [{ qty: 72, date: d(16) }, { qty: 40, date: d(30) }] }],
      0,
      /PO-4471 has 120 open, but the split adds up to 112/,
    ],
    [
      "a receipt over the open quantity",
      [{ type: "lot_received", lotId: "PO-4472", qty: 13, receivedDate: D0 }],
      0,
      /PO-4472 has 12 open, but the receipt is for 13/,
    ],
    ["a zero quantity", [{ type: "lot_qty", lotId: "PO-4472", newQty: 0 }], 0, /whole number above zero/],
    ["a fractional rack count", [{ type: "build_racks", buildId: "VNL-2074", racks: 1.5 }], 0, /whole number above zero/],
    ["a negative received quantity", [{ type: "lot_received", lotId: "PO-4472", qty: -1, receivedDate: D0 }], 0, /above zero/],
    ["an invalid date", [{ type: "lot_date", lotId: "PO-4480", newDate: "2026-02-30" }], 0, /not a real date/],
    [
      "the same lot twice",
      [{ type: "lot_date", lotId: "PO-4471", newDate: d(10) }, sampleSplit],
      1,
      /PO-4471 was already changed/,
    ],
    [
      "a split row changed after its split",
      [sampleSplit, { type: "lot_date", lotId: "PO-4471.1", newDate: d(12) }],
      1,
      /PO-4471.1 was already changed/,
    ],
    [
      "a later change that fails",
      [{ type: "lot_date", lotId: "PO-4480", newDate: d(34) }, { type: "build_start", buildId: "nope", newDate: d(3) }],
      1,
      /no build "nope"/,
    ],
  ];

  for (const [name, changes, index, message] of cases) {
    it(`throws for ${name}`, () => {
      const error = changeError(() => applyChanges(fresh(), changes, D0));
      expect(error.index).toBe(index);
      expect(error.message).toMatch(message);
    });
  }

  it("throws for a lot that is no longer open", () => {
    const closed = applyChanges(fresh(), [{ type: "lot_received", lotId: "PO-4472", qty: 12, receivedDate: D0 }], D0);
    const error = changeError(() =>
      applyChanges(closed.plan, [{ type: "lot_date", lotId: "PO-4472", newDate: d(25) }], D0),
    );
    expect(error.message).toBe("PO-4472 is no longer open.");
  });

  it("leaves the input plan unchanged when a change throws, and works on a copy when none does", () => {
    const plan = deepFreeze(fresh());
    expect(() =>
      applyChanges(
        plan,
        [
          sampleSplit,
          { type: "lot_received", lotId: "PO-4478", qty: 50, receivedDate: D0 },
          { type: "lot_qty", lotId: "PO-4471", newQty: 5 },
        ],
        D0,
      ),
    ).toThrow(ChangeError);
    expect(plan).toEqual(fresh());

    const result = applyChanges(plan, [sampleSplit, { type: "lot_received", lotId: "PO-4478", qty: 50, receivedDate: D0 }], D0);
    expect(plan).toEqual(fresh());
    expect(Object.isFrozen(result.plan.lots)).toBe(false);
    expect(result.plan.partners[0]).not.toBe(plan.partners[0]);
  });
});

describe("applyOption", () => {
  const afterEmail = (): Plan => applyChanges(fresh(), [sampleSplit], D0).plan;
  const transfer56: OptionAction = {
    type: "transfer",
    partId: "OPT-SR8",
    fromPartnerId: "RNO",
    toPartnerId: "VNL",
    qty: 56,
    arrivalDate: d(8),
  };

  it("ships 56 OPT-SR8 from Reno as TR-1, arriving at Venlo on D+8", () => {
    const plan = afterEmail();
    const after = applyOption(plan, transfer56);
    expect(onHand(plan, "RNO", "OPT-SR8")).toBe(152);
    expect(onHand(after, "RNO", "OPT-SR8")).toBe(96);
    expect(onHand(after, "VNL", "OPT-SR8")).toBe(40);
    expect(after.lots.at(-1)).toEqual({
      id: "TR-1",
      po: "TR-1",
      kind: "transfer",
      supplierId: null,
      partId: "OPT-SR8",
      partnerId: "VNL",
      qtyOpen: 56,
      date: d(8),
      firstPromised: d(8),
      status: "open",
    });
    expect(after.lots).toHaveLength(plan.lots.length + 1);

    const { builds } = calculate(after, D0);
    expect(builds["VNL-2072"].status).toBe("Clear");
    expect(builds["VNL-2071"].views.promised.daysLate).toBe(1);

    // The next transfer is TR-2.
    const again = applyOption(after, { ...transfer56, qty: 10 });
    expect(again.lots.at(-1)).toMatchObject({ id: "TR-2", po: "TR-2", qtyOpen: 10 });
    expect(onHand(again, "RNO", "OPT-SR8")).toBe(86);
  });

  it("closes a received transfer lot without adding a supplier receipt", () => {
    const shipped = applyOption(afterEmail(), transfer56);
    const result = applyChanges(shipped, [{ type: "lot_received", lotId: "TR-1", qty: 56, receivedDate: d(8) }], d(8));
    expect(lotOf(result.plan, "TR-1")).toMatchObject({ qtyOpen: 0, status: "closed" });
    expect(onHand(result.plan, "VNL", "OPT-SR8")).toBe(96);
    expect(result.receipts).toEqual([]);
    expect(result.plan.receipts).toEqual(shipped.receipts);
  });

  it("sets first-in-line ranks for the partner and part, replacing the old ones", () => {
    const base = afterEmail();
    const plan: Plan = {
      ...base,
      firstInLine: [
        { partnerId: "VNL", partId: "OPT-SR8", buildId: "VNL-2073", rank: 1 },
        { partnerId: "RNO", partId: "PDU-3P", buildId: "RNO-1044", rank: 1 },
      ],
    };
    const after = applyOption(plan, {
      type: "first_in_line",
      partnerId: "VNL",
      partId: "OPT-SR8",
      order: ["VNL-2072", "VNL-2071"],
    });
    expect(after.firstInLine).toEqual([
      { partnerId: "RNO", partId: "PDU-3P", buildId: "RNO-1044", rank: 1 },
      { partnerId: "VNL", partId: "OPT-SR8", buildId: "VNL-2072", rank: 1 },
      { partnerId: "VNL", partId: "OPT-SR8", buildId: "VNL-2071", rank: 2 },
    ]);
  });

  it("puts VNL-2072 first in line for OPT-SR8 and leaves the other Venlo builds as they were", () => {
    const after = applyOption(afterEmail(), {
      type: "first_in_line",
      partnerId: "VNL",
      partId: "OPT-SR8",
      order: ["VNL-2072"],
    });
    const { builds } = calculate(after, D0);
    expect(builds["VNL-2072"].views.promised.daysLate).toBe(0);
    expect(builds["VNL-2071"].views.promised.daysLate).toBe(9);
    expect(builds["VNL-2073"].views.promised.daysLate).toBe(2);
  });

  const failures: [name: string, action: OptionAction, message: RegExp][] = [
    ["a transfer over the stock on hand", { ...transfer56, qty: 153 }, /RNO has 152 OPT-SR8 on hand, fewer than the 153/],
    ["a transfer to the same partner", { ...transfer56, toPartnerId: "RNO" }, /two different partners/],
    ["a transfer of an unknown part", { ...transfer56, partId: "OPT-XX" }, /no part "OPT-XX"/],
    ["a transfer with no quantity", { ...transfer56, qty: 0 }, /whole number above zero/],
    [
      "a first-in-line build at another partner",
      { type: "first_in_line", partnerId: "VNL", partId: "OPT-SR8", order: ["RNO-1041"] },
      /RNO-1041 is built at RNO, not VNL/,
    ],
    [
      "a first-in-line build listed twice",
      { type: "first_in_line", partnerId: "VNL", partId: "OPT-SR8", order: ["VNL-2072", "VNL-2072"] },
      /listed twice/,
    ],
    [
      "an empty first-in-line order",
      { type: "first_in_line", partnerId: "VNL", partId: "OPT-SR8", order: [] },
      /at least one build/,
    ],
  ];

  for (const [name, action, message] of failures) {
    it(`throws for ${name} and leaves the plan unchanged`, () => {
      const plan = deepFreeze(afterEmail());
      const error = changeError(() => applyOption(plan, action));
      expect(error.index).toBe(0);
      expect(error.message).toMatch(message);
      expect(plan).toEqual(afterEmail());
    });
  }
});
