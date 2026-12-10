import { describe, expect, it } from "vitest";
import { calculate, claimOrder } from "../../src/engine/calculate";
import { addDays, maxDate } from "../../src/engine/dates";
import { likelyDate, likelyDelay } from "../../src/engine/likely";
import type { CalculatedResult, IsoDate, Lot, Plan, Status } from "../../src/engine/types";
import { buildSample } from "../../src/sample/sample";

// Pinned engine results for the loaded sample and its D-7 baseline, from the expected results table in IDEA.md.
// Dates are written D+n, n days after the load day D0. Every check runs for two load days, so a result that only
// holds for one calendar (a month end, a leap year) shows up.
//
// Why RNO-1044 is At risk, worked out by hand from the sample data:
//   - Every rack type uses 2 PDU-3P per rack, and Reno has 14 PDU-3P on hand.
//   - Reno's builds claim PDU-3P in need-date order. The need date is the planned start minus 2 kit days.
//       RNO-1041, 4 racks, needs 8 by D+6.
//       RNO-1042, 2 racks, needs 4 by D+13.
//       RNO-1043, 1 rack, needs 2 by D+20.
//     That is 8 + 4 + 2 = 14, so the 14 on hand are used up.
//   - RNO-1044, 3 racks, needs 6 by D+31. They have to come from PO-4480's 12 from Kestrand Power.
//   - On promised dates PO-4480 arrives D+27. Plus 2 kit days is D+29, before the planned start of D+33, so the
//     build is on time.
//   - Kestrand's last 8 lots were 0, 0, 6, 9, 9, 10, 12 and 16 days late. The median is 9, so PO-4480's likely date
//     is D+27 plus 9 days, D+36. Plus 2 kit days is D+38. The planned start is D+33, so the build is 5 days late on
//     likely dates, and its LAX-H3 site date moves from D+44 to D+49.
//   - RNO-1044's other parts are all covered by D+24 (the 96 SRV-C4 on PO-4460), so PDU-3P is the gating part.
//   - The other four suppliers have a median of 0 days late, so no other lot moves on likely dates.
//
// Why every build was Clear on D-7: PO-4480 was still promised for D+20. Its likely date was D+29, plus 2 kit days
// is D+31, still before D+33.

// The load days the checks run for. February 2027 has 28 days, so D+2 of the second one is already in March.
const LOAD_DAYS = ["2026-12-09", "2027-02-27"] as const;

// Every build's planned start and site date as day offsets from D0, from the builds table in IDEA.md.
const BUILDS = [
  { id: "RNO-1041", start: 8, site: 20 },
  { id: "RNO-1042", start: 15, site: 26 },
  { id: "RNO-1043", start: 22, site: 33 },
  { id: "RNO-1044", start: 33, site: 44 },
  { id: "VNL-2071", start: 9, site: 19 },
  { id: "VNL-2072", start: 12, site: 22 },
  { id: "VNL-2073", start: 16, site: 26 },
  { id: "VNL-2074", start: 30, site: 40 },
] as const;

// Each supplier's likely delay in days, from the supplier records table in IDEA.md.
const LIKELY_DELAYS = [
  { supplierId: "VARNHOLM", delay: 0 },
  { supplierId: "MARROW-BAY", delay: 0 },
  { supplierId: "PRISMLINE", delay: 0 },
  { supplierId: "KESTRAND", delay: 9 },
  { supplierId: "KETTLE-CREEK", delay: 0 },
] as const;

const VIEWS = ["promised", "likely"] as const;

function statuses(result: CalculatedResult): Record<string, Status> {
  return Object.fromEntries(Object.values(result.builds).map((b) => [b.buildId, b.status]));
}

function lot(plan: Plan, id: string): Lot {
  const found = plan.lots.find((l) => l.id === id);
  if (found === undefined) throw new Error(`No lot ${id}`);
  return found;
}

describe.each(LOAD_DAYS)("the sample loaded on D0 = %s", (d0) => {
  const d = (n: number): IsoDate => addDays(d0, n);
  const sample = buildSample(d0);
  const { plan } = sample;
  const result = calculate(plan, d0);

  describe("after load", () => {
    it("has the 8 builds from IDEA.md with their planned starts and site dates", () => {
      expect(plan.builds.map((b) => [b.id, b.plannedStart, b.siteDate])).toEqual(
        BUILDS.map((b) => [b.id, d(b.start), d(b.site)]),
      );
      expect(result.asOf).toBe(d0);
    });

    it("has 7 builds Clear and RNO-1044 At risk", () => {
      expect(statuses(result)).toEqual(
        Object.fromEntries(BUILDS.map((b) => [b.id, b.id === "RNO-1044" ? "AtRisk" : "Clear"])),
      );
    });

    it("keeps RNO-1044 on time on promised dates", () => {
      const promised = result.builds["RNO-1044"].views.promised;
      expect(promised).toMatchObject({
        earliestStart: d(33),
        daysLate: 0,
        projectedSiteDate: d(44),
        gatingPart: "PDU-3P",
      });
      expect(promised.parts["PDU-3P"]).toMatchObject({ required: 6, needDate: d(31), coveredDate: d(27) });
    });

    it("makes RNO-1044 5 days late on likely dates, held up by PDU-3P", () => {
      const likely = result.builds["RNO-1044"].views.likely;
      expect(likely).toMatchObject({
        earliestStart: d(38),
        daysLate: 5,
        projectedSiteDate: d(49),
        gatingPart: "PDU-3P",
      });
      expect(likely.parts["PDU-3P"]).toMatchObject({
        required: 6,
        needDate: d(31),
        coveredDate: d(36),
        pastDueLots: [],
      });
    });

    it("covers RNO-1044's likely PDU-3P with PO-4480, 9 days after its promised date", () => {
      const coverage = result.builds["RNO-1044"].views.likely.parts["PDU-3P"];
      expect(coverage.coveringSource).toEqual({ kind: "lot", lotId: "PO-4480", po: "PO-4480" });

      const po4480 = lot(plan, "PO-4480");
      expect(po4480).toMatchObject({
        kind: "supplier",
        supplierId: "KESTRAND",
        partId: "PDU-3P",
        partnerId: "RNO",
        qtyOpen: 12,
        date: d(27),
      });
      expect(likelyDelay(plan.receipts, "KESTRAND")).toBe(9);
      expect(likelyDate(po4480, plan.receipts)).toBe(d(36));
    });

    it.each(BUILDS.filter((b) => b.id !== "RNO-1044"))(
      "keeps $id Clear and on time in both views",
      ({ id, start, site }) => {
        const build = result.builds[id];
        expect(build.status).toBe("Clear");
        for (const view of VIEWS) {
          expect(build.views[view], `${id}, ${view} view`).toMatchObject({
            earliestStart: d(start),
            daysLate: 0,
            projectedSiteDate: d(site),
          });
        }
      },
    );

    it("matches the PDU-3P arithmetic in the comment at the top of this file", () => {
      expect(plan.stock.find((s) => s.partnerId === "RNO" && s.partId === "PDU-3P")?.onHand).toBe(14);
      expect(claimOrder(plan, "RNO", "PDU-3P").map((c) => [c.buildId, c.required, c.needDate])).toEqual([
        ["RNO-1041", 8, d(6)],
        ["RNO-1042", 4, d(13)],
        ["RNO-1043", 2, d(20)],
        ["RNO-1044", 6, d(31)],
      ]);
      // The first three builds use up the 14 on hand.
      for (const id of ["RNO-1041", "RNO-1042", "RNO-1043"]) {
        expect(result.builds[id].views.likely.parts["PDU-3P"], id).toMatchObject({
          coveredDate: d0,
          coveringSource: { kind: "stock" },
        });
      }
      // RNO-1044's other parts are covered by D+24 at the latest, so PDU-3P is the gating part.
      const others = Object.entries(result.builds["RNO-1044"].views.likely.parts)
        .filter(([partId]) => partId !== "PDU-3P")
        .map(([, coverage]) => coverage.coveredDate);
      expect(others.every((date) => date !== null)).toBe(true);
      expect(maxDate(d0, ...others.filter((date) => date !== null))).toBe(d(24));
    });
  });

  describe("the D-7 baseline", () => {
    const { baseline } = sample;
    const baselineResult = calculate(baseline.plan, baseline.asOf);

    it("is calculated as of D-7", () => {
      expect(baseline.asOf).toBe(d(-7));
      expect(baselineResult.asOf).toBe(d(-7));
    });

    it("has all 8 builds Clear and on time in both views", () => {
      expect(statuses(baselineResult)).toEqual(Object.fromEntries(BUILDS.map((b) => [b.id, "Clear"])));
      for (const { id, start } of BUILDS) {
        for (const view of VIEWS) {
          expect(baselineResult.builds[id].views[view], `${id}, ${view} view`).toMatchObject({
            earliestStart: d(start),
            daysLate: 0,
          });
        }
      }
    });

    it("had RNO-1044's likely PDU-3P on D+29, when PO-4480 was promised for D+20", () => {
      expect(lot(baseline.plan, "PO-4480").date).toBe(d(20));
      expect(baselineResult.builds["RNO-1044"].views.likely.parts["PDU-3P"].coveredDate).toBe(d(29));
    });
  });

  describe("PO-4480's date history", () => {
    it("has two date changes: D+13 to D+20 on D-12, then D+20 to D+27 on D-3", () => {
      const events = sample.history.filter((e) => e.lotId === "PO-4480");
      expect(events.map((e) => [e.oldDate, e.newDate, e.changedAt])).toEqual([
        [d(13), d(20), d(-12)],
        [d(20), d(27), d(-3)],
      ]);
    });

    it("gives PO-4480 three dates, the last of which is its promised date", () => {
      const events = sample.history.filter((e) => e.lotId === "PO-4480");
      const dates = [...new Set(events.flatMap((e) => [e.oldDate, e.newDate]))];
      expect(dates).toEqual([d(13), d(20), d(27)]);
      expect(lot(plan, "PO-4480")).toMatchObject({ firstPromised: d(13), date: d(27) });
    });
  });

  describe("supplier records", () => {
    it("covers every supplier in the sample", () => {
      expect(plan.suppliers.map((s) => s.id)).toEqual(LIKELY_DELAYS.map((s) => s.supplierId));
    });

    it.each(LIKELY_DELAYS)("gives $supplierId a likely delay of $delay days", ({ supplierId, delay }) => {
      expect(likelyDelay(plan.receipts, supplierId)).toBe(delay);
    });
  });
});
