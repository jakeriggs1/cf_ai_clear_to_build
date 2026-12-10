import { describe, expect, it } from "vitest";
import { calculate, claimOrder, supplyEvents } from "../../src/engine/calculate";
import { addDays } from "../../src/engine/dates";
import type { Build, IsoDate, Plan, Receipt, Stock, SupplierLot, TransferLot } from "../../src/engine/types";

// Small hand-checked plans at one partner, Basalt Integration in Reno, with 2 kit days. Every date is a day offset
// from the as-of date. The broader examples and the property tests are in their own files.

const AS_OF = "2026-12-09";
const d = (n: number): IsoDate => addDays(AS_OF, n);

function makePlan(overrides: Partial<Plan> = {}): Plan {
  return {
    partners: [{ id: "RNO", name: "Basalt Integration", city: "Reno", kitDays: 2 }],
    lanes: [],
    suppliers: [
      { id: "PRS", name: "Prismline Optics" },
      { id: "KES", name: "Kestrand Power" },
    ],
    parts: [
      { id: "OPT-SR8", description: "400G SR8 optical transceiver", supplierId: "PRS" },
      { id: "PDU-3P", description: "Three-phase rack PDU", supplierId: "KES" },
    ],
    rackTypes: [
      { id: "OPT-ONLY", name: "Test rack", bom: [{ partId: "OPT-SR8", qtyPerRack: 8 }] },
      {
        id: "OPT-PDU",
        name: "Test rack with PDUs",
        bom: [
          { partId: "OPT-SR8", qtyPerRack: 8 },
          { partId: "PDU-3P", qtyPerRack: 2 },
        ],
      },
    ],
    builds: [],
    stock: [],
    lots: [],
    receipts: [],
    firstInLine: [],
    ...overrides,
  };
}

// One rack of 8 optics, starting D+10 (need date D+8), due at the site D+20.
function build(id: string, overrides: Partial<Build> = {}): Build {
  return {
    id,
    partnerId: "RNO",
    rackTypeId: "OPT-ONLY",
    racks: 1,
    plannedStart: d(10),
    destSite: "LAX-H3",
    siteDate: d(20),
    priority: 2,
    label: "Growth",
    ...overrides,
  };
}

function stock(partId: string, onHand: number): Stock {
  return { partnerId: "RNO", partId, onHand };
}

function lot(id: string, partId: string, qty: number, date: IsoDate, overrides: Partial<SupplierLot> = {}): SupplierLot {
  return {
    id,
    po: id,
    kind: "supplier",
    supplierId: partId === "PDU-3P" ? "KES" : "PRS",
    partId,
    partnerId: "RNO",
    qtyOpen: qty,
    date,
    firstPromised: date,
    status: "open",
    ...overrides,
  };
}

function transfer(id: string, partId: string, qty: number, date: IsoDate): TransferLot {
  const fields = { partId, partnerId: "RNO", qtyOpen: qty, date, firstPromised: date, status: "open" as const };
  return { id, po: id, kind: "transfer", supplierId: null, ...fields };
}

// Kestrand's last 4 receipts were 4, 5, 5 and 6 days late, so its likely delay is 5 days.
const kestrandReceipts: Receipt[] = [4, 5, 5, 6].map((late, i) => ({
  supplierId: "KES",
  lotRef: `KES-H${i + 1}`,
  firstPromised: d(-40 + 7 * i - late),
  receivedDate: d(-40 + 7 * i),
  daysLate: late,
}));

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

describe("calculate", () => {
  it("covers a build from stock on hand", () => {
    const plan = makePlan({ builds: [build("RNO-1041", { racks: 2 })], stock: [stock("OPT-SR8", 20)] });
    const result = calculate(plan, AS_OF);

    expect(result.asOf).toBe(AS_OF);
    const b = result.builds["RNO-1041"];
    expect(b.buildId).toBe("RNO-1041");
    expect(b.status).toBe("Clear");
    expect(b.views.promised).toEqual({
      earliestStart: d(10),
      daysLate: 0,
      projectedSiteDate: d(20),
      gatingPart: "OPT-SR8",
      parts: {
        "OPT-SR8": {
          required: 16,
          needDate: d(8),
          coveredDate: AS_OF,
          coveringSource: { kind: "stock" },
          pastDueLots: [],
        },
      },
    });
    expect(b.views.likely).toEqual(b.views.promised);
  });

  it("makes a build late when its lot lands after the need date", () => {
    // The build needs 8 optics by D+8. They land D+12, so with 2 kit days it can start D+14: 4 days late.
    const plan = makePlan({
      builds: [build("RNO-1041")],
      stock: [stock("OPT-SR8", 0)],
      lots: [lot("PO-4475", "OPT-SR8", 8, d(12))],
    });
    const b = calculate(plan, AS_OF).builds["RNO-1041"];

    expect(b.status).toBe("Short");
    expect(b.views.promised).toEqual({
      earliestStart: d(14),
      daysLate: 4,
      projectedSiteDate: d(24),
      gatingPart: "OPT-SR8",
      parts: {
        "OPT-SR8": {
          required: 8,
          needDate: d(8),
          coveredDate: d(12),
          coveringSource: { kind: "lot", lotId: "PO-4475", po: "PO-4475" },
          pastDueLots: [],
        },
      },
    });
    // A stock row of zero adds no arrival.
    expect(supplyEvents(plan, AS_OF, "RNO", "OPT-SR8", "promised").events).toHaveLength(1);
  });

  it("lets builds claim shared supply in claim order", () => {
    // 16 optics on hand and 16 more on D+15. RNO-1042 needs 8 by D+10. RNO-1041 needs 16 by D+14.
    const builds = [
      build("RNO-1041", { racks: 2, plannedStart: d(16), priority: 1 }),
      build("RNO-1042", { plannedStart: d(12), priority: 3 }),
    ];
    const shared = { builds, stock: [stock("OPT-SR8", 16)], lots: [lot("PO-4475", "OPT-SR8", 16, d(15))] };

    // By need date, RNO-1042 goes first and takes 8 from stock. RNO-1041 brings the running total to 24, which the
    // lot reaches on D+15, so it starts D+17: 1 day late.
    const byNeedDate = makePlan(shared);
    expect(claimOrder(byNeedDate, "RNO", "OPT-SR8")).toEqual([
      { buildId: "RNO-1042", required: 8, needDate: d(10), priority: 3, rank: null },
      { buildId: "RNO-1041", required: 16, needDate: d(14), priority: 1, rank: null },
    ]);
    let result = calculate(byNeedDate, AS_OF);
    expect(result.builds["RNO-1042"].views.promised.parts["OPT-SR8"].coveredDate).toBe(AS_OF);
    expect(result.builds["RNO-1042"].views.promised.daysLate).toBe(0);
    expect(result.builds["RNO-1041"].views.promised.parts["OPT-SR8"]).toMatchObject({
      coveredDate: d(15),
      coveringSource: { kind: "lot", lotId: "PO-4475", po: "PO-4475" },
    });
    expect(result.builds["RNO-1041"].views.promised.earliestStart).toBe(d(17));
    expect(result.builds["RNO-1041"].views.promised.daysLate).toBe(1);

    // First in line for RNO-1041: it takes all 16 on hand, and RNO-1042 waits for the lot and starts D+17: 5 days late.
    const ranked = makePlan({
      ...shared,
      firstInLine: [{ partnerId: "RNO", partId: "OPT-SR8", buildId: "RNO-1041", rank: 1 }],
    });
    expect(claimOrder(ranked, "RNO", "OPT-SR8").map((c) => [c.buildId, c.rank])).toEqual([
      ["RNO-1041", 1],
      ["RNO-1042", null],
    ]);
    result = calculate(ranked, AS_OF);
    expect(result.builds["RNO-1041"].views.promised.parts["OPT-SR8"].coveredDate).toBe(AS_OF);
    expect(result.builds["RNO-1041"].status).toBe("Clear");
    expect(result.builds["RNO-1042"].views.promised.parts["OPT-SR8"].coveredDate).toBe(d(15));
    expect(result.builds["RNO-1042"].views.promised.daysLate).toBe(5);
    expect(result.builds["RNO-1042"].status).toBe("Short");
  });

  it("marks a part with no supply, which gates the build over any dated part", () => {
    // The build needs 2 PDUs and only 1 will ever be there. Its optics are covered D+30, but the PDUs gate it.
    const plan = makePlan({
      builds: [build("RNO-1043", { rackTypeId: "OPT-PDU" })],
      stock: [stock("PDU-3P", 1)],
      lots: [lot("PO-4475", "OPT-SR8", 8, d(30))],
    });
    const b = calculate(plan, AS_OF).builds["RNO-1043"];

    expect(b.status).toBe("Short");
    for (const view of [b.views.promised, b.views.likely]) {
      expect(view.earliestStart).toBeNull();
      expect(view.daysLate).toBeNull();
      expect(view.projectedSiteDate).toBeNull();
      expect(view.gatingPart).toBe("PDU-3P");
      expect(view.parts["PDU-3P"]).toEqual({
        required: 2,
        needDate: d(8),
        coveredDate: null,
        coveringSource: null,
        pastDueLots: [],
      });
      expect(view.parts["OPT-SR8"].coveredDate).toBe(d(30));
    }
  });

  it("treats a past-due lot as arriving on the as-of date", () => {
    // PO-4475 should have landed 3 days ago. The closed lot and the open lot with nothing left are not supply.
    const plan = makePlan({
      builds: [build("RNO-1041")],
      lots: [
        lot("PO-4475", "OPT-SR8", 8, d(-3)),
        lot("PO-4470", "OPT-SR8", 50, d(-5), { status: "closed" }),
        lot("PO-4471", "OPT-SR8", 0, d(-4)),
      ],
    });

    expect(supplyEvents(plan, AS_OF, "RNO", "OPT-SR8", "promised")).toEqual({
      events: [
        { date: AS_OF, qty: 8, cumulative: 8, source: { kind: "lot", lotId: "PO-4475", po: "PO-4475" } },
      ],
      pastDueLots: ["PO-4475"],
    });
    const b = calculate(plan, AS_OF).builds["RNO-1041"];
    expect(b.status).toBe("Clear");
    expect(b.views.promised.earliestStart).toBe(d(10));
    expect(b.views.promised.parts["OPT-SR8"]).toEqual({
      required: 8,
      needDate: d(8),
      coveredDate: AS_OF,
      coveringSource: { kind: "lot", lotId: "PO-4475", po: "PO-4475" },
      pastDueLots: ["PO-4475"],
    });
  });

  it("makes a build At risk when only the likely view is late", () => {
    // The PDUs are promised D+10, in time for the D+12 need date. Kestrand runs 5 days late, so they likely land
    // D+15 and the build likely starts D+17: 3 days late.
    const plan = makePlan({
      builds: [build("RNO-1044", { rackTypeId: "OPT-PDU", plannedStart: d(14), siteDate: d(24) })],
      stock: [stock("OPT-SR8", 8)],
      lots: [lot("PO-4480", "PDU-3P", 2, d(10))],
      receipts: kestrandReceipts,
    });
    const b = calculate(plan, AS_OF).builds["RNO-1044"];

    expect(b.status).toBe("AtRisk");
    expect(b.views.promised).toMatchObject({
      earliestStart: d(14),
      daysLate: 0,
      projectedSiteDate: d(24),
      gatingPart: "PDU-3P",
    });
    expect(b.views.promised.parts["PDU-3P"].coveredDate).toBe(d(10));
    expect(b.views.likely).toMatchObject({
      earliestStart: d(17),
      daysLate: 3,
      projectedSiteDate: d(27),
      gatingPart: "PDU-3P",
    });
    expect(b.views.likely.parts["PDU-3P"]).toMatchObject({
      coveredDate: d(15),
      coveringSource: { kind: "lot", lotId: "PO-4480", po: "PO-4480" },
    });
  });

  it("keeps a transfer lot on its own date in the likely view", () => {
    const plan = makePlan({
      builds: [build("RNO-1044", { rackTypeId: "OPT-PDU", plannedStart: d(14) })],
      stock: [stock("OPT-SR8", 8)],
      lots: [transfer("TR-1", "PDU-3P", 2, d(10))],
      receipts: kestrandReceipts,
    });
    const b = calculate(plan, AS_OF).builds["RNO-1044"];

    expect(b.status).toBe("Clear");
    expect(b.views.likely.parts["PDU-3P"].coveredDate).toBe(d(10));
  });

  it("works out the likely date before the past-due rule", () => {
    // PO-4480 was promised 3 days ago, so it is past due on promised dates. With Kestrand's 5-day delay it is likely
    // on D+2, which is not past due.
    const plan = makePlan({
      builds: [build("RNO-1044", { rackTypeId: "OPT-PDU" })],
      stock: [stock("OPT-SR8", 8)],
      lots: [lot("PO-4480", "PDU-3P", 2, d(-3))],
      receipts: kestrandReceipts,
    });
    const b = calculate(plan, AS_OF).builds["RNO-1044"];

    expect(b.views.promised.parts["PDU-3P"]).toMatchObject({ coveredDate: AS_OF, pastDueLots: ["PO-4480"] });
    expect(b.views.likely.parts["PDU-3P"]).toMatchObject({ coveredDate: d(2), pastDueLots: [] });
  });

  it("handles zero racks, unlisted parts and frozen input without changing the plan", () => {
    const plan = deepFreeze(
      makePlan({
        rackTypes: [
          { id: "OPT-ONLY", name: "Test rack", bom: [{ partId: "OPT-SR8", qtyPerRack: 8 }] },
          { id: "CABLED", name: "Rack with an unlisted part", bom: [{ partId: "CBL-TEST", qtyPerRack: 4 }] },
        ],
        builds: [build("RNO-1041", { racks: 0 }), build("RNO-1042", { rackTypeId: "CABLED" })],
        stock: [stock("CBL-TEST", 4)],
      }),
    );
    const before = JSON.stringify(plan);
    const result = calculate(plan, AS_OF);
    expect(JSON.stringify(plan)).toBe(before);

    // Zero racks need nothing, so the build starts on its planned start.
    const empty = result.builds["RNO-1041"];
    expect(empty.status).toBe("Clear");
    expect(empty.views.promised).toEqual({
      earliestStart: d(10),
      daysLate: 0,
      projectedSiteDate: d(20),
      gatingPart: "",
      parts: {},
    });

    // A part that isn't in the parts list is still netted by its id.
    const cabled = result.builds["RNO-1042"];
    expect(cabled.status).toBe("Clear");
    expect(cabled.views.promised.gatingPart).toBe("CBL-TEST");
    expect(cabled.views.promised.parts["CBL-TEST"].coveredDate).toBe(AS_OF);

    expect(() => calculate(plan, "2026-02-30")).toThrow();
  });
});
