import { describe, expect, it } from "vitest";
import { calculate, claimOrder, supplyEvents } from "../../src/engine/calculate";
import { addDays } from "../../src/engine/dates";
import type {
  Build,
  BuildView,
  CalculatedResult,
  FirstInLine,
  IsoDate,
  Plan,
  Stock,
  SupplierLot,
} from "../../src/engine/types";

// Hand-checked example plans for the build calculation, one describe per planning rule. Dates are written as D+n,
// n days after the as-of date D0, and the comment above each case works out the expected numbers by hand.
//
// Every plan has two partners, Basalt Integration in Reno ("RNO") and Lowmoor Systems in Venlo ("VNL"), with 2 kit
// days each unless a case says otherwise, and two rack types:
//   OPT-8: 8 OPT-SR8 per rack.
//   MIX:   2 SW-TOR, 2 PDU-3P and 8 OPT-SR8 per rack. The BOM lists them in that order, the reverse of part id order,
//          so a result that follows the BOM order instead of the part id order shows up.
// No plan here has a supplier record, so every likely date equals its promised date.

const AS_OF = "2027-02-24"; // D0. February 2027 has 28 days, so D+5 is already in March.
const d = (n: number): IsoDate => addDays(AS_OF, n);

const SUPPLIER_OF: Record<string, string> = { "OPT-SR8": "PRS", "PDU-3P": "KES", "SW-TOR": "MRB" };

function makePlan({ kitDays = 2, ...rest }: Partial<Plan> & { kitDays?: number } = {}): Plan {
  return {
    partners: [
      { id: "RNO", name: "Basalt Integration", city: "Reno", kitDays },
      { id: "VNL", name: "Lowmoor Systems", city: "Venlo", kitDays },
    ],
    lanes: [
      { from: "RNO", to: "VNL", days: 8 },
      { from: "VNL", to: "RNO", days: 8 },
    ],
    suppliers: [
      { id: "PRS", name: "Prismline Optics" },
      { id: "KES", name: "Kestrand Power" },
      { id: "MRB", name: "Marrow Bay Networks" },
    ],
    parts: [
      { id: "OPT-SR8", description: "400G SR8 optical transceiver", supplierId: "PRS" },
      { id: "PDU-3P", description: "Three-phase rack PDU", supplierId: "KES" },
      { id: "SW-TOR", description: "Top-of-rack switch, 32 x 400G", supplierId: "MRB" },
    ],
    rackTypes: [
      { id: "OPT-8", name: "Optics test rack", bom: [{ partId: "OPT-SR8", qtyPerRack: 8 }] },
      {
        id: "MIX",
        name: "Mixed test rack",
        bom: [
          { partId: "SW-TOR", qtyPerRack: 2 },
          { partId: "PDU-3P", qtyPerRack: 2 },
          { partId: "OPT-SR8", qtyPerRack: 8 },
        ],
      },
    ],
    builds: [],
    stock: [],
    lots: [],
    receipts: [],
    firstInLine: [],
    ...rest,
  };
}

// One OPT-8 rack at Reno: planned start D+10 (need date D+8 with 2 kit days), due at the site D+20, priority 2.
function build(id: string, overrides: Partial<Build> = {}): Build {
  return {
    id,
    partnerId: "RNO",
    rackTypeId: "OPT-8",
    racks: 1,
    plannedStart: d(10),
    destSite: "LAX-H3",
    siteDate: d(20),
    priority: 2,
    label: "Growth",
    ...overrides,
  };
}

function stock(partId: string, onHand: number, partnerId = "RNO"): Stock {
  return { partnerId, partId, onHand };
}

function lot(
  id: string,
  partId: string,
  qty: number,
  date: IsoDate,
  overrides: Partial<SupplierLot> = {},
): SupplierLot {
  return {
    id,
    po: id,
    kind: "supplier",
    supplierId: SUPPLIER_OF[partId] ?? "PRS",
    partId,
    partnerId: "RNO",
    qtyOpen: qty,
    date,
    firstPromised: date,
    status: "open",
    ...overrides,
  };
}

// Calculates the plan on D0. With no supplier records the likely view must match the promised view, so this checks
// that for every build before handing the result back.
function calc(plan: Plan): CalculatedResult {
  const result = calculate(plan, AS_OF);
  for (const b of Object.values(result.builds)) expect(b.views.likely).toEqual(b.views.promised);
  return result;
}

function promised(result: CalculatedResult, buildId: string): BuildView {
  return result.builds[buildId].views.promised;
}

describe("a build on time", () => {
  // RNO-1001 makes 2 MIX racks: 2 x 2 = 4 SW-TOR, 2 x 2 = 4 PDU-3P and 2 x 8 = 16 OPT-SR8.
  // Reno has 4 SW-TOR, 6 PDU-3P and 20 OPT-SR8 on hand, so every part is covered on D0 from stock (SW-TOR exactly:
  // 4 of 4).
  // Need date = D+10 - 2 kit days = D+8.
  // Earliest start = the later of D+10 and (D0 + 2 = D+2) = D+10, so 0 days late and the site date stays D+20.
  // All three parts tie on D0, so the lowest part id, OPT-SR8, gates. Clear.
  it("starts on its planned start when stock covers every part", () => {
    const plan = makePlan({
      builds: [build("RNO-1001", { rackTypeId: "MIX", racks: 2 })],
      stock: [stock("SW-TOR", 4), stock("PDU-3P", 6), stock("OPT-SR8", 20)],
    });
    const result = calc(plan);
    const fromStock = { needDate: d(8), coveredDate: d(0), coveringSource: { kind: "stock" }, pastDueLots: [] };

    expect(result.builds["RNO-1001"].status).toBe("Clear");
    expect(promised(result, "RNO-1001")).toEqual({
      earliestStart: d(10),
      daysLate: 0,
      projectedSiteDate: d(20),
      gatingPart: "OPT-SR8",
      parts: {
        "OPT-SR8": { required: 16, ...fromStock },
        "PDU-3P": { required: 4, ...fromStock },
        "SW-TOR": { required: 4, ...fromStock },
      },
    });
    // The parts come back in part id order, not BOM order.
    expect(Object.keys(promised(result, "RNO-1001").parts)).toEqual(["OPT-SR8", "PDU-3P", "SW-TOR"]);
  });
});

describe("a late lot", () => {
  // RNO-1002 makes 3 OPT-8 racks: 3 x 8 = 24 OPT-SR8, needed by D+8 (D+10 - 2 kit days).
  // Supply: 10 on hand (running total 10), then PO-5001 brings 20 on D+13 (running total 30).
  // 10 < 24, so stock alone is not enough. 30 >= 24, so the part is covered on D+13 by PO-5001.
  // Earliest start = the later of D+10 and (D+13 + 2 = D+15) = D+15.
  // Days late = covered + kit days - planned start = 13 + 2 - 10 = 5.
  // Projected site date = D+20 + 5 = D+25. Late on promised dates, so Short.
  it("starts late by the covered date plus kit days minus the planned start", () => {
    const plan = makePlan({
      builds: [build("RNO-1002", { racks: 3 })],
      stock: [stock("OPT-SR8", 10)],
      lots: [lot("PO-5001", "OPT-SR8", 20, d(13))],
    });
    const result = calc(plan);

    expect(result.builds["RNO-1002"].status).toBe("Short");
    expect(promised(result, "RNO-1002")).toEqual({
      earliestStart: d(15),
      daysLate: 5,
      projectedSiteDate: d(25),
      gatingPart: "OPT-SR8",
      parts: {
        "OPT-SR8": {
          required: 24,
          needDate: d(8),
          coveredDate: d(13),
          coveringSource: { kind: "lot", lotId: "PO-5001", po: "PO-5001" },
          pastDueLots: [],
        },
      },
    });
  });

  // RNO-1002 needs 8 OPT-SR8 by D+8 and has none on hand.
  // A lot on D+8, the need date: ready on D+8 + 2 = D+10, the planned start. 0 days late, Clear.
  // A lot on D+9, one day after: ready on D+11. 1 day late, site date D+21, Short.
  it("is on time when the lot lands on the need date, and 1 day late when it lands the day after", () => {
    const onTime = calc(makePlan({ builds: [build("RNO-1002")], lots: [lot("PO-5001", "OPT-SR8", 8, d(8))] }));
    expect(onTime.builds["RNO-1002"].status).toBe("Clear");
    expect(promised(onTime, "RNO-1002")).toMatchObject({ earliestStart: d(10), daysLate: 0, projectedSiteDate: d(20) });

    const dayAfter = calc(makePlan({ builds: [build("RNO-1002")], lots: [lot("PO-5001", "OPT-SR8", 8, d(9))] }));
    expect(dayAfter.builds["RNO-1002"].status).toBe("Short");
    expect(promised(dayAfter, "RNO-1002")).toMatchObject({
      earliestStart: d(11),
      daysLate: 1,
      projectedSiteDate: d(21),
    });
  });
});

describe("a split lot", () => {
  // PO-4471 was one lot of 120 OPT-SR8 due at Venlo. The supplier split it into two rows that keep the PO number:
  // PO-4471.1 with 72 on D+16 and PO-4471.2 with 48 on D+30. Venlo has none on hand.
  // Running supply: 72 on D+16, then 72 + 48 = 120 on D+30.
  const splitRows = [
    lot("PO-4471.1", "OPT-SR8", 72, d(16), { po: "PO-4471", partnerId: "VNL", firstPromised: d(6) }),
    lot("PO-4471.2", "OPT-SR8", 48, d(30), { po: "PO-4471", partnerId: "VNL", firstPromised: d(6) }),
  ];
  const venlo = (id: string, overrides: Partial<Build>): Build =>
    build(id, { partnerId: "VNL", destSite: "FRA-H2", plannedStart: d(12), siteDate: d(22), ...overrides });

  // VNL-2001 alone, planned start D+12, need date D+10, site date D+22.
  // 9 racks need 9 x 8 = 72. 72 >= 72 on D+16, so the first row covers it.
  //   Earliest start D+16 + 2 = D+18, 6 days late, site date D+22 + 6 = D+28.
  // 10 racks need 10 x 8 = 80. 72 < 80, so it needs both rows: covered on D+30 by PO-4471.2.
  //   Earliest start D+30 + 2 = D+32, 20 days late, site date D+42.
  it("covers a build on the second row's date only when it needs both rows", () => {
    const firstRow = calc(makePlan({ builds: [venlo("VNL-2001", { racks: 9 })], lots: splitRows }));
    expect(promised(firstRow, "VNL-2001")).toMatchObject({
      earliestStart: d(18),
      daysLate: 6,
      projectedSiteDate: d(28),
      gatingPart: "OPT-SR8",
    });
    expect(promised(firstRow, "VNL-2001").parts["OPT-SR8"]).toMatchObject({
      required: 72,
      coveredDate: d(16),
      coveringSource: { kind: "lot", lotId: "PO-4471.1", po: "PO-4471" },
    });

    const bothRows = calc(makePlan({ builds: [venlo("VNL-2001", { racks: 10 })], lots: splitRows }));
    expect(promised(bothRows, "VNL-2001")).toMatchObject({
      earliestStart: d(32),
      daysLate: 20,
      projectedSiteDate: d(42),
    });
    expect(promised(bothRows, "VNL-2001").parts["OPT-SR8"]).toMatchObject({
      required: 80,
      coveredDate: d(30),
      coveringSource: { kind: "lot", lotId: "PO-4471.2", po: "PO-4471" },
    });
  });

  // VNL-2001 (8 racks, 64 OPT-SR8, need date D+10) claims first. VNL-2002 (2 racks, 16 OPT-SR8, planned D+14, need
  // date D+12, site date D+24) claims second. Running requirement: 64, then 64 + 16 = 80.
  // VNL-2001: 72 >= 64 on D+16, first row. Earliest start D+18, 6 days late.
  // VNL-2002: 72 < 80, 120 >= 80 on D+30, second row. Earliest start D+32, 32 - 14 = 18 days late, site date D+42.
  // The first row could hold VNL-2002's 16 on its own, but VNL-2001 claimed 64 of its 72 first.
  it("makes the later build in claim order wait for the second row", () => {
    const result = calc(
      makePlan({
        builds: [
          venlo("VNL-2001", { racks: 8 }),
          venlo("VNL-2002", { racks: 2, plannedStart: d(14), siteDate: d(24) }),
        ],
        lots: splitRows,
      }),
    );

    expect(promised(result, "VNL-2001")).toMatchObject({ earliestStart: d(18), daysLate: 6 });
    expect(promised(result, "VNL-2001").parts["OPT-SR8"].coveringSource).toEqual({
      kind: "lot",
      lotId: "PO-4471.1",
      po: "PO-4471",
    });
    expect(promised(result, "VNL-2002")).toMatchObject({
      earliestStart: d(32),
      daysLate: 18,
      projectedSiteDate: d(42),
    });
    expect(promised(result, "VNL-2002").parts["OPT-SR8"]).toMatchObject({
      required: 16,
      coveredDate: d(30),
      coveringSource: { kind: "lot", lotId: "PO-4471.2", po: "PO-4471" },
    });
  });
});

describe("no supply", () => {
  // RNO-1003 makes 1 MIX rack: 2 SW-TOR, 2 PDU-3P and 8 OPT-SR8.
  // OPT-SR8: 5 on hand, then 2 on PO-5002 on D+4. The running total stops at 7, short of 8, so it has no supply.
  // PDU-3P: 2 on hand, covered D0.
  // SW-TOR: 2 on PO-5003 on D+40, the latest of the dated parts.
  // A part with no supply gates over any dated part, so OPT-SR8 gates even though SW-TOR is covered later. (OPT-SR8
  // is also first in part id order, so this checks that a later dated part doesn't replace it.)
  // Earliest start, days late and projected site date are all null. Short.
  it("gates on the part with no supply even when another part is covered later", () => {
    const plan = makePlan({
      builds: [build("RNO-1003", { rackTypeId: "MIX" })],
      stock: [stock("OPT-SR8", 5), stock("PDU-3P", 2)],
      lots: [lot("PO-5002", "OPT-SR8", 2, d(4)), lot("PO-5003", "SW-TOR", 2, d(40))],
    });
    const result = calc(plan);
    const view = promised(result, "RNO-1003");

    expect(result.builds["RNO-1003"].status).toBe("Short");
    expect(view).toMatchObject({ earliestStart: null, daysLate: null, projectedSiteDate: null, gatingPart: "OPT-SR8" });
    expect(view.parts["OPT-SR8"]).toEqual({
      required: 8,
      needDate: d(8),
      coveredDate: null,
      coveringSource: null,
      pastDueLots: [],
    });
    expect(view.parts["PDU-3P"].coveredDate).toBe(d(0));
    expect(view.parts["SW-TOR"].coveredDate).toBe(d(40));
  });

  // RNO-1004 (planned D+10, need date D+8) and RNO-1005 (planned D+12, need date D+10) each need 8 OPT-SR8. Reno has
  // 12 on hand and nothing inbound.
  // RNO-1004 claims first: 12 >= 8 on D0. On time, Clear.
  // RNO-1005 brings the running requirement to 8 + 8 = 16. Supply never passes 12, so it has no supply, even though 4
  // are left after RNO-1004. Short.
  it("runs out for the later build in claim order", () => {
    const plan = makePlan({
      builds: [build("RNO-1004"), build("RNO-1005", { plannedStart: d(12), siteDate: d(22) })],
      stock: [stock("OPT-SR8", 12)],
    });
    const result = calc(plan);

    expect(result.builds["RNO-1004"].status).toBe("Clear");
    expect(promised(result, "RNO-1004")).toMatchObject({ earliestStart: d(10), daysLate: 0 });
    expect(result.builds["RNO-1005"].status).toBe("Short");
    expect(promised(result, "RNO-1005")).toMatchObject({
      earliestStart: null,
      daysLate: null,
      projectedSiteDate: null,
      gatingPart: "OPT-SR8",
    });
    expect(promised(result, "RNO-1005").parts["OPT-SR8"]).toMatchObject({ coveredDate: null, coveringSource: null });
  });
});

describe("kit days", () => {
  // RNO-1006 needs 8 OPT-SR8 and plans to start D+10. PO-5004 brings 8 on D+9.
  // Kit days 0: need date D+10 - 0 = D+10. Ready on D+9 + 0 = D+9, before the planned start, so it starts D+10.
  //   0 days late, Clear.
  // Kit days 3: need date D+10 - 3 = D+7. Ready on D+9 + 3 = D+12, so it starts D+12.
  //   2 days late, site date D+22, Short.
  it("moves the need date and the earliest start", () => {
    const shared = { builds: [build("RNO-1006")], lots: [lot("PO-5004", "OPT-SR8", 8, d(9))] };

    const noKit = calc(makePlan({ ...shared, kitDays: 0 }));
    expect(noKit.builds["RNO-1006"].status).toBe("Clear");
    expect(promised(noKit, "RNO-1006")).toMatchObject({ earliestStart: d(10), daysLate: 0, projectedSiteDate: d(20) });
    expect(promised(noKit, "RNO-1006").parts["OPT-SR8"]).toMatchObject({ needDate: d(10), coveredDate: d(9) });

    const threeDays = calc(makePlan({ ...shared, kitDays: 3 }));
    expect(threeDays.builds["RNO-1006"].status).toBe("Short");
    expect(promised(threeDays, "RNO-1006")).toMatchObject({
      earliestStart: d(12),
      daysLate: 2,
      projectedSiteDate: d(22),
    });
    expect(promised(threeDays, "RNO-1006").parts["OPT-SR8"]).toMatchObject({ needDate: d(7), coveredDate: d(9) });
  });

  // RNO-1007 plans to start D+1 with 3 kit days, so its need date is D+1 - 3 = D-2, already past. Stock covers it on
  // D0, but the partner still needs its 3 kit days: ready on D0 + 3 = D+3. 3 - 1 = 2 days late, site date D+22. Short.
  it("adds kit days to stock on hand too", () => {
    const plan = makePlan({
      kitDays: 3,
      builds: [build("RNO-1007", { plannedStart: d(1) })],
      stock: [stock("OPT-SR8", 8)],
    });
    const result = calc(plan);

    expect(result.builds["RNO-1007"].status).toBe("Short");
    expect(promised(result, "RNO-1007")).toMatchObject({ earliestStart: d(3), daysLate: 2, projectedSiteDate: d(22) });
    expect(promised(result, "RNO-1007").parts["OPT-SR8"]).toMatchObject({
      needDate: d(-2),
      coveredDate: d(0),
      coveringSource: { kind: "stock" },
    });
  });
});

describe("claim-order ties", () => {
  // Each build needs 8 OPT-SR8. Supply: 8 on hand, then 8 on PO-5005 on D+14. Running supply: 8 on D0, 16 on D+14.
  // Whichever build claims first is covered D0 and starts D+10 on time. The other brings the running requirement to
  // 16: covered D+14, starts D+16, 6 days late, site date D+26.
  const shared = { stock: [stock("OPT-SR8", 8)], lots: [lot("PO-5005", "OPT-SR8", 8, d(14))] };

  // RNO-1011 (priority 3) and RNO-1012 (priority 1) both start D+10, so both have need date D+8. Priority 1 claims
  // first, though its id sorts later: RNO-1012 is Clear and RNO-1011 is 6 days late.
  it("breaks a need date tie by priority", () => {
    const plan = makePlan({
      ...shared,
      builds: [build("RNO-1011", { priority: 3 }), build("RNO-1012", { priority: 1 })],
    });

    expect(claimOrder(plan, "RNO", "OPT-SR8")).toEqual([
      { buildId: "RNO-1012", required: 8, needDate: d(8), priority: 1, rank: null },
      { buildId: "RNO-1011", required: 8, needDate: d(8), priority: 3, rank: null },
    ]);
    const result = calc(plan);
    expect(result.builds["RNO-1012"].status).toBe("Clear");
    expect(promised(result, "RNO-1012").parts["OPT-SR8"].coveredDate).toBe(d(0));
    expect(result.builds["RNO-1011"].status).toBe("Short");
    expect(promised(result, "RNO-1011")).toMatchObject({ earliestStart: d(16), daysLate: 6, projectedSiteDate: d(26) });
  });

  // RNO-1009 and RNO-1010 both have need date D+8 and priority 2. RNO-1010 is listed first in the plan, but the lower
  // id, RNO-1009, claims first: RNO-1009 is Clear and RNO-1010 is 6 days late.
  it("breaks a priority tie by build id", () => {
    const plan = makePlan({ ...shared, builds: [build("RNO-1010"), build("RNO-1009")] });

    expect(claimOrder(plan, "RNO", "OPT-SR8").map((c) => c.buildId)).toEqual(["RNO-1009", "RNO-1010"]);
    const result = calc(plan);
    expect(result.builds["RNO-1009"].status).toBe("Clear");
    expect(promised(result, "RNO-1009").parts["OPT-SR8"].coveredDate).toBe(d(0));
    expect(result.builds["RNO-1010"].status).toBe("Short");
    expect(promised(result, "RNO-1010")).toMatchObject({ earliestStart: d(16), daysLate: 6, projectedSiteDate: d(26) });
  });
});

describe("the gating-part tie-break", () => {
  // RNO-1013 makes 1 MIX rack and plans to start D+10.
  // OPT-SR8: 8 on hand, covered D0. PDU-3P: 2 on PO-5020 on D+12. SW-TOR: 2 on PO-5010 on D+12.
  // PDU-3P and SW-TOR tie as the latest covered parts on D+12. The lowest part id, PDU-3P, gates, even though SW-TOR
  // comes first in the BOM and its lot id sorts first.
  // Earliest start D+12 + 2 = D+14, 4 days late, site date D+24. Short.
  it("picks the lowest part id when two parts are covered on the same date", () => {
    const plan = makePlan({
      builds: [build("RNO-1013", { rackTypeId: "MIX" })],
      stock: [stock("OPT-SR8", 8)],
      lots: [lot("PO-5010", "SW-TOR", 2, d(12)), lot("PO-5020", "PDU-3P", 2, d(12))],
    });
    const result = calc(plan);
    const view = promised(result, "RNO-1013");

    expect(result.builds["RNO-1013"].status).toBe("Short");
    expect(view).toMatchObject({ earliestStart: d(14), daysLate: 4, projectedSiteDate: d(24), gatingPart: "PDU-3P" });
    expect(view.parts["PDU-3P"].coveredDate).toBe(d(12));
    expect(view.parts["SW-TOR"].coveredDate).toBe(d(12));
  });
});

describe("an existing first-in-line rank", () => {
  // RNO-1014: priority 1, 1 rack (8 OPT-SR8), planned start D+10, need date D+8, site date D+20.
  // RNO-1015: priority 3, 2 racks (16 OPT-SR8), planned start D+20, need date D+18, site date D+30.
  // Supply: 16 on hand, then 16 on PO-5006 on D+15. Running supply: 16 on D0, 32 on D+15.
  const builds = [
    build("RNO-1014", { priority: 1 }),
    build("RNO-1015", { racks: 2, priority: 3, plannedStart: d(20), siteDate: d(30) }),
  ];
  const shared = { builds, stock: [stock("OPT-SR8", 16)], lots: [lot("PO-5006", "OPT-SR8", 16, d(15))] };
  const rank = (overrides: Partial<FirstInLine> = {}): FirstInLine => ({
    partnerId: "RNO",
    partId: "OPT-SR8",
    buildId: "RNO-1015",
    rank: 1,
    ...overrides,
  });

  // Without a rank, RNO-1014 claims first (earlier need date): 16 >= 8 on D0, on time. RNO-1015 brings the running
  // requirement to 8 + 16 = 24: covered D+15, ready D+17, before its D+20 planned start. Both Clear.
  // With RNO-1015 first in line (rank 1): it takes the 16 on hand, covered D0, Clear. RNO-1014 brings the running
  // requirement to 16 + 8 = 24: covered D+15 by PO-5006, starts D+17, 7 days late, site date D+27. Short.
  it("lets a later, lower-priority build with a rank claim first, so the other build gets later", () => {
    const unranked = calc(makePlan(shared));
    expect(unranked.builds["RNO-1014"].status).toBe("Clear");
    expect(unranked.builds["RNO-1015"].status).toBe("Clear");
    expect(promised(unranked, "RNO-1015").parts["OPT-SR8"].coveredDate).toBe(d(15));

    const plan = makePlan({ ...shared, firstInLine: [rank()] });
    expect(claimOrder(plan, "RNO", "OPT-SR8").map((c) => [c.buildId, c.rank])).toEqual([
      ["RNO-1015", 1],
      ["RNO-1014", null],
    ]);
    const ranked = calc(plan);
    expect(ranked.builds["RNO-1015"].status).toBe("Clear");
    expect(promised(ranked, "RNO-1015").parts["OPT-SR8"]).toMatchObject({
      coveredDate: d(0),
      coveringSource: { kind: "stock" },
    });
    expect(ranked.builds["RNO-1014"].status).toBe("Short");
    expect(promised(ranked, "RNO-1014")).toMatchObject({ earliestStart: d(17), daysLate: 7, projectedSiteDate: d(27) });
    expect(promised(ranked, "RNO-1014").parts["OPT-SR8"].coveringSource).toEqual({
      kind: "lot",
      lotId: "PO-5006",
      po: "PO-5006",
    });
  });

  // A rank is for one part at one partner. A rank for RNO-1015 on PDU-3P, or on OPT-SR8 at Venlo, leaves Reno's
  // OPT-SR8 claims in need date order, so both builds stay Clear.
  it("ignores a rank for another part or at another partner", () => {
    const plan = makePlan({ ...shared, firstInLine: [rank({ partId: "PDU-3P" }), rank({ partnerId: "VNL" })] });

    expect(claimOrder(plan, "RNO", "OPT-SR8").map((c) => [c.buildId, c.rank])).toEqual([
      ["RNO-1014", null],
      ["RNO-1015", null],
    ]);
    const result = calc(plan);
    expect(result.builds["RNO-1014"].status).toBe("Clear");
    expect(result.builds["RNO-1015"].status).toBe("Clear");
  });
});

describe("a past-due lot", () => {
  // Reno has no OPT-SR8 on hand. Open lots: PO-6002, 6 on D-6; PO-6001, 2 on D-2; PO-6003, 8 on D0; PO-6004, 8 on
  // D+12.
  // PO-6001 and PO-6002 are past due, so they count as arriving on D0. PO-6003 is due on D0 itself, which is not past
  // due.
  // On D0 the arrivals go in lot id order: PO-6001 (running 2), PO-6002 (running 8), PO-6003 (running 16). Then
  // PO-6004 on D+12 (running 24).
  // RNO-1016 needs 8: 8 >= 8 at PO-6002 on D0. Starts D+10 on time, Clear.
  // RNO-1017 (same need date and priority, later id) needs 16, so the running requirement is 24: covered D+12 by
  // PO-6004, starts D+14, 4 days late, site date D+24. Short.
  // Both builds list the past-due lots, PO-6001 and PO-6002, though PO-6004 covers RNO-1017.
  it("counts a lot dated before the as-of date as arriving on the as-of date and lists it as past due", () => {
    const plan = makePlan({
      builds: [build("RNO-1016"), build("RNO-1017", { racks: 2 })],
      lots: [
        lot("PO-6004", "OPT-SR8", 8, d(12)),
        lot("PO-6002", "OPT-SR8", 6, d(-6)),
        lot("PO-6003", "OPT-SR8", 8, d(0)),
        lot("PO-6001", "OPT-SR8", 2, d(-2)),
      ],
    });
    const source = (lotId: string) => ({ kind: "lot", lotId, po: lotId });

    expect(supplyEvents(plan, AS_OF, "RNO", "OPT-SR8", "promised")).toEqual({
      events: [
        { date: d(0), qty: 2, cumulative: 2, source: source("PO-6001") },
        { date: d(0), qty: 6, cumulative: 8, source: source("PO-6002") },
        { date: d(0), qty: 8, cumulative: 16, source: source("PO-6003") },
        { date: d(12), qty: 8, cumulative: 24, source: source("PO-6004") },
      ],
      pastDueLots: ["PO-6001", "PO-6002"],
    });

    const result = calc(plan);
    expect(result.builds["RNO-1016"].status).toBe("Clear");
    expect(promised(result, "RNO-1016")).toMatchObject({ earliestStart: d(10), daysLate: 0 });
    expect(promised(result, "RNO-1016").parts["OPT-SR8"]).toEqual({
      required: 8,
      needDate: d(8),
      coveredDate: d(0),
      coveringSource: source("PO-6002"),
      pastDueLots: ["PO-6001", "PO-6002"],
    });
    expect(result.builds["RNO-1017"].status).toBe("Short");
    expect(promised(result, "RNO-1017")).toMatchObject({ earliestStart: d(14), daysLate: 4, projectedSiteDate: d(24) });
    expect(promised(result, "RNO-1017").parts["OPT-SR8"]).toEqual({
      required: 16,
      needDate: d(8),
      coveredDate: d(12),
      coveringSource: source("PO-6004"),
      pastDueLots: ["PO-6001", "PO-6002"],
    });
  });
});

describe("two partners do not share supply", () => {
  // Reno has 100 OPT-SR8 on hand and 50 more on PO-5007 on D+5. Venlo has none.
  // RNO-1018 at Reno needs 8: covered D0 from Reno's stock, on time, Clear.
  // VNL-2003 at Venlo needs 8. Reno's 150 can't count toward it, so it has no supply. Short.
  // Once Venlo gets its own 8 on PO-5008 on D+20, VNL-2003 is covered D+20 by that lot. It starts D+20 + 2 = D+22,
  // 22 - 10 = 12 days late, site date D+20 + 12 = D+32. Reno's stock still doesn't help.
  const builds = [build("RNO-1018"), build("VNL-2003", { partnerId: "VNL", destSite: "AMS-H1" })];
  const renoSupply = { stock: [stock("OPT-SR8", 100)], lots: [lot("PO-5007", "OPT-SR8", 50, d(5))] };

  it("never covers a build at one partner from another partner's stock or lots", () => {
    const plan = makePlan({ builds, ...renoSupply });

    expect(claimOrder(plan, "RNO", "OPT-SR8").map((c) => c.buildId)).toEqual(["RNO-1018"]);
    expect(claimOrder(plan, "VNL", "OPT-SR8").map((c) => c.buildId)).toEqual(["VNL-2003"]);
    expect(supplyEvents(plan, AS_OF, "VNL", "OPT-SR8", "promised")).toEqual({ events: [], pastDueLots: [] });

    const result = calc(plan);
    expect(result.builds["RNO-1018"].status).toBe("Clear");
    expect(promised(result, "RNO-1018").parts["OPT-SR8"].coveredDate).toBe(d(0));
    expect(result.builds["VNL-2003"].status).toBe("Short");
    expect(promised(result, "VNL-2003")).toMatchObject({
      earliestStart: null,
      daysLate: null,
      projectedSiteDate: null,
      gatingPart: "OPT-SR8",
    });
  });

  it("covers a build only from its own partner's lots", () => {
    const plan = makePlan({
      builds,
      stock: renoSupply.stock,
      lots: [...renoSupply.lots, lot("PO-5008", "OPT-SR8", 8, d(20), { partnerId: "VNL" })],
    });
    const result = calc(plan);

    expect(result.builds["VNL-2003"].status).toBe("Short");
    expect(promised(result, "VNL-2003")).toMatchObject({
      earliestStart: d(22),
      daysLate: 12,
      projectedSiteDate: d(32),
    });
    expect(promised(result, "VNL-2003").parts["OPT-SR8"]).toMatchObject({
      coveredDate: d(20),
      coveringSource: { kind: "lot", lotId: "PO-5008", po: "PO-5008" },
    });
    expect(promised(result, "RNO-1018").parts["OPT-SR8"].coveredDate).toBe(d(0));
  });
});
