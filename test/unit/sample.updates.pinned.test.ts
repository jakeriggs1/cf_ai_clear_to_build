import { describe, expect, it } from "vitest";
import { applyChanges } from "../../src/engine/apply";
import { calculate, claimOrder, supplyEvents, VIEWS } from "../../src/engine/calculate";
import type { ChangeInput, ResolvedChange, ValidationResult } from "../../src/engine/changes";
import { addDays } from "../../src/engine/dates";
import type { CalculatedResult, IsoDate, Plan } from "../../src/engine/types";
import { coerceNumbers, validateChanges } from "../../src/engine/validate";
import { buildSample } from "../../src/sample/sample";

// Pinned engine results for the two sample updates in IDEA.md: the sample email from Prismline Optics, which splits
// PO-4471, and the second sample message, "Kestrand says PO-4480 now arrives D+34". Dates are written D+n, n days
// after the load day D0. Every check runs for two load days, so a result that only holds for one calendar shows up.
//
// Each update goes through the same path the app uses: the change as the model would write it (a ChangeInput), then
// validateChanges against the loaded plan, then applyChanges with the resolved change, then calculate on the new plan.
//
// Why the split makes three Venlo builds late, worked out by hand from the sample data:
//   - Venlo (Lowmoor Systems) has 40 OPT-SR8 on hand. Its open lots of OPT-SR8 are PO-4471 (120 due D+6) and
//     PO-4488 (96 due D+27).
//   - The email splits PO-4471 into 72 on D+16 (row PO-4471.1) and 48 on D+30 (row PO-4471.2). So Venlo has only
//     the 40 on the shelf until the 72 land on D+16.
//   - Venlo's builds claim OPT-SR8 in need-date order. The need date is the planned start minus 2 kit days.
//       VNL-2071, 1 network spine rack x 64, needs 64 by D+7.
//       VNL-2072, 4 compute racks x 8, needs 32 by D+10.
//       VNL-2073, 2 storage racks x 8, needs 16 by D+14.
//       VNL-2074, 3 compute racks x 8, needs 24 by D+28.
//   - The three earliest builds need 64 + 32 + 16 = 112. The 40 on hand don't cover even VNL-2071's 64. On D+16
//     supply reaches 40 + 72 = 112, which covers all three at once. Plus 2 kit days, the earliest start of each is
//     D+18:
//       VNL-2071 planned D+9, so 9 days late. Its AMS-H1 site date moves from D+19 to D+28.
//       VNL-2072 planned D+12, so 6 days late. Its FRA-H2 site date moves from D+22 to D+28.
//       VNL-2073 planned D+16, so 2 days late. Its AMS-H1 site date moves from D+26 to D+28.
//   - Their other parts are all covered by D+7 at the latest (the 160 SRV-C4 on PO-4465), so OPT-SR8 is the gating
//     part of all three.
//   - VNL-2074 brings the running need to 136. PO-4488's 96 on D+27 take supply to 208, so it is covered on D+27.
//     Plus 2 kit days is D+29, before its planned start of D+30, so it stays Clear.
//   - Every supplier that ships to Venlo has a median of 0 days late, so the likely view is the same as the promised
//     one there.
//   - Reno's supply and builds are untouched, so every Reno result is the same as after load, and RNO-1044 stays At
//     risk because of Kestrand's record.
//
// Why the second message makes RNO-1044 Short:
//   - Reno's 14 PDU-3P on hand go to RNO-1041, RNO-1042 and RNO-1043 (8 + 4 + 2). RNO-1044's 6 come from PO-4480.
//   - PO-4480 moves from D+27 to D+34. Plus 2 kit days is D+36, after the planned start of D+33. So RNO-1044 is 3
//     days late on promised dates, and its LAX-H3 site date moves from D+44 to D+47.

// The load days the checks run for. February 2027 has 28 days, so D+2 of the second one is already in March.
const LOAD_DAYS = ["2026-12-09", "2027-02-27"] as const;

const RENO_BUILDS = ["RNO-1041", "RNO-1042", "RNO-1043", "RNO-1044"] as const;

// The three Venlo builds the split makes late, from step 4 of the demo script in IDEA.md. Dates are day offsets.
const LATE_VENLO_BUILDS = [
  { id: "VNL-2071", start: 9, siteDate: 19, site: "AMS-H1", daysLate: 9 },
  { id: "VNL-2072", start: 12, siteDate: 22, site: "FRA-H2", daysLate: 6 },
  { id: "VNL-2073", start: 16, siteDate: 26, site: "AMS-H1", daysLate: 2 },
] as const;

/** One update taken through the app's path: validate, apply what resolved, recalculate. */
interface Updated {
  readonly validation: ValidationResult;
  readonly resolved: ResolvedChange[];
  readonly plan: Plan;
  readonly result: CalculatedResult;
}

function update(plan: Plan, asOf: IsoDate, change: ChangeInput): Updated {
  const validation = validateChanges(plan, asOf, [change]);
  const resolved = validation.resolved.filter((r): r is ResolvedChange => r !== null);
  const next = applyChanges(plan, resolved, asOf).plan;
  return { validation, resolved, plan: next, result: calculate(next, asOf) };
}

describe.each(LOAD_DAYS)("the sample updates on D0 = %s", (d0) => {
  const d = (n: number): IsoDate => addDays(d0, n);
  const sample = buildSample(d0);
  const loaded = calculate(sample.plan, d0);

  describe("the sample email's split of PO-4471", () => {
    // The change the model should write from the sample email.
    const splitChange: ChangeInput = {
      type: "lot_split",
      lot: { po: "PO-4471", part: "OPT-SR8", partner: "Lowmoor Systems (Venlo)", current_date: d(6) },
      splits: [
        { qty: 72, date: d(16) },
        { qty: 48, date: d(30) },
      ],
    };
    const expectedResolved: ResolvedChange = {
      type: "lot_split",
      lotId: "PO-4471",
      splits: [
        { qty: 72, date: d(16) },
        { qty: 48, date: d(30) },
      ],
    };
    const after = update(sample.plan, d0, splitChange);

    it("passes validateChanges with no checks and resolves to a split of PO-4471", () => {
      expect(after.validation.checks).toEqual([]);
      expect(after.validation.ok).toBe(true);
      expect(after.validation.resolved).toEqual([expectedResolved]);
    });

    it("replaces PO-4471 with PO-4471.1 (72 on D+16) and PO-4471.2 (48 on D+30)", () => {
      const rows = after.plan.lots.filter((l) => l.po === "PO-4471");
      expect(rows.map((l) => [l.id, l.qtyOpen, l.date, l.partnerId])).toEqual([
        ["PO-4471.1", 72, d(16), "VNL"],
        ["PO-4471.2", 48, d(30), "VNL"],
      ]);
    });

    it.each(LATE_VENLO_BUILDS)(
      "makes $id Short, $daysLate days late, gated by OPT-SR8 with an earliest start of D+18",
      ({ id, start, siteDate, site, daysLate }) => {
        const build = after.plan.builds.find((b) => b.id === id);
        expect(build).toMatchObject({ plannedStart: d(start), destSite: site, siteDate: d(siteDate) });

        const result = after.result.builds[id];
        expect(result.status).toBe("Short");
        for (const view of VIEWS) {
          expect(result.views[view], `${id}, ${view} view`).toMatchObject({
            earliestStart: d(18),
            daysLate,
            projectedSiteDate: d(28),
            gatingPart: "OPT-SR8",
          });
          expect(result.views[view].parts["OPT-SR8"], `${id}, ${view} view`).toMatchObject({
            needDate: d(start - 2),
            coveredDate: d(16),
            coveringSource: { kind: "lot", lotId: "PO-4471.1", po: "PO-4471" },
          });
        }
      },
    );

    it("keeps VNL-2074 Clear, with its optics from PO-4488 on D+27", () => {
      const result = after.result.builds["VNL-2074"];
      expect(result.status).toBe("Clear");
      for (const view of VIEWS) {
        expect(result.views[view], `VNL-2074, ${view} view`).toMatchObject({
          earliestStart: d(30),
          daysLate: 0,
          projectedSiteDate: d(40),
        });
        expect(result.views[view].parts["OPT-SR8"], `VNL-2074, ${view} view`).toMatchObject({
          required: 24,
          coveredDate: d(27),
          coveringSource: { kind: "lot", lotId: "PO-4488", po: "PO-4488" },
        });
      }
    });

    it("leaves every Reno build as it was after load, with RNO-1044 still At risk", () => {
      for (const id of RENO_BUILDS) {
        expect(after.result.builds[id], id).toEqual(loaded.builds[id]);
      }
      expect(after.result.builds["RNO-1044"].status).toBe("AtRisk");
    });

    it("matches the Venlo arithmetic in the comment at the top of this file", () => {
      expect(after.plan.stock.find((s) => s.partnerId === "VNL" && s.partId === "OPT-SR8")?.onHand).toBe(40);

      const claims = claimOrder(after.plan, "VNL", "OPT-SR8");
      expect(claims.map((c) => [c.buildId, c.required, c.needDate])).toEqual([
        ["VNL-2071", 64, d(7)],
        ["VNL-2072", 32, d(10)],
        ["VNL-2073", 16, d(14)],
        ["VNL-2074", 24, d(28)],
      ]);
      expect(claims.slice(0, 3).reduce((total, c) => total + c.required, 0)).toBe(112);

      // 40 on the shelf until the 72 land on D+16, which makes 112.
      const events = supplyEvents(after.plan, d0, "VNL", "OPT-SR8", "promised").events;
      expect(events.map((e) => [e.date, e.qty, e.cumulative])).toEqual([
        [d0, 40, 40],
        [d(16), 72, 112],
        [d(27), 96, 208],
        [d(30), 48, 256],
      ]);

      // The three builds' other parts are covered by D+7 at the latest, so OPT-SR8 gates them.
      for (const { id } of LATE_VENLO_BUILDS) {
        const others = Object.entries(after.result.builds[id].views.promised.parts)
          .filter(([partId]) => partId !== "OPT-SR8")
          .map(([, coverage]) => coverage.coveredDate);
        expect(others.every((date) => date !== null && date <= d(7)), id).toBe(true);
      }
    });

    it("passes the same way with the partner given only as Venlo", () => {
      const venloOnly = update(sample.plan, d0, {
        ...splitChange,
        lot: { po: "PO-4471", part: "OPT-SR8", partner: "Venlo", current_date: d(6) },
      });
      expect(venloOnly.validation.checks).toEqual([]);
      expect(venloOnly.validation.ok).toBe(true);
      expect(venloOnly.resolved).toEqual([expectedResolved]);
      expect(venloOnly.result).toEqual(after.result);
    });

    it("passes the same way with the quantities written as strings, after coerceNumbers", () => {
      const raw: unknown = {
        ...splitChange,
        splits: [
          { qty: "72", date: d(16) },
          { qty: "48", date: d(30) },
        ],
      };
      // Without coercion, both string quantities fail.
      const uncoerced = validateChanges(sample.plan, d0, [raw as ChangeInput]);
      expect(uncoerced.checks.map((c) => [c.code, c.field])).toEqual([
        ["QTY_NOT_POSITIVE_INT", "splits[0].qty"],
        ["QTY_NOT_POSITIVE_INT", "splits[1].qty"],
      ]);

      const coerced = update(sample.plan, d0, coerceNumbers(raw) as ChangeInput);
      expect(coerced.validation.checks).toEqual([]);
      expect(coerced.validation.ok).toBe(true);
      expect(coerced.resolved).toEqual([expectedResolved]);
      expect(coerced.result).toEqual(after.result);
    });
  });

  describe("the second sample message: PO-4480 now arrives D+34", () => {
    // The change the model should write from "Kestrand says PO-4480 now arrives D+34".
    const dateChange: ChangeInput = { type: "lot_date", lot: { po: "PO-4480" }, new_date: d(34) };
    const after = update(sample.plan, d0, dateChange);

    it("is the message the sample offers", () => {
      expect(sample.secondSampleMessage).toMatch(/^Kestrand says PO-4480 now arrives /);
      expect(sample.chips).toContain(sample.secondSampleMessage);
    });

    it("passes validateChanges with no checks and resolves to a date change of PO-4480", () => {
      expect(after.validation.checks).toEqual([]);
      expect(after.validation.ok).toBe(true);
      expect(after.validation.resolved).toEqual([{ type: "lot_date", lotId: "PO-4480", newDate: d(34) }]);
    });

    it("makes RNO-1044 Short: late on promised dates, PDU-3P covered D+34, earliest start D+36, 3 days late", () => {
      const result = after.result.builds["RNO-1044"];
      expect(result.status).toBe("Short");
      expect(result.views.promised).toMatchObject({
        earliestStart: d(36),
        daysLate: 3,
        projectedSiteDate: d(47),
        gatingPart: "PDU-3P",
      });
      expect(result.views.promised.parts["PDU-3P"]).toMatchObject({
        required: 6,
        needDate: d(31),
        coveredDate: d(34),
        coveringSource: { kind: "lot", lotId: "PO-4480", po: "PO-4480" },
      });
    });

    it("leaves every other build as it was after load", () => {
      for (const id of Object.keys(loaded.builds).filter((b) => b !== "RNO-1044")) {
        expect(after.result.builds[id], id).toEqual(loaded.builds[id]);
      }
    });
  });
});
