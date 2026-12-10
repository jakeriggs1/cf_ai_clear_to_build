import { describe, expect, it } from "vitest";
import { calculate } from "../../src/engine/calculate";
import { addDays } from "../../src/engine/dates";
import { diff, headline, headlines, type Headline } from "../../src/engine/diff";
import type { IsoDate, Plan } from "../../src/engine/types";
import { buildSample } from "../../src/sample/sample";

// Example cases for the headline and the diff, on the sample dataset. Dates are written D+n, n days after the load
// day D0, and the comment above each case works out the expected values by hand from the tables in IDEA.md.

const D0 = "2026-12-09";
const d = (n: number): IsoDate => addDays(D0, n);
const sample = buildSample(D0);

const current = calculate(sample.plan, D0);
const baseline = calculate(sample.baseline.plan, sample.baseline.asOf);

// A copy of the sample plan with one lot's fields replaced.
function withLot(plan: Plan, lotId: string, patch: { date: IsoDate }): Plan {
  return { ...plan, lots: plan.lots.map((l) => (l.id === lotId ? { ...l, ...patch } : l)) };
}

describe("headline", () => {
  // RNO-1044 makes 3 CMP-G4 racks at Reno, planned start D+33, site date D+44. Its 6 PDU-3P come from PO-4480
  // (Kestrand), promised D+27. Kestrand's likely delay is 9 days, so on likely dates the PDUs land D+36 and the build
  // starts D+38, 5 days late, site date D+49. It is on time on promised dates, so it is At risk, and its headline is
  // the likely view.
  it("uses the likely view for an At risk build", () => {
    const b = current.builds["RNO-1044"];
    expect(b.status).toBe("AtRisk");
    expect(b.views.promised.daysLate).toBe(0);
    expect(headline(b)).toEqual({
      status: "AtRisk",
      view: "likely",
      daysLate: 5,
      gatingPart: "PDU-3P",
      earliestStart: d(38),
      projectedSiteDate: d(49),
    });
  });

  // VNL-2074 makes 3 CMP-G4 racks at Venlo, planned start D+30, site date D+40. It is Clear, so its headline is the
  // promised view: it starts on its planned start, 0 days late, and keeps its site date.
  it("uses the promised view for a Clear build", () => {
    expect(headline(current.builds["VNL-2074"])).toMatchObject({
      status: "Clear",
      view: "promised",
      daysLate: 0,
      earliestStart: d(30),
      projectedSiteDate: d(40),
    });
  });

  // The second sample message moves PO-4480 to D+34. On promised dates the PDUs land D+34, so RNO-1044 starts D+36,
  // 3 days late, site date D+47: Short. On likely dates they land D+34 + 9 = D+43, so it starts D+45, 12 days late.
  // A Short build's headline is the promised view, even though the likely view is later.
  it("uses the promised view for a Short build", () => {
    const result = calculate(withLot(sample.plan, "PO-4480", { date: d(34) }), D0);
    const b = result.builds["RNO-1044"];
    expect(b.views.likely.daysLate).toBe(12);
    expect(headline(b)).toEqual({
      status: "Short",
      view: "promised",
      daysLate: 3,
      gatingPart: "PDU-3P",
      earliestStart: d(36),
      projectedSiteDate: d(47),
    });
  });

  it("does not change the build result", () => {
    const b = current.builds["RNO-1044"];
    const copy = structuredClone(b);
    headline(b);
    expect(b).toEqual(copy);
  });
});

describe("headlines", () => {
  it("gives every build's headline, keyed by build id in id order", () => {
    const all = headlines(current);
    expect(Object.keys(all)).toEqual([
      "RNO-1041",
      "RNO-1042",
      "RNO-1043",
      "RNO-1044",
      "VNL-2071",
      "VNL-2072",
      "VNL-2073",
      "VNL-2074",
    ]);
    for (const [id, h] of Object.entries(all)) expect(h).toEqual(headline(current.builds[id]));
  });
});

describe("diff", () => {
  // On D-7, PO-4480 was promised for D+20. RNO-1044's last parts were then:
  //   SRV-C4: RNO-1041 claims Reno's 128 on hand first, and RNO-1044's 96 come on PO-4460 on D+24.
  //   PDU-3P: the four Reno builds need 8 + 4 + 2 + 6 = 20, and Reno has 14 on hand, so RNO-1044 waits for
  //   PO-4480 on D+20.
  // SRV-C4 is the latest, so it gates: ready D+26, before the D+33 planned start. On likely dates the PDUs land
  // D+20 + 9 = D+29, still on time. So RNO-1044 was Clear, 0 days late, with SRV-C4 gating.
  // Today it is At risk, 5 days late on likely dates, with PDU-3P gating (see the headline case above). Status, days
  // late and gating part all differ.
  //
  // VNL-2073 makes 2 STO-G2 racks at Venlo, planned start D+16, need date D+14, site date D+26. Its gating part
  // changed too, because 40 CBL-DAC from PO-4478 arrived on D-5:
  //   CBL-DAC: VNL-2072 needs 128 and VNL-2073 needs 32, 160 in all. On D-7 Venlo had 144, so VNL-2073 waited for
  //   PO-4478 on D+12. Today Venlo has 184, so it is covered on D0.
  //   OPT-SR8: VNL-2071, VNL-2072 and VNL-2073 need 64 + 32 + 16 = 112. Venlo has 40, so VNL-2073 waits for PO-4471
  //   on D+6, on both dates.
  // So CBL-DAC (D+12) gated on D-7 and OPT-SR8 (D+6) gates today. Either way it starts D+16 on time and stays Clear.
  // The diff counts a gating part change on its own, so VNL-2073 is listed with only its gating part changed.
  // No other build's status, days late or gating part moved.
  it("lists RNO-1044 and VNL-2073 between the D-7 baseline and the loaded sample", () => {
    expect(Object.values(baseline.builds).every((b) => b.status === "Clear")).toBe(true);

    const vnl2073 = {
      status: "Clear",
      view: "promised",
      daysLate: 0,
      earliestStart: d(16),
      projectedSiteDate: d(26),
    } as const;
    expect(diff(baseline, current)).toEqual([
      {
        buildId: "RNO-1044",
        before: {
          status: "Clear",
          view: "promised",
          daysLate: 0,
          gatingPart: "SRV-C4",
          earliestStart: d(33),
          projectedSiteDate: d(44),
        },
        after: {
          status: "AtRisk",
          view: "likely",
          daysLate: 5,
          gatingPart: "PDU-3P",
          earliestStart: d(38),
          projectedSiteDate: d(49),
        },
        changed: ["status", "daysLate", "gatingPart"],
      },
      {
        buildId: "VNL-2073",
        before: { ...vnl2073, gatingPart: "CBL-DAC" },
        after: { ...vnl2073, gatingPart: "OPT-SR8" },
        changed: ["gatingPart"],
      },
    ]);
  });

  it("swaps before and after when the results are swapped", () => {
    const entries = diff(current, baseline);
    expect(entries.map((e) => e.buildId)).toEqual(["RNO-1044", "VNL-2073"]);
    expect(entries[0].before).toMatchObject({ status: "AtRisk", daysLate: 5, gatingPart: "PDU-3P" });
    expect(entries[0].after).toMatchObject({ status: "Clear", daysLate: 0, gatingPart: "SRV-C4" });
    expect(entries[1].before).toMatchObject({ gatingPart: "OPT-SR8" });
    expect(entries[1].after).toMatchObject({ gatingPart: "CBL-DAC" });
  });

  it("is empty for identical results", () => {
    expect(diff(current, current)).toEqual([]);
    expect(diff(baseline, baseline)).toEqual([]);
    // Equal results calculated separately, so no object is shared.
    expect(diff(current, calculate(sample.plan, D0))).toEqual([]);
  });

  // VNL-2074 is last in Venlo's claim order (need date D+28, the latest). Replacing it with VNL-2070, a copy under a
  // new id, keeps the same place in claim order, so no other build moves. VNL-2070 is added with the headline
  // VNL-2074 had, and VNL-2074 is removed. VNL-2070 sorts first.
  it("lists an added and a removed build, sorted by build id", () => {
    const old = sample.plan.builds.find((b) => b.id === "VNL-2074");
    if (old === undefined) throw new Error("No VNL-2074 in the sample");
    const plan: Plan = {
      ...sample.plan,
      builds: [...sample.plan.builds.filter((b) => b.id !== "VNL-2074"), { ...old, id: "VNL-2070" }],
    };
    const after = calculate(plan, D0);
    const h: Headline = headline(current.builds["VNL-2074"]);
    expect(h).toMatchObject({ status: "Clear", daysLate: 0, earliestStart: d(30) });

    expect(diff(current, after)).toEqual([
      { buildId: "VNL-2070", before: null, after: h, changed: ["added"] },
      { buildId: "VNL-2074", before: h, after: null, changed: ["removed"] },
    ]);
  });

  // RNO-1042 makes 2 STO-G2 racks at Reno, planned start D+15, need date D+13. Reno has no SRV-S2 on hand, so its 32
  // come on PO-4462 on D+10, the latest of its parts: SRV-S2 gates, and it starts D+15 on time. Every other part is
  // covered from stock on D0.
  // With 32 SRV-S2 on hand at Reno, every part is covered on D0, and the lowest part id on STO-G2, CBL-DAC, gates.
  // It is still Clear and 0 days late. No other Reno build uses SRV-S2.
  it("lists a build whose gating part alone changed", () => {
    const plan: Plan = {
      ...sample.plan,
      stock: sample.plan.stock.map((s) =>
        s.partnerId === "RNO" && s.partId === "SRV-S2" ? { ...s, onHand: 32 } : s,
      ),
    };
    const after = calculate(plan, D0);

    expect(diff(current, after)).toEqual([
      {
        buildId: "RNO-1042",
        before: {
          status: "Clear",
          view: "promised",
          daysLate: 0,
          gatingPart: "SRV-S2",
          earliestStart: d(15),
          projectedSiteDate: d(26),
        },
        after: {
          status: "Clear",
          view: "promised",
          daysLate: 0,
          gatingPart: "CBL-DAC",
          earliestStart: d(15),
          projectedSiteDate: d(26),
        },
        changed: ["gatingPart"],
      },
    ]);
  });

  it("does not change either result", () => {
    const before = structuredClone(baseline);
    const after = structuredClone(current);
    diff(baseline, current);
    expect(baseline).toEqual(before);
    expect(current).toEqual(after);
  });
});
