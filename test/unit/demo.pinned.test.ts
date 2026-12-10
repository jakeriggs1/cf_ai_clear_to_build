import { describe, expect, it } from "vitest";
import { applyChanges, applyOption } from "../../src/engine/apply";
import { reviewAsks, type Ask, type TransferDecision } from "../../src/engine/asks";
import { calculate, claimOrder, supplyEvents, VIEWS } from "../../src/engine/calculate";
import type { ChangeInput, ResolvedChange } from "../../src/engine/changes";
import { addDays, toDay } from "../../src/engine/dates";
import { diff, headline, type BuildDiff, type Headline } from "../../src/engine/diff";
import { fixOptions, type FixOptionsResult } from "../../src/engine/options";
import type { CalculatedResult, IsoDate, LotDateEvent, Plan } from "../../src/engine/types";
import { validateChanges } from "../../src/engine/validate";
import { buildSample, type SampleData } from "../../src/sample/sample";

// Pinned engine results for steps 2 to 6 of the demo in IDEA.md: the fix options for VNL-2072 after the sample email,
// the board after option 1, the "What changed since last review" panel right after load, and the weekly review's
// changes and asks. Also a Short build with no fix, and the engine's timing on the sample (Requirement 22.8). Dates are
// written D+n, n days after the load day D0. Every check runs for two load days, so a result that only holds for one
// calendar (a month end, a leap year) shows up.
//
// The demo goes through the same path the app uses: load the sample, check the sample email's split with
// validateChanges, apply it with applyChanges on D0, calculate the fix options for VNL-2072, apply the first one with
// applyOption and record it as a transfer decision on D0. The review compares the result with the D-7 baseline.
//
// Venlo's OPT-SR8 after the email (sample.updates.pinned.test.ts pins the split itself):
//   - 40 on hand. Open lots: PO-4471.1, 72 on D+16; PO-4488, 96 on D+27; PO-4471.2, 48 on D+30.
//   - Venlo's builds claim OPT-SR8 in need-date order. The need date is the planned start minus 2 kit days.
//       VNL-2071, 1 spine rack x 64, needs 64 by D+7, priority 2. Running total 64.
//       VNL-2072, 4 compute racks x 8, needs 32 by D+10, priority 1. Running total 96.
//       VNL-2073, 2 storage racks x 8, needs 16 by D+14, priority 3. Running total 112.
//       VNL-2074, 3 compute racks x 8, needs 24 by D+28, priority 2. Running total 136.
//   - The 40 on hand don't reach even VNL-2071's 64, so the first three wait for the 72 on D+16 and start D+18: 9, 6
//     and 2 days late.
//
// Option 1, ship from Reno:
//   - The shortfall for VNL-2072 is the running total through it, 96, minus what reaches Venlo by its need date D+10,
//     which is only the 40 on hand: 96 - 40 = 56.
//   - Reno has 152 on hand, enough. The lane takes 8 days, so the 56 land on D+8 as transfer lot TR-1.
//   - Venlo then has 40 + 56 = 96 by D+8. That covers VNL-2071's 64 and the running 96 through VNL-2072 on D+8:
//       VNL-2071: D+8 plus 2 kit days is D+10, against a planned D+9, so 1 day late (was 9). Its AMS-H1 site date
//       moves from D+19 to D+20.
//       VNL-2072: D+8 is before its need date D+10, so it starts on time on D+12 (was 6 late). Its other parts are
//       all in by D+7 (the 160 SRV-C4 on PO-4465).
//       VNL-2073: its running 112 still waits for the 72 on D+16, so it still starts D+18, 2 days late. Its days late
//       don't change, so it is not one of the option's effects.
//       VNL-2074: its running 136 is now reached on D+16 instead of D+27. Still on time.
//   - Reno keeps 152 - 56 = 96. Its builds claim OPT-SR8 as RNO-1041 32 by D+6, RNO-1042 16 by D+13, RNO-1043 64 by
//     D+20 and RNO-1044 24 by D+31. The 96 cover the first two (48). The running 112 through RNO-1043 and 136 through
//     RNO-1044 are reached when PO-4475's 96 land on D+18, before both need dates. No Reno build starts later in either
//     view (Prismline's median is 0 days late), so the transfer is allowed.
//   - Total promised days late across all builds: VNL-2071 1 + VNL-2073 2 = 3.
//
// Option 2, first in line:
//   - VNL-2072 (priority 1) is behind VNL-2071 (priority 2) in claim order, so it may jump it. Nothing else is ahead.
//   - VNL-2072 then takes 32 of the 40 on hand on D0 and is on time. VNL-2071's running total is still 96 and
//     VNL-2073's 112, so both still wait for D+16: 9 and 2 days late, as before.
//   - Total: 9 + 2 = 11.
//
// Ranking: both options put VNL-2072 on time and make no build later. The transfer's total of 3 beats 11, so it comes
// first.

// The load days the checks run for. February 2027 has 28 days, so D+2 of the second one is already in March.
const LOAD_DAYS = ["2026-12-09", "2027-02-27"] as const;

const RENO_BUILDS = ["RNO-1041", "RNO-1042", "RNO-1043", "RNO-1044"] as const;

/** Every step of the demo, from Load sample to the decision on VNL-2072's first option. */
interface Demo {
  readonly sample: SampleData;
  /** calculate on the plan as loaded. */
  readonly loaded: CalculatedResult;
  /** The plan after the sample email's split, applied on D0. */
  readonly emailPlan: Plan;
  /** The split's date-history events, recorded on D0. */
  readonly emailHistory: readonly LotDateEvent[];
  readonly emailResult: CalculatedResult;
  /** fixOptions for VNL-2072 after the email. */
  readonly options: FixOptionsResult;
  /** The plan after option 1 is applied. */
  readonly fixedPlan: Plan;
  readonly fixedResult: CalculatedResult;
  /** Option 1, recorded as a transfer decision on D0. */
  readonly decision: TransferDecision;
}

function runDemo(d0: IsoDate): Demo {
  const d = (n: number): IsoDate => addDays(d0, n);

  // Step 1: Load sample.
  const sample = buildSample(d0);
  const loaded = calculate(sample.plan, d0);

  // Steps 3 and 4: the change the model should write from the sample email, checked against the plan, then applied.
  const split: ChangeInput = {
    type: "lot_split",
    lot: { po: "PO-4471", part: "OPT-SR8", partner: "Lowmoor Systems (Venlo)", current_date: d(6) },
    splits: [
      { qty: 72, date: d(16) },
      { qty: 48, date: d(30) },
    ],
  };
  const validation = validateChanges(sample.plan, d0, [split]);
  if (!validation.ok) {
    throw new Error(`The sample email's split failed its checks: ${JSON.stringify(validation.checks)}`);
  }
  const resolved = validation.resolved.filter((r): r is ResolvedChange => r !== null);
  const email = applyChanges(sample.plan, resolved, d0);
  const emailResult = calculate(email.plan, d0);

  // Step 5: the fix options for VNL-2072, then Apply on the first one, recorded as a decision on D0.
  const options = fixOptions(email.plan, d0, "VNL-2072");
  const action = options.options[0]?.action;
  if (action === undefined || action.type !== "transfer") {
    throw new Error(`VNL-2072's first option is not a transfer: ${JSON.stringify(options)}`);
  }
  const fixedPlan = applyOption(email.plan, action);
  const decision: TransferDecision = {
    decisionId: "dec-1",
    at: d0,
    buildId: "VNL-2072",
    partId: action.partId,
    fromPartnerId: action.fromPartnerId,
    toPartnerId: action.toPartnerId,
    qty: action.qty,
    arrivalDate: action.arrivalDate,
    lotId: fixedPlan.lots.find((l) => l.kind === "transfer")?.id,
  };

  return {
    sample,
    loaded,
    emailPlan: email.plan,
    emailHistory: email.history,
    emailResult,
    options,
    fixedPlan,
    fixedResult: calculate(fixedPlan, d0),
    decision,
  };
}

/** The date-history events recorded after `date`, the way the since-review panel and the review count them. */
function eventsAfter(history: readonly LotDateEvent[], date: IsoDate): LotDateEvent[] {
  return history.filter((e) => toDay(e.changedAt) > toDay(date));
}

function onHand(plan: Plan, partnerId: string, partId: string): number | undefined {
  return plan.stock.find((s) => s.partnerId === partnerId && s.partId === partId)?.onHand;
}

function nameOf(list: readonly { id: string; name: string }[], id: string): string | undefined {
  return list.find((x) => x.id === id)?.name;
}

describe.each(LOAD_DAYS)("the demo on D0 = %s", (d0) => {
  const d = (n: number): IsoDate => addDays(d0, n);
  const demo = runDemo(d0);
  const { sample } = demo;
  const baselineResult = calculate(sample.baseline.plan, sample.baseline.asOf);

  // A build's headline (the board's main columns) in the shape the diff uses.
  const head = (
    status: Headline["status"],
    daysLate: number,
    gatingPart: string,
    start: number,
    siteDate: number,
  ): Headline => ({
    status,
    view: status === "AtRisk" ? "likely" : "promised",
    daysLate,
    gatingPart,
    earliestStart: d(start),
    projectedSiteDate: d(siteDate),
  });

  describe("the fix options for VNL-2072 after the sample email", () => {
    const { options } = demo;

    it("offers the Reno transfer of 56 first and first in line at Venlo second", () => {
      expect(options).toMatchObject({ buildId: "VNL-2072", partId: "OPT-SR8", partnerId: "VNL" });
      expect(options.noFixReason).toBeUndefined();
      expect(options.options.map((o) => o.id)).toEqual([
        "transfer:RNO>VNL:OPT-SR8:56",
        "first-in-line:VNL:OPT-SR8:VNL-2072",
      ]);
    });

    it("matches the shortfall arithmetic in the comment at the top of this file", () => {
      const claims = claimOrder(demo.emailPlan, "VNL", "OPT-SR8");
      expect(claims.map((c) => [c.buildId, c.required, c.needDate])).toEqual([
        ["VNL-2071", 64, d(7)],
        ["VNL-2072", 32, d(10)],
        ["VNL-2073", 16, d(14)],
        ["VNL-2074", 24, d(28)],
      ]);
      // By VNL-2072's need date, D+10, only the 40 on hand have arrived.
      const events = supplyEvents(demo.emailPlan, d0, "VNL", "OPT-SR8", "promised").events;
      const byNeedDate = events.filter((e) => toDay(e.date) <= toDay(d(10))).map((e) => e.cumulative);
      expect(byNeedDate).toEqual([40]);
      // 64 + 32 - 40 = 56, and Reno has 152 on hand with an 8-day lane to Venlo.
      expect(onHand(demo.emailPlan, "RNO", "OPT-SR8")).toBe(152);
      expect(demo.emailPlan.lanes).toContainEqual({ from: "RNO", to: "VNL", days: 8 });
    });

    it("1: ships 56 OPT-SR8 from Reno, arriving D+8, which puts VNL-2072 on time and VNL-2071 1 day late", () => {
      const ship = options.options[0];
      expect(ship.action).toEqual({
        type: "transfer",
        partId: "OPT-SR8",
        fromPartnerId: "RNO",
        toPartnerId: "VNL",
        qty: 56,
        arrivalDate: d(8),
      });
      // VNL-2073 stays 2 days late, so it is not an effect.
      expect(ship.effects).toEqual([
        { buildId: "VNL-2071", beforeDaysLate: 9, afterDaysLate: 1, beforeStatus: "Short", afterStatus: "Short" },
        { buildId: "VNL-2072", beforeDaysLate: 6, afterDaysLate: 0, beforeStatus: "Short", afterStatus: "Clear" },
      ]);
      expect(demo.emailResult.builds["VNL-2073"].views.promised.daysLate).toBe(2);
      expect(demo.fixedResult.builds["VNL-2073"].views.promised.daysLate).toBe(2);
      expect(ship).toMatchObject({
        type: "transfer",
        selectedOnTime: true,
        buildsMadeLater: 0,
        totalDaysLate: 3, // VNL-2071 1 + VNL-2073 2
        shipment: true,
      });
    });

    it("1: makes no Reno build start later, in either view", () => {
      for (const id of RENO_BUILDS) {
        for (const view of VIEWS) {
          expect(demo.fixedResult.builds[id].views[view].earliestStart, `${id}, ${view} view`).toBe(
            demo.emailResult.builds[id].views[view].earliestStart,
          );
        }
      }
    });

    it("2: puts VNL-2072 first in line for Venlo's OPT-SR8, which puts it on time and changes nothing else", () => {
      const jump = options.options[1];
      expect(jump.action).toEqual({ type: "first_in_line", partnerId: "VNL", partId: "OPT-SR8", order: ["VNL-2072"] });
      expect(jump.effects).toEqual([
        { buildId: "VNL-2072", beforeDaysLate: 6, afterDaysLate: 0, beforeStatus: "Short", afterStatus: "Clear" },
      ]);
      expect(jump).toMatchObject({
        type: "first_in_line",
        selectedOnTime: true,
        buildsMadeLater: 0,
        totalDaysLate: 11, // VNL-2071 9 + VNL-2073 2
        shipment: false,
      });
      // Every other build keeps its status and its days late in both views.
      const jumped = calculate(applyOption(demo.emailPlan, jump.action), d0);
      for (const id of Object.keys(demo.emailResult.builds).filter((b) => b !== "VNL-2072")) {
        const before = demo.emailResult.builds[id];
        const after = jumped.builds[id];
        expect(after.status, id).toBe(before.status);
        for (const view of VIEWS) {
          expect(after.views[view].daysLate, `${id}, ${view} view`).toBe(before.views[view].daysLate);
        }
      }
    });
  });

  describe("after option 1", () => {
    const builds = demo.fixedResult.builds;

    it("makes VNL-2072 Clear, starting on time on D+12", () => {
      expect(headline(builds["VNL-2072"])).toEqual(head("Clear", 0, "OPT-SR8", 12, 22));
      expect(builds["VNL-2072"].views.likely.daysLate).toBe(0);
    });

    it("leaves VNL-2071 Short, 1 day late, with its AMS-H1 site date moving from D+19 to D+20", () => {
      // 40 on hand + 56 on D+8 = 96 by D+8, which covers VNL-2071's 64. D+8 plus 2 kit days is D+10, against a planned
      // D+9.
      expect(headline(builds["VNL-2071"])).toEqual(head("Short", 1, "OPT-SR8", 10, 20));
      expect(builds["VNL-2071"].views.promised.parts["OPT-SR8"]).toMatchObject({
        required: 64,
        needDate: d(7),
        coveredDate: d(8),
        coveringSource: { kind: "lot", lotId: "TR-1", po: "TR-1" },
      });
      const plan = demo.fixedPlan.builds.find((b) => b.id === "VNL-2071");
      expect(plan).toMatchObject({ destSite: "AMS-H1", siteDate: d(19), plannedStart: d(9) });
    });

    it("leaves VNL-2073 Short, 2 days late, still waiting for the 72 on D+16", () => {
      // Its running total of 112 is more than the 96 in by D+8, so it waits for PO-4471.1 on D+16 and starts D+18.
      expect(headline(builds["VNL-2073"])).toEqual(head("Short", 2, "OPT-SR8", 18, 28));
      expect(builds["VNL-2073"].views.promised.parts["OPT-SR8"]).toMatchObject({
        coveredDate: d(16),
        coveringSource: { kind: "lot", lotId: "PO-4471.1", po: "PO-4471" },
      });
    });

    it("keeps VNL-2074 Clear and RNO-1044 At risk, 5 days late on likely dates", () => {
      expect(builds["VNL-2074"]).toMatchObject({ status: "Clear" });
      expect(builds["VNL-2074"].views.promised.daysLate).toBe(0);
      // Reno keeps 96 OPT-SR8, enough for its own builds, so RNO-1044 is still held up only by Kestrand's PDUs.
      expect(headline(builds["RNO-1044"])).toEqual(head("AtRisk", 5, "PDU-3P", 38, 49));
      for (const id of ["RNO-1041", "RNO-1042", "RNO-1043"]) {
        expect(builds[id].status, id).toBe("Clear");
      }
    });

    it("takes 56 OPT-SR8 off Reno's stock, leaving 96, and adds transfer lot TR-1 of 56 at Venlo on D+8", () => {
      expect(onHand(demo.fixedPlan, "RNO", "OPT-SR8")).toBe(96);
      expect(onHand(demo.fixedPlan, "VNL", "OPT-SR8")).toBe(40);
      const transfers = demo.fixedPlan.lots.filter((l) => l.kind === "transfer");
      expect(transfers).toEqual([
        {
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
        },
      ]);
      expect(demo.decision.lotId).toBe("TR-1");
    });
  });

  describe("the since-review panel right after load", () => {
    // On D-7 every build was Clear. Today only RNO-1044 differs: PO-4480 now arrives D+27, and Kestrand's median of 9
    // days late puts its PDUs on D+36 on likely dates. Plus 2 kit days is D+38, against a planned D+33: 5 days late,
    // so At risk, and its LAX-H3 site date moves from D+44 to D+49.
    //
    // The baseline headline of a Clear build is its promised view. There, RNO-1044's latest-covered part was SRV-C4 on
    // D+24 (PO-4460), later than PDU-3P on D+20. Its headline now is the likely view, gated by PDU-3P, so the gating
    // part counts as changed too.
    //
    // VNL-2073's gating part also moved, from CBL-DAC (on PO-4478, D+12, before 40 of them arrived early) to OPT-SR8
    // (D+6). It is Clear on both sides, and a Clear build's gating part holds nothing up, so the panel leaves it out.
    const entries = diff(baselineResult, demo.loaded);

    it("lists exactly one build: RNO-1044, from Clear to At risk", () => {
      expect(entries).toEqual<BuildDiff[]>([
        {
          buildId: "RNO-1044",
          before: head("Clear", 0, "SRV-C4", 33, 44),
          after: head("AtRisk", 5, "PDU-3P", 38, 49),
          changed: ["status", "daysLate", "gatingPart"],
        },
      ]);
    });

    it("leaves out VNL-2073, whose gating part moved while it stayed Clear", () => {
      expect(headline(baselineResult.builds["VNL-2073"])).toMatchObject({ status: "Clear", gatingPart: "CBL-DAC" });
      expect(headline(demo.loaded.builds["VNL-2073"])).toMatchObject({ status: "Clear", gatingPart: "OPT-SR8" });
    });

    it("lists one date change since the review: PO-4480 from D+20 to D+27 on D-3", () => {
      expect(sample.baseline.publishedAt).toBe(d(-7));
      // PO-4480's earlier move, D+13 to D+20 on D-12, was already in the D-7 review.
      expect(eventsAfter(sample.history, sample.baseline.publishedAt)).toEqual([
        { lotId: "PO-4480", po: "PO-4480", oldDate: d(20), newDate: d(27), changedAt: d(-3) },
      ]);
    });

    it("can call D+27 PO-4480's third date, the one that covers RNO-1044's gating part", () => {
      const events = sample.history.filter((e) => e.po === "PO-4480");
      const dates = [...new Set(events.flatMap((e) => [e.oldDate, e.newDate]))];
      expect(dates).toEqual([d(13), d(20), d(27)]);
      expect(dates.indexOf(d(27)) + 1).toBe(3);
      // The changed lot is the one behind RNO-1044's headline gating part, so the panel shows it with the build.
      const likely = demo.loaded.builds["RNO-1044"].views.likely;
      expect(likely.parts[likely.gatingPart].coveringSource).toEqual({ kind: "lot", lotId: "PO-4480", po: "PO-4480" });
    });
  });

  describe("the demo review after the email and option 1", () => {
    // Against the D-7 baseline, with the split's date events and the transfer decision both recorded on D0:
    //   - Changes: RNO-1044 at risk (as in the since-review panel), VNL-2071 1 day late and VNL-2073 2 days late.
    //     VNL-2072 is Clear on both sides and is not listed, and neither are VNL-2074 and the other Reno builds.
    //     VNL-2073's gating part was CBL-DAC on D-7 (see the panel above) and is OPT-SR8 now.
    //   - Asks:
    //       Prismline Optics, PO-4471: VNL-2073 is Short and its gating OPT-SR8 is covered by PO-4471.1, a row of the
    //       split recorded on D0. VNL-2071 is covered by TR-1, a transfer with no supplier date, so it adds nothing.
    //       PO-4471.2 covers no held-up build, so it isn't listed.
    //       Kestrand Power, PO-4480: RNO-1044 is At risk, and its likely gating PDU-3P is covered by PO-4480, which
    //       moved on D-3.
    //       Basalt Integration (Reno): ship the 56 optics of the transfer decision made on D0.
    const history = [...sample.history, ...demo.emailHistory];
    const asks = reviewAsks({
      plan: demo.fixedPlan,
      result: demo.fixedResult,
      baselineDate: sample.baseline.publishedAt,
      history,
      transfers: [demo.decision],
    });

    it("counts the D-3 move of PO-4480 and the two split rows of PO-4471 from D0 as changes since the review", () => {
      expect(eventsAfter(history, sample.baseline.publishedAt).map((e) => [e.lotId, e.oldDate, e.newDate, e.changedAt]))
        .toEqual([
          ["PO-4480", d(20), d(27), d(-3)],
          ["PO-4471.1", d(6), d(16), d0],
          ["PO-4471.2", d(6), d(30), d0],
        ]);
    });

    it("lists RNO-1044 at risk and VNL-2071 and VNL-2073 late, and nothing else", () => {
      expect(diff(baselineResult, demo.fixedResult)).toEqual<BuildDiff[]>([
        {
          buildId: "RNO-1044",
          before: head("Clear", 0, "SRV-C4", 33, 44),
          after: head("AtRisk", 5, "PDU-3P", 38, 49),
          changed: ["status", "daysLate", "gatingPart"],
        },
        {
          buildId: "VNL-2071",
          before: head("Clear", 0, "OPT-SR8", 9, 19),
          after: head("Short", 1, "OPT-SR8", 10, 20),
          changed: ["status", "daysLate"],
        },
        {
          buildId: "VNL-2073",
          before: head("Clear", 0, "CBL-DAC", 16, 26),
          after: head("Short", 2, "OPT-SR8", 18, 28),
          changed: ["status", "daysLate", "gatingPart"],
        },
      ]);
      expect(baselineResult.builds["VNL-2072"].status).toBe("Clear");
      expect(demo.fixedResult.builds["VNL-2072"].status).toBe("Clear");
    });

    it("asks Prismline to confirm PO-4471, Kestrand to confirm PO-4480 and Basalt to ship the 56 optics", () => {
      expect(asks).toEqual<Ask[]>([
        { kind: "confirm_dates", supplierId: "PRISMLINE", po: "PO-4471", lotIds: ["PO-4471.1"], buildIds: ["VNL-2073"] },
        { kind: "confirm_dates", supplierId: "KESTRAND", po: "PO-4480", lotIds: ["PO-4480"], buildIds: ["RNO-1044"] },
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
      // The names the review writes them to, as in IDEA.md's step 6.
      const plan = demo.fixedPlan;
      expect(
        asks.map((a) => (a.kind === "ship" ? nameOf(plan.partners, a.fromPartnerId) : nameOf(plan.suppliers, a.supplierId))),
      ).toEqual(["Prismline Optics", "Kestrand Power", "Basalt Integration"]);
    });
  });

  describe("a Short build with no fix", () => {
    // Partner A has 2 kit days and no transfer lanes. It has 4 of part P on hand and a lot of 4 more on D+20. Each rack
    // needs 1 P.
    //   B-1, priority 1, 4 racks, planned D+10: needs 4 by D+8. The 4 on hand cover it on D0, so it is on time.
    //   B-2, priority 2, 4 racks, planned D+12: running total 8, reached when the lot lands on D+20. Plus 2 kit days
    //   is D+22, so it is 10 days late and Short.
    // B-2 is short 8 - 4 = 4 by its need date, but no other partner can ship to A, and the only build ahead of it, B-1,
    // has a higher priority, so B-2 can't jump it.
    const plan: Plan = {
      partners: [{ id: "A", name: "Partner A", city: "Anytown", kitDays: 2 }],
      lanes: [],
      suppliers: [{ id: "S1", name: "Supplier 1" }],
      parts: [{ id: "P", description: "Part P", supplierId: "S1" }],
      rackTypes: [{ id: "R", name: "Rack", bom: [{ partId: "P", qtyPerRack: 1 }] }],
      builds: [
        { id: "B-1", partnerId: "A", rackTypeId: "R", racks: 4, plannedStart: d(10), destSite: "SITE-1",
          siteDate: d(20), priority: 1, label: "Customer launch" },
        { id: "B-2", partnerId: "A", rackTypeId: "R", racks: 4, plannedStart: d(12), destSite: "SITE-1",
          siteDate: d(22), priority: 2, label: "Growth" },
      ],
      stock: [{ partnerId: "A", partId: "P", onHand: 4 }],
      lots: [
        { id: "PO-1", po: "PO-1", kind: "supplier", supplierId: "S1", partId: "P", partnerId: "A", qtyOpen: 4,
          date: d(20), firstPromised: d(20), status: "open" },
      ],
      receipts: [],
      firstInLine: [],
    };

    it("has B-1 Clear and B-2 Short, 10 days late", () => {
      const result = calculate(plan, d0);
      expect(headline(result.builds["B-1"])).toMatchObject({ status: "Clear", daysLate: 0 });
      expect(headline(result.builds["B-2"])).toEqual(head("Short", 10, "P", 22, 32));
    });

    it("returns no options and says why in plain words", () => {
      expect(fixOptions(plan, d0, "B-2")).toEqual<FixOptionsResult>({
        buildId: "B-2",
        partId: "P",
        partnerId: "A",
        options: [],
        noFixReason: "No other partner has a transfer lane to A, and no lower-priority build is ahead of B-2 for P.",
      });
    });
  });

  describe("the engine's timing on the sample (Requirement 22.8)", () => {
    // One run is what the app does after the email: calculate the plan, then the fix options of every Short build.
    // VNL-2071 gets 1 option (a transfer of 64 - 40 = 24), VNL-2072 gets 2 and VNL-2073 gets 1 (a transfer of
    // 112 - 40 = 72), so a run returns 4 options.
    const plan = demo.emailPlan;
    const run = (): number => {
      const result = calculate(plan, d0);
      let count = 0;
      for (const id of Object.keys(result.builds)) {
        if (result.builds[id].status === "Short") count += fixOptions(plan, d0, id).options.length;
      }
      return count;
    };
    // Alone, the batch medians are about 1.1 to 1.4 ms. When the whole unit project runs, the property tests in the
    // other workers compete for the CPU, and the medians measured 3.3 to 4.2 ms. So the test warms the JIT up with 20
    // runs, then times 3 batches of 50 runs and checks the fastest batch's median. Each batch is a full median of 50
    // runs against the same 5 ms limit. The extra batches give a short burst of load elsewhere on the machine three
    // chances to pass instead of one.
    const WARM_UP_RUNS = 20;
    const BATCHES = 3;
    const RUNS_PER_BATCH = 50;
    const LIMIT_MS = 5;

    const timeBatch = (): number => {
      const times: number[] = [];
      let options = 0;
      for (let i = 0; i < RUNS_PER_BATCH; i++) {
        const start = performance.now();
        options += run();
        times.push(performance.now() - start);
      }
      // Using the results keeps the runs from being optimized away.
      expect(options).toBe(4 * RUNS_PER_BATCH);
      times.sort((a, b) => a - b);
      return (times[RUNS_PER_BATCH / 2 - 1] + times[RUNS_PER_BATCH / 2]) / 2;
    };

    it(`calculates the sample and every Short build's options in under ${LIMIT_MS} ms, median of ${RUNS_PER_BATCH} runs`, () => {
      for (let i = 0; i < WARM_UP_RUNS; i++) expect(run()).toBe(4);

      const medians: number[] = [];
      for (let b = 0; b < BATCHES; b++) medians.push(timeBatch());

      const fastest = Math.min(...medians);
      const shown = medians.map((m) => m.toFixed(2)).join(", ");
      expect(fastest, `fastest of ${BATCHES} batch medians (${shown}), ${RUNS_PER_BATCH} runs each, in ms`)
        .toBeLessThan(LIMIT_MS);
    });
  });
});
