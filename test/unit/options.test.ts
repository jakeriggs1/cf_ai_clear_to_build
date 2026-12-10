import { describe, expect, it } from "vitest";
import { applyChanges, applyOption } from "../../src/engine/apply";
import { calculate, VIEWS } from "../../src/engine/calculate";
import type { ResolvedChange } from "../../src/engine/changes";
import { addDays } from "../../src/engine/dates";
import { compareOptions, fixOptions } from "../../src/engine/options";
import type { FixOption } from "../../src/engine/options";
import type { IsoDate, Plan } from "../../src/engine/types";
import { buildSample } from "../../src/sample/sample";

// Example tests for fixOptions. Most cases start from the sample after the sample email, where VNL-2071, VNL-2072 and
// VNL-2073 are Short on OPT-SR8 at Venlo (VNL). Venlo has 40 OPT-SR8 on hand and the next 72 land on D+16. In claim
// order for OPT-SR8 at Venlo the builds need:
//
//   VNL-2071  64 by D+7   priority 2   (running total 64)
//   VNL-2072  32 by D+10  priority 1   (running total 96)
//   VNL-2073  16 by D+14  priority 3   (running total 112)
//
// Reno (RNO) has 152 OPT-SR8 on hand and a lane to Venlo of 8 days. Task 5.10 pins the sample options in full.

const D0 = "2026-12-09";
const d = (n: number): IsoDate => addDays(D0, n);

// The sample email's change: PO-4471 (120 due D+6) splits into 72 on D+16 and 48 on D+30.
const sampleSplit: ResolvedChange = {
  type: "lot_split",
  lotId: "PO-4471",
  splits: [
    { qty: 72, date: d(16) },
    { qty: 48, date: d(30) },
  ],
};

function afterEmail(): Plan {
  return applyChanges(buildSample(D0).plan, [sampleSplit], D0).plan;
}

function withStock(plan: Plan, partnerId: string, partId: string, onHand: number): Plan {
  return {
    ...plan,
    stock: plan.stock.map((s) => (s.partnerId === partnerId && s.partId === partId ? { ...s, onHand } : s)),
  };
}

// Freezes a value and everything inside it, so any write to it throws a TypeError.
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

const RENO_BUILDS = ["RNO-1041", "RNO-1042", "RNO-1043", "RNO-1044"];

describe("fixOptions: the sample after the email", () => {
  it("offers the Reno transfer of 56 first and first in line second, for VNL-2072", () => {
    const plan = deepFreeze(afterEmail());
    const before = JSON.stringify(plan);
    const result = fixOptions(plan, D0, "VNL-2072");
    expect(JSON.stringify(plan)).toBe(before);

    expect(result).toMatchObject({ buildId: "VNL-2072", partId: "OPT-SR8", partnerId: "VNL" });
    expect(result.noFixReason).toBeUndefined();
    expect(result.options.map((o) => o.id)).toEqual([
      "transfer:RNO>VNL:OPT-SR8:56",
      "first-in-line:VNL:OPT-SR8:VNL-2072",
    ]);
    const [ship, jump] = result.options;

    // 1. Ship 56 from Reno, arriving D+8: VNL-2072 on time, VNL-2071 from 9 days late to 1.
    expect(ship).toMatchObject({
      type: "transfer",
      buildId: "VNL-2072",
      partId: "OPT-SR8",
      partnerId: "VNL",
      selectedOnTime: true,
      buildsMadeLater: 0,
      totalDaysLate: 3, // VNL-2071 1 + VNL-2073 2
      shipment: true,
    });
    expect(ship.action).toEqual({
      type: "transfer",
      partId: "OPT-SR8",
      fromPartnerId: "RNO",
      toPartnerId: "VNL",
      qty: 56,
      arrivalDate: d(8),
    });
    expect(ship.effects).toEqual([
      { buildId: "VNL-2071", beforeDaysLate: 9, afterDaysLate: 1, beforeStatus: "Short", afterStatus: "Short" },
      { buildId: "VNL-2072", beforeDaysLate: 6, afterDaysLate: 0, beforeStatus: "Short", afterStatus: "Clear" },
    ]);
    // VNL-2073 stays 2 days late, and no Reno build starts later in either view.
    const now = calculate(plan, D0);
    const shipped = calculate(applyOption(plan, ship.action), D0);
    expect(shipped.builds["VNL-2073"].views.promised.daysLate).toBe(2);
    for (const id of RENO_BUILDS) {
      for (const view of VIEWS) {
        expect(shipped.builds[id].views[view].earliestStart).toBe(now.builds[id].views[view].earliestStart);
      }
    }

    // 2. First in line for OPT-SR8 at Venlo: VNL-2072 on time and nothing else changes.
    expect(jump).toMatchObject({
      type: "first_in_line",
      selectedOnTime: true,
      buildsMadeLater: 0,
      totalDaysLate: 11, // VNL-2071 9 + VNL-2073 2
      shipment: false,
    });
    expect(jump.action).toEqual({ type: "first_in_line", partnerId: "VNL", partId: "OPT-SR8", order: ["VNL-2072"] });
    expect(jump.effects).toEqual([
      { buildId: "VNL-2072", beforeDaysLate: 6, afterDaysLate: 0, beforeStatus: "Short", afterStatus: "Clear" },
    ]);
  });
});

describe("fixOptions: builds that get no options", () => {
  it("says a Clear or At risk build is not short", () => {
    const plan = afterEmail();
    expect(fixOptions(plan, D0, "VNL-2074")).toEqual({
      buildId: "VNL-2074",
      partId: null,
      partnerId: "VNL",
      options: [],
      noFixReason: "VNL-2074 is not short.",
    });
    expect(fixOptions(plan, D0, "RNO-1044").noFixReason).toBe("RNO-1044 is not short.");
  });

  it("says a build that isn't in the plan is unknown", () => {
    expect(fixOptions(afterEmail(), D0, "VNL-9999")).toEqual({
      buildId: "VNL-9999",
      partId: null,
      partnerId: null,
      options: [],
      noFixReason: "Unknown build.",
    });
  });
});

describe("fixOptions: transfers", () => {
  it("offers no transfer when no other partner has a lane", () => {
    const plan: Plan = { ...afterEmail(), lanes: [] };
    expect(fixOptions(plan, D0, "VNL-2072").options.map((o) => o.id)).toEqual([
      "first-in-line:VNL:OPT-SR8:VNL-2072",
    ]);
    // VNL-2071 is first in claim order, so it can't jump anyone either.
    const result = fixOptions(plan, D0, "VNL-2071");
    expect(result.options).toEqual([]);
    expect(result.noFixReason).toBe(
      "No other partner has a transfer lane to VNL, and no lower-priority build is ahead of VNL-2071 for OPT-SR8.",
    );
  });

  it("drops a transfer that would make a build at the sending partner start later", () => {
    // With 60 on hand, Reno can spare the 24 VNL-2071 is short, but then RNO-1042 waits for PO-4475 on D+18 and
    // RNO-1044 has no supply at all.
    const plan = withStock(afterEmail(), "RNO", "OPT-SR8", 60);
    const result = fixOptions(plan, D0, "VNL-2071");
    expect(result.options).toEqual([]);
    expect(result.noFixReason).toBe(
      "Shipping 24 OPT-SR8 from RNO would make RNO-1042 and RNO-1044 start later, and no lower-priority build is " +
        "ahead of VNL-2071 for OPT-SR8.",
    );
    // Shipping VNL-2072's 56 would hurt Reno too, so only first in line is left for it.
    expect(fixOptions(plan, D0, "VNL-2072").options.map((o) => o.id)).toEqual([
      "first-in-line:VNL:OPT-SR8:VNL-2072",
    ]);
  });

  it("offers no transfer when the sending partner has less than the shortfall on hand", () => {
    const plan = withStock(afterEmail(), "RNO", "OPT-SR8", 20);
    const result = fixOptions(plan, D0, "VNL-2071");
    expect(result.options).toEqual([]);
    expect(result.noFixReason).toBe(
      "No other partner has 24 OPT-SR8 on hand, and no lower-priority build is ahead of VNL-2071 for OPT-SR8.",
    );
  });

  it("drops a transfer that arrives too late to help", () => {
    // A 20-day lane lands on D+20, after VNL-2071's optics are already covered on D+16.
    const base = afterEmail();
    const plan: Plan = { ...base, lanes: base.lanes.map((l) => (l.from === "RNO" ? { ...l, days: 20 } : l)) };
    expect(fixOptions(plan, D0, "VNL-2071").noFixReason).toBe(
      "Shipping 24 OPT-SR8 from RNO would not make VNL-2071 any less late, and no lower-priority build is ahead of " +
        "VNL-2071 for OPT-SR8.",
    );
  });
});

describe("fixOptions: first in line", () => {
  it("offers none when every build ahead has a higher priority", () => {
    // VNL-2073 (priority 3) is behind VNL-2071 (2) and VNL-2072 (1). Only the Reno transfer of 112 - 40 = 72 is left.
    const result = fixOptions(afterEmail(), D0, "VNL-2073");
    expect(result.options.map((o) => o.id)).toEqual(["transfer:RNO>VNL:OPT-SR8:72"]);
    expect(result.options[0].effects.map((e) => [e.buildId, e.beforeDaysLate, e.afterDaysLate])).toEqual([
      ["VNL-2071", 9, 1],
      ["VNL-2072", 6, 0],
      ["VNL-2073", 2, 0],
    ]);
  });

  it("offers none when the build ahead has the same priority", () => {
    const base = afterEmail();
    const plan: Plan = {
      ...base,
      lanes: [],
      builds: base.builds.map((b) => (b.id === "VNL-2071" ? { ...b, priority: 1 } : b)),
    };
    const result = fixOptions(plan, D0, "VNL-2072");
    expect(result.options).toEqual([]);
    expect(result.noFixReason).toBe(
      "No other partner has a transfer lane to VNL, and no lower-priority build is ahead of VNL-2072 for OPT-SR8.",
    );
  });
});

describe("fixOptions: ranking", () => {
  // Partner A builds X (priority 1, start D+10) and W (priority 2, start D+30), one part P each per rack. W is
  // already first in line, so it claims A's 10 on hand and X waits for the lot of 10 on D+20: 10 days late. Both fixes
  // leave every build on time with nothing made later: first in line (W still gets the lot by its start) and a transfer
  // of 20 - 10 = 10 from partner B, arriving D+3. The tie goes to the option with no shipment.
  const asOf = "2030-01-01";
  const t = (n: number): IsoDate => addDays(asOf, n);
  const tiePlan: Plan = {
    partners: [
      { id: "A", name: "Partner A", city: "Reno", kitDays: 0 },
      { id: "B", name: "Partner B", city: "Venlo", kitDays: 0 },
    ],
    lanes: [{ from: "B", to: "A", days: 3 }],
    suppliers: [{ id: "S1", name: "Supplier 1" }],
    parts: [{ id: "P", description: "Part P", supplierId: "S1" }],
    rackTypes: [{ id: "R", name: "Rack", bom: [{ partId: "P", qtyPerRack: 1 }] }],
    builds: [
      { id: "W", partnerId: "A", rackTypeId: "R", racks: 10, plannedStart: t(30), destSite: "SITE-1",
        siteDate: t(40), priority: 2, label: "Growth" },
      { id: "X", partnerId: "A", rackTypeId: "R", racks: 10, plannedStart: t(10), destSite: "SITE-1",
        siteDate: t(20), priority: 1, label: "Customer launch" },
    ],
    stock: [
      { partnerId: "A", partId: "P", onHand: 10 },
      { partnerId: "B", partId: "P", onHand: 10 },
    ],
    lots: [
      { id: "PO-1", po: "PO-1", kind: "supplier", supplierId: "S1", partId: "P", partnerId: "A", qtyOpen: 10,
        date: t(20), firstPromised: t(20), status: "open" },
    ],
    receipts: [],
    firstInLine: [{ partnerId: "A", partId: "P", buildId: "W", rank: 1 }],
  };

  it("puts first in line before a transfer when the other keys tie", () => {
    const options = fixOptions(tiePlan, asOf, "X").options;
    expect(options.map((o) => [o.id, o.selectedOnTime, o.buildsMadeLater, o.totalDaysLate, o.shipment])).toEqual([
      ["first-in-line:A:P:X", true, 0, 0, false],
      ["transfer:B>A:P:10", true, 0, 0, true],
    ]);
  });

  it("ranks no shipment ahead of the option id", () => {
    // First-in-line ids happen to sort before transfer ids, so swap the ids to see the shipment key on its own.
    const [jump, ship] = fixOptions(tiePlan, asOf, "X").options;
    const a: FixOption = { ...ship, id: "a" };
    const z: FixOption = { ...jump, id: "z" };
    expect([a, z].sort(compareOptions).map((o) => o.type)).toEqual(["first_in_line", "transfer"]);
  });
});
