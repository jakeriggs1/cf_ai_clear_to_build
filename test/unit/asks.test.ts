import { describe, expect, it } from "vitest";
import { applyChanges, applyOption } from "../../src/engine/apply";
import { reviewAsks, type Ask, type AsksInput, type TransferDecision } from "../../src/engine/asks";
import { calculate } from "../../src/engine/calculate";
import type { OptionAction, ResolvedChange } from "../../src/engine/changes";
import { addDays } from "../../src/engine/dates";
import type { IsoDate, LotDateEvent, Plan } from "../../src/engine/types";
import { buildSample } from "../../src/sample/sample";

// Example cases for the weekly review asks, on the sample dataset. Dates are written D+n, n days after the load day
// D0. The last approved review is the sample's D-7 baseline. PO-4480's two date changes were recorded on D-12 (before
// the baseline) and D-3 (after it).

const D0 = "2026-12-09";
const d = (n: number): IsoDate => addDays(D0, n);
const sample = buildSample(D0);
const baselineDate = sample.baseline.publishedAt;

// The sample email's change: PO-4471 (120 OPT-SR8 due at Venlo on D+6) splits into 72 on D+16 and 48 on D+30.
const sampleSplit: ResolvedChange = {
  type: "lot_split",
  lotId: "PO-4471",
  splits: [
    { qty: 72, date: d(16) },
    { qty: 48, date: d(30) },
  ],
};

// The first fix option for VNL-2072: ship 56 OPT-SR8 from Reno, arriving at Venlo on D+8.
const transfer56: Extract<OptionAction, { type: "transfer" }> = {
  type: "transfer",
  partId: "OPT-SR8",
  fromPartnerId: "RNO",
  toPartnerId: "VNL",
  qty: 56,
  arrivalDate: d(8),
};

// A transfer decision like the 56 optics, made on `at`.
function decision(decisionId: string, at: IsoDate): TransferDecision {
  const { partId, fromPartnerId, toPartnerId, qty, arrivalDate } = transfer56;
  return { decisionId, at, buildId: "VNL-2072", partId, fromPartnerId, toPartnerId, qty, arrivalDate, lotId: "TR-1" };
}

// The review input for a plan calculated on D0.
function input(plan: Plan, history: readonly LotDateEvent[], transfers: readonly TransferDecision[] = []): AsksInput {
  return { plan, result: calculate(plan, D0), baselineDate, history, transfers };
}

// The plan and history after the demo's steps 3 to 5: the sample email's split applied on D0, then the 56 optics
// shipped from Reno, recorded as a decision on D0.
function demo(): AsksInput {
  const applied = applyChanges(sample.plan, [sampleSplit], D0);
  const plan = applyOption(applied.plan, transfer56);
  return input(plan, [...sample.history, ...applied.history], [decision("dec-1", D0)]);
}

// The confirm ask for PO-4480 right after load. RNO-1044 makes 3 CMP-G4 racks at Reno and needs 6 PDU-3P. Reno's 14
// on hand go to the earlier builds, so its PDUs come on PO-4480 (Kestrand), promised D+27. Kestrand's likely delay is
// 9 days, so on likely dates they land D+36 and RNO-1044 starts 5 days late: At risk, headline view likely, PDU-3P
// gating, covered by PO-4480. PO-4480 moved on D-3, after the baseline.
const confirm4480: Ask = {
  kind: "confirm_dates",
  supplierId: "KESTRAND",
  po: "PO-4480",
  lotIds: ["PO-4480"],
  buildIds: ["RNO-1044"],
};

describe("reviewAsks on the demo", () => {
  // After the split and the transfer, Venlo's OPT-SR8 supply is 40 on hand on D0, TR-1 (56) on D+8, PO-4471.1 (72) on
  // D+16, PO-4488 (96) on D+27 and PO-4471.2 (48) on D+30. Prismline's likely delay is 0, so both views agree.
  // Venlo's builds claim it in need-date order:
  //   VNL-2071 needs 64 (running total 64): covered on D+8 by TR-1, starts D+10, 1 day late. Short.
  //   VNL-2072 needs 32 (96): covered on D+8 by TR-1, before its D+10 need date. Clear.
  //   VNL-2073 needs 16 (112): covered on D+16 by PO-4471.1, starts D+18, 2 days late. Short.
  //   VNL-2074 needs 24 (136): covered on D+16 by PO-4471.1, before its D+28 need date. Clear.
  // So:
  // - VNL-2071 is held up by the transfer lot TR-1. There is no supplier date to confirm, so it adds nothing to
  //   PO-4471's ask (and no ask of its own).
  // - VNL-2073 is held up by PO-4471.1, a supplier lot whose split was recorded on D0, after the baseline. PO-4471's
  //   ask lists PO-4471.1 and VNL-2073. PO-4471.2 holds up no build, so it isn't listed.
  // - RNO-1044 is still At risk on PO-4480 (Reno keeps 96 OPT-SR8, which is enough for its own builds), so PO-4480's
  //   ask lists RNO-1044.
  // - The transfer decision, on D0, asks Reno (Basalt Integration) to ship the 56 optics.
  // Every other build is Clear. This matches IDEA.md step 6: Prismline to confirm PO-4471's dates, Kestrand to
  // confirm PO-4480, and Basalt to ship the 56 optics.
  it("asks Prismline to confirm PO-4471, Kestrand to confirm PO-4480 and Reno to ship 56 OPT-SR8", () => {
    const demoInput = demo();
    const builds = demoInput.result.builds;
    expect(builds["VNL-2071"]).toMatchObject({ status: "Short" });
    expect(builds["VNL-2071"].views.promised.parts["OPT-SR8"].coveringSource).toEqual({
      kind: "lot",
      lotId: "TR-1",
      po: "TR-1",
    });
    expect(builds["VNL-2073"]).toMatchObject({ status: "Short" });
    expect(builds["VNL-2073"].views.promised.parts["OPT-SR8"].coveringSource).toEqual({
      kind: "lot",
      lotId: "PO-4471.1",
      po: "PO-4471",
    });
    expect(builds["RNO-1044"]).toMatchObject({ status: "AtRisk" });
    expect(builds["RNO-1044"].views.likely.parts["PDU-3P"].coveringSource).toEqual({
      kind: "lot",
      lotId: "PO-4480",
      po: "PO-4480",
    });
    const notClear = Object.values(builds).filter((b) => b.status !== "Clear").map((b) => b.buildId);
    expect(notClear.sort()).toEqual(["RNO-1044", "VNL-2071", "VNL-2073"]);

    expect(reviewAsks(demoInput)).toEqual([
      {
        kind: "confirm_dates",
        supplierId: "PRISMLINE",
        po: "PO-4471",
        lotIds: ["PO-4471.1"],
        buildIds: ["VNL-2073"],
      },
      confirm4480,
      {
        kind: "ship",
        fromPartnerId: "RNO",
        toPartnerId: "VNL",
        partId: "OPT-SR8",
        qty: 56,
        arrivalDate: d(8),
        buildId: "VNL-2072",
        decisionId: "dec-1",
      },
    ]);
  });

  it("does not change its input", () => {
    const demoInput = demo();
    const copy = structuredClone(demoInput);
    reviewAsks(demoInput);
    expect(demoInput).toEqual(copy);
  });
});

describe("reviewAsks", () => {
  // Right after load, every Venlo build is Clear (PO-4471 still brings 120 optics on D+6), and RNO-1044 is the only
  // build that is not Clear. See confirm4480 above.
  it("gives only PO-4480's ask right after load", () => {
    expect(reviewAsks(input(sample.plan, sample.history))).toEqual([confirm4480]);
  });

  // Only PO-4480's D-3 change is after the baseline. Without it, the D-12 change was already in the D-7 review, and a
  // change recorded on the baseline day itself was too.
  it("does not count a date change on or before the baseline date", () => {
    const [beforeBaseline, afterBaseline] = sample.history;
    expect(beforeBaseline.changedAt).toBe(d(-12));
    expect(afterBaseline.changedAt).toBe(d(-3));

    expect(reviewAsks(input(sample.plan, [beforeBaseline]))).toEqual([]);
    expect(reviewAsks(input(sample.plan, [beforeBaseline, { ...afterBaseline, changedAt: baselineDate }]))).toEqual(
      [],
    );
  });

  // Right after load, VNL-2071, VNL-2072 and VNL-2073 need 64 + 32 + 16 = 112 optics. Venlo has 40 on hand, so the
  // running total through VNL-2073 is reached on PO-4471, on D+6, well before its D+14 need date. VNL-2073 is Clear,
  // so a date change on PO-4471 after the baseline asks nothing.
  it("adds nothing for a Clear build whose covering lot changed", () => {
    const result = calculate(sample.plan, D0);
    expect(result.builds["VNL-2073"].status).toBe("Clear");
    expect(result.builds["VNL-2073"].views.promised.parts["OPT-SR8"].coveringSource).toEqual({
      kind: "lot",
      lotId: "PO-4471",
      po: "PO-4471",
    });

    const moved: LotDateEvent = { lotId: "PO-4471", po: "PO-4471", oldDate: d(5), newDate: d(6), changedAt: d(-1) };
    expect(reviewAsks(input(sample.plan, [...sample.history, moved]))).toEqual([confirm4480]);
  });

  // Without PO-4480, Reno's 14 PDU-3P on hand never reach RNO-1044's running total: no supply, so RNO-1044 is Short
  // with PDU-3P gating and nothing covering it. Its PO-4480 history asks nothing.
  it("adds nothing for a build with no supply for its gating part", () => {
    const plan: Plan = { ...sample.plan, lots: sample.plan.lots.filter((l) => l.id !== "PO-4480") };
    const b = calculate(plan, D0).builds["RNO-1044"];
    expect(b.status).toBe("Short");
    expect(b.views.promised.gatingPart).toBe("PDU-3P");
    expect(b.views.promised.parts["PDU-3P"].coveringSource).toBeNull();

    expect(reviewAsks(input(plan, sample.history))).toEqual([]);
  });

  // Transfer decisions on D-10 and on the baseline day were in the last review. The two after it give one ship ask
  // each, sorted by decision id.
  it("asks to ship only for transfer decisions after the baseline date, sorted by decision id", () => {
    const transfers = [
      decision("dec-4", d(-1)),
      decision("dec-1", d(-10)),
      decision("dec-2", baselineDate),
      decision("dec-3", d(-6)),
    ];
    const asks = reviewAsks(input(sample.plan, [], transfers));
    expect(asks.map((a) => (a.kind === "ship" ? a.decisionId : a.po))).toEqual(["dec-3", "dec-4"]);

    expect(reviewAsks(input(sample.plan, [], [decision("dec-1", d(-10))]))).toEqual([]);
  });
});
