import { describe, expect, it } from "vitest";
import type { ChangeInput } from "../../src/engine/changes";
import { addDays } from "../../src/engine/dates";
import type { Plan } from "../../src/engine/types";
import { coerceNumbers, matchPartners, resolveLot, validateChanges } from "../../src/engine/validate";
import { buildSample } from "../../src/sample/sample";

const D0 = "2026-12-09";
const d = (n: number) => addDays(D0, n);
const { plan } = buildSample(D0);

// The sample plan after the sample email's split: PO-4471 is two open rows.
function withPo4471Split(p: Plan): Plan {
  return {
    ...p,
    lots: p.lots.flatMap((l) =>
      l.id === "PO-4471"
        ? [
            { ...l, id: "PO-4471.1", qtyOpen: 72, date: d(16) },
            { ...l, id: "PO-4471.2", qtyOpen: 48, date: d(30) },
          ]
        : [l],
    ),
  };
}

// The sample plan with PO-4460 fully received.
function withPo4460Closed(p: Plan): Plan {
  return {
    ...p,
    lots: p.lots.map((l) => (l.id === "PO-4460" ? { ...l, qtyOpen: 0, status: "closed" as const } : l)),
  };
}

const sampleSplit: ChangeInput = {
  type: "lot_split",
  lot: { po: "PO-4471", part: "OPT-SR8", partner: "Lowmoor Systems (Venlo)", current_date: d(6) },
  splits: [
    { qty: 72, date: d(16) },
    { qty: 48, date: d(30) },
  ],
};

function check(changes: unknown[], p: Plan = plan) {
  return validateChanges(p, D0, changes as ChangeInput[]);
}

function codes(changes: unknown[], p: Plan = plan): string[] {
  return check(changes, p).checks.map((c) => c.code);
}

describe("validateChanges on the sample updates", () => {
  it("passes the sample email's split of PO-4471 and resolves it to PO-4471", () => {
    const result = check([sampleSplit]);
    expect(result).toEqual({
      ok: true,
      checks: [],
      resolved: [
        {
          type: "lot_split",
          lotId: "PO-4471",
          splits: [
            { qty: 72, date: "2026-12-25" },
            { qty: 48, date: "2027-01-08" },
          ],
        },
      ],
    });
  });

  it("passes the split when the lot is named by its PO alone", () => {
    const result = check([{ ...sampleSplit, lot: { po: "PO-4471" } }]);
    expect(result.ok).toBe(true);
    expect(result.resolved[0]).toMatchObject({ type: "lot_split", lotId: "PO-4471" });
  });

  it("passes Kestrand's PO-4480 date change", () => {
    const result = check([{ type: "lot_date", lot: { po: "PO-4480" }, new_date: d(34) }]);
    expect(result).toEqual({
      ok: true,
      checks: [],
      resolved: [{ type: "lot_date", lotId: "PO-4480", newDate: "2027-01-12" }],
    });
  });

  it("does not change the plan", () => {
    const before = structuredClone(plan);
    check([sampleSplit, { type: "lot_received", lot: { po: "PO-4478" }, qty: 40, date: d(0) }]);
    expect(plan).toEqual(before);
  });
});

describe("validateChanges resolves every change type", () => {
  it("resolves ids to the plan's own spelling", () => {
    const result = check([
      { type: "lot_qty", lot: { po: "po-4472" }, new_qty: 10 },
      { type: "lot_received", lot: { po: "PO-4478", partner: "venlo" }, qty: 120, date: d(-1) },
      { type: "new_lot", po: "po-4471", part: "opt-sr8", partner: "Venlo", qty: 24, date: d(20) },
      { type: "build_start", build: "vnl-2072", new_date: d(14) },
      { type: "build_racks", build: " RNO-1041 ", racks: 5 },
    ]);
    expect(result.checks).toEqual([]);
    expect(result.resolved).toEqual([
      { type: "lot_qty", lotId: "PO-4472", newQty: 10 },
      { type: "lot_received", lotId: "PO-4478", qty: 120, receivedDate: d(-1) },
      {
        type: "new_lot",
        po: "PO-4471",
        partId: "OPT-SR8",
        partnerId: "VNL",
        supplierId: "PRISMLINE",
        qty: 24,
        date: d(20),
      },
      { type: "build_start", buildId: "VNL-2072", newDate: d(14) },
      { type: "build_racks", buildId: "RNO-1041", racks: 5 },
    ]);
  });

  it("accepts a new lot on a PO that isn't in the plan yet, with the part's supplier", () => {
    const result = check([{ type: "new_lot", po: "PO-4495", part: "PDU-3P", partner: "RNO", qty: 12, date: d(25) }]);
    expect(result.ok).toBe(true);
    expect(result.resolved[0]).toEqual({
      type: "new_lot",
      po: "PO-4495",
      partId: "PDU-3P",
      partnerId: "RNO",
      supplierId: "KESTRAND",
      qty: 12,
      date: d(25),
    });
  });

  it("accepts dates exactly 365 days away and a receipt dated today", () => {
    expect(codes([{ type: "lot_date", lot: { po: "PO-4480" }, new_date: d(365) }])).toEqual([]);
    expect(codes([{ type: "build_start", build: "VNL-2074", new_date: d(-365) }])).toEqual([]);
    expect(codes([{ type: "lot_received", lot: { po: "PO-4478" }, qty: 1, date: d(0) }])).toEqual([]);
  });
});

describe("validateChanges names each failed check", () => {
  it("UNKNOWN_ID for a PO, part, partner or build that isn't in the plan", () => {
    const result = check([
      { type: "lot_date", lot: { po: "PO-9999" }, new_date: d(10) },
      { type: "lot_date", lot: { po: "PO-4471", part: "OPT-SR9" }, new_date: d(10) },
      { type: "lot_date", lot: { po: "PO-4471", partner: "Acme Assembly" }, new_date: d(10) },
      { type: "build_racks", build: "VNL-9999", racks: 2 },
      { type: "new_lot", po: "PO-4495", part: "XYZ-1", partner: "Acme Assembly", qty: 5, date: d(10) },
    ]);
    expect(result.ok).toBe(false);
    expect(result.checks.map((c) => [c.index, c.code, c.field])).toEqual([
      [0, "UNKNOWN_ID", "lot.po"],
      [1, "UNKNOWN_ID", "lot.part"],
      [2, "UNKNOWN_ID", "lot.partner"],
      [3, "UNKNOWN_ID", "build"],
      [4, "UNKNOWN_ID", "part"],
      [4, "UNKNOWN_ID", "partner"],
    ]);
    expect(result.checks[0].message).toBe('There is no PO "PO-9999" in the plan.');
    expect(result.resolved).toEqual([null, null, null, null, null]);
  });

  it("AMBIGUOUS_LOT when a PO alone names two split rows, listing both", () => {
    const result = check([{ type: "lot_date", lot: { po: "PO-4471" }, new_date: d(20) }], withPo4471Split(plan));
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({ index: 0, code: "AMBIGUOUS_LOT", field: "lot" });
    expect(result.checks[0].message).toBe(
      "PO-4471 matches 2 open lots: PO-4471.1 (72 due 2026-12-25), PO-4471.2 (48 due 2027-01-08). " +
        "Name the lot id or its current date.",
    );
  });

  it("passes the same change once the split row is narrowed by its date", () => {
    const result = check(
      [{ type: "lot_date", lot: { po: "PO-4471", current_date: d(30) }, new_date: d(33) }],
      withPo4471Split(plan),
    );
    expect(result.ok).toBe(true);
    expect(result.resolved[0]).toEqual({ type: "lot_date", lotId: "PO-4471.2", newDate: d(33) });
  });

  it("NO_OPEN_LOT when the PO exists but no open lot matches", () => {
    expect(check([{ type: "lot_qty", lot: { po: "PO-4471", part: "SRV-C4" }, new_qty: 5 }]).checks).toEqual([
      { index: 0, code: "NO_OPEN_LOT", field: "lot", message: "No open lot on PO-4471 matches part SRV-C4." },
    ]);
    expect(check([{ type: "lot_qty", lot: { po: "PO-4460" }, new_qty: 5 }], withPo4460Closed(plan)).checks).toEqual(
      [{ index: 0, code: "NO_OPEN_LOT", field: "lot", message: "PO-4460 has no open lot." }],
    );
  });

  it("QTY_NOT_POSITIVE_INT for zero, negative and fractional quantities", () => {
    const result = check([
      { type: "lot_qty", lot: { po: "PO-4472" }, new_qty: 0 },
      { type: "build_racks", build: "VNL-2072", racks: -2 },
      { type: "lot_received", lot: { po: "PO-4478" }, qty: 1.5, date: d(0) },
      { type: "new_lot", po: "PO-4495", part: "PDU-3P", partner: "RNO", qty: "twelve", date: d(25) },
    ]);
    expect(result.checks.map((c) => [c.index, c.code, c.field])).toEqual([
      [0, "QTY_NOT_POSITIVE_INT", "new_qty"],
      [1, "QTY_NOT_POSITIVE_INT", "racks"],
      [2, "QTY_NOT_POSITIVE_INT", "qty"],
      [3, "QTY_NOT_POSITIVE_INT", "qty"],
    ]);
    expect(result.checks[0].message).toBe("The new quantity must be a whole number above zero, not 0.");
    expect(result.checks[3].message).toBe('The quantity must be a whole number above zero, not "twelve".');
  });

  it("BAD_DATE for a date that isn't a real YYYY-MM-DD date", () => {
    const result = check([
      { type: "lot_date", lot: { po: "PO-4480" }, new_date: "2027-02-30" },
      { type: "build_start", build: "VNL-2072", new_date: "Dec 25" },
      { type: "lot_date", lot: { po: "PO-4480", current_date: "2027-1-5" }, new_date: d(30) },
    ]);
    expect(result.checks.map((c) => [c.index, c.code, c.field])).toEqual([
      [0, "BAD_DATE", "new_date"],
      [1, "BAD_DATE", "new_date"],
      [2, "BAD_DATE", "lot.current_date"],
    ]);
    expect(result.checks[0].message).toBe('The new date "2027-02-30" is not a real date in YYYY-MM-DD form.');
  });

  it("DATE_OUT_OF_RANGE for a date over 365 days away, and for a receipt in the future", () => {
    const result = check([
      { type: "lot_date", lot: { po: "PO-4480" }, new_date: d(366) },
      { type: "build_start", build: "VNL-2072", new_date: d(-366) },
      { type: "lot_received", lot: { po: "PO-4478" }, qty: 40, date: d(1) },
    ]);
    expect(result.checks.map((c) => [c.index, c.code, c.field])).toEqual([
      [0, "DATE_OUT_OF_RANGE", "new_date"],
      [1, "DATE_OUT_OF_RANGE", "new_date"],
      [2, "DATE_OUT_OF_RANGE", "date"],
    ]);
    expect(result.checks[0].message).toBe(
      "The new date 2027-12-10 is more than 365 days from the plan date, 2026-12-09.",
    );
    expect(result.checks[2].message).toBe(
      "The received date 2026-12-10 is after the plan date, 2026-12-09, so it hasn't happened yet.",
    );
  });

  it("SPLIT_SUM when the deliveries don't add up to the open quantity", () => {
    const result = check([
      {
        ...sampleSplit,
        splits: [
          { qty: 72, date: d(16) },
          { qty: 38, date: d(30) },
        ],
      },
    ]);
    expect(result.checks).toEqual([
      {
        index: 0,
        code: "SPLIT_SUM",
        field: "splits",
        message: "PO-4471 has 120 open, but the split adds up to 110.",
      },
    ]);
  });

  it("SPLIT_SUM when a split has fewer than 2 or more than 4 deliveries", () => {
    expect(codes([{ ...sampleSplit, splits: [{ qty: 120, date: d(16) }] }])).toEqual(["SPLIT_SUM"]);
    const five = [24, 24, 24, 24, 24].map((qty, i) => ({ qty, date: d(10 + i) }));
    expect(codes([{ ...sampleSplit, splits: five }])).toEqual(["SPLIT_SUM"]);
  });

  it("reports only the bad quantity when one split quantity is invalid", () => {
    const result = check([
      {
        ...sampleSplit,
        splits: [
          { qty: 72, date: d(16) },
          { qty: 0, date: d(30) },
        ],
      },
    ]);
    expect(result.checks.map((c) => [c.code, c.field])).toEqual([["QTY_NOT_POSITIVE_INT", "splits[1].qty"]]);
  });

  it("RECEIVED_OVER_OPEN when more is received than is open", () => {
    expect(check([{ type: "lot_received", lot: { po: "PO-4478" }, qty: 130, date: d(0) }]).checks).toEqual([
      {
        index: 0,
        code: "RECEIVED_OVER_OPEN",
        field: "qty",
        message: "PO-4478 has 120 open, but the receipt is for 130.",
      },
    ]);
  });

  it("MISSING_FIELD naming each field a type needs", () => {
    const result = check([
      { type: "lot_date", lot: { po: "PO-4480" } },
      { type: "lot_split", lot: { po: "PO-4471" } },
      { type: "lot_received", qty: 5, date: d(0) },
      { type: "new_lot", po: "PO-4495", part: "PDU-3P", qty: 12, date: d(25) },
      { type: "build_racks", build: "", racks: 3 },
    ]);
    expect(result.checks.map((c) => [c.index, c.code, c.field])).toEqual([
      [0, "MISSING_FIELD", "new_date"],
      [1, "MISSING_FIELD", "splits"],
      [2, "MISSING_FIELD", "lot"],
      [3, "MISSING_FIELD", "partner"],
      [4, "MISSING_FIELD", "build"],
    ]);
    expect(result.checks[0].message).toBe("A lot date change needs a new date.");
  });

  it("reports every failed check of one change, not just the first", () => {
    const result = check([{ type: "lot_received", lot: { po: "PO-9999" }, qty: 0, date: "2026-13-01" }]);
    expect(result.checks.map((c) => [c.code, c.field])).toEqual([
      ["UNKNOWN_ID", "lot.po"],
      ["QTY_NOT_POSITIVE_INT", "qty"],
      ["BAD_DATE", "date"],
    ]);
  });

  it("a type outside the seven fails on its type", () => {
    expect(check([{ type: "delete_build", build: "VNL-2071" }]).checks).toEqual([
      {
        index: 0,
        code: "MISSING_FIELD",
        field: "type",
        message: '"delete_build" is not a change type the App can apply.',
      },
    ]);
  });

  it("TOO_MANY_CHANGES for a sixth change, which is not resolved", () => {
    const six: ChangeInput[] = [1, 2, 3, 4, 5, 6].map((racks) => ({ type: "build_racks", build: "VNL-2072", racks }));
    const result = validateChanges(plan, D0, six);
    expect(result.ok).toBe(false);
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({ index: 5, code: "TOO_MANY_CHANGES" });
    expect(result.checks[0].field).toBeUndefined();
    expect(result.resolved).toHaveLength(6);
    expect(result.resolved.slice(0, 5).every((r) => r !== null)).toBe(true);
    expect(result.resolved[5]).toBeNull();
  });
});

describe("resolveLot", () => {
  const split = withPo4471Split(plan);

  it("returns many, with every matching id sorted, when a PO has two open rows", () => {
    expect(resolveLot(split, { po: "PO-4471" })).toEqual({ kind: "many", lotIds: ["PO-4471.1", "PO-4471.2"] });
  });

  it("returns one when the date, or the row id, narrows the match", () => {
    expect(resolveLot(split, { po: "PO-4471", current_date: d(16) })).toEqual({ kind: "one", lotId: "PO-4471.1" });
    expect(resolveLot(split, { po: "po-4471.2" })).toEqual({ kind: "one", lotId: "PO-4471.2" });
  });

  it("matches the PO, part and partner without regard to case", () => {
    for (const partner of ["VNL", "vnl", "Venlo", "lowmoor systems", "Lowmoor", "Lowmoor Systems (Venlo)"]) {
      expect(resolveLot(plan, { po: "po-4471", part: "opt-sr8", partner })).toEqual({
        kind: "one",
        lotId: "PO-4471",
      });
    }
  });

  it("returns none when a filter excludes the lot, or the lot is closed", () => {
    expect(resolveLot(plan, { po: "PO-4471", partner: "Basalt Integration" })).toEqual({ kind: "none" });
    expect(resolveLot(plan, { po: "PO-4471", current_date: d(7) })).toEqual({ kind: "none" });
    expect(resolveLot(withPo4460Closed(plan), { po: "PO-4460" })).toEqual({ kind: "none" });
    expect(resolveLot(plan, { po: "PO-9999" })).toEqual({ kind: "none" });
  });
});

describe("matchPartners", () => {
  it("matches an id, name or city, or text that contains one", () => {
    expect(matchPartners(plan, "RNO")).toEqual(["RNO"]);
    expect(matchPartners(plan, "Basalt Integration, Reno")).toEqual(["RNO"]);
    expect(matchPartners(plan, "  lowmoor   SYSTEMS ")).toEqual(["VNL"]);
    expect(matchPartners(plan, "Reno or Venlo")).toEqual(["RNO", "VNL"]);
    expect(matchPartners(plan, "Systems")).toEqual([]);
    expect(matchPartners(plan, "")).toEqual([]);
  });
});

describe("coerceNumbers", () => {
  it("turns number strings in qty, new_qty, racks and split quantities into numbers", () => {
    const raw = {
      kind: "update",
      changes: [
        {
          type: "lot_split",
          lot: { po: "PO-4471", current_date: "2026-12-15" },
          splits: [
            { qty: "72", date: "2026-12-25" },
            { qty: " 48 ", date: "2027-01-08" },
          ],
        },
        { type: "lot_qty", lot: { po: "4472" }, new_qty: "1,200" },
        { type: "build_racks", build: "VNL-2072", racks: "3" },
        { type: "lot_received", lot: { po: "PO-4478" }, qty: "40.0", date: "2026-12-09" },
      ],
    };
    const frozen = structuredClone(raw);
    expect(coerceNumbers(raw)).toEqual({
      kind: "update",
      changes: [
        {
          type: "lot_split",
          lot: { po: "PO-4471", current_date: "2026-12-15" },
          splits: [
            { qty: 72, date: "2026-12-25" },
            { qty: 48, date: "2027-01-08" },
          ],
        },
        { type: "lot_qty", lot: { po: "4472" }, new_qty: 1200 },
        { type: "build_racks", build: "VNL-2072", racks: 3 },
        { type: "lot_received", lot: { po: "PO-4478" }, qty: 40, date: "2026-12-09" },
      ],
    });
    // The input is not changed.
    expect(raw).toEqual(frozen);
  });

  it("leaves strings that aren't plain numbers, and every other field, alone", () => {
    expect(coerceNumbers({ qty: "72 units", new_qty: "", racks: "1,2", po: "4471", date: "20261225" })).toEqual({
      qty: "72 units",
      new_qty: "",
      racks: "1,2",
      po: "4471",
      date: "20261225",
    });
    expect(coerceNumbers("72")).toBe("72");
    expect(coerceNumbers(null)).toBeNull();
  });
});
