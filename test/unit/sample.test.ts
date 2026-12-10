import { describe, expect, it } from "vitest";
import { addDays, daysBetween } from "../../src/engine/dates";
import { daysLateAtReceipt } from "../../src/engine/likely";
import type { Plan } from "../../src/engine/types";
import { buildSample } from "../../src/sample/sample";
import { formatDateLong, formatDateShort } from "../../src/text/format";

const D0 = "2026-12-09";
const sample = buildSample(D0);
const { plan } = sample;
const d = (n: number) => addDays(D0, n);

function lot(p: Plan, id: string) {
  const found = p.lots.find((l) => l.id === id);
  if (found === undefined) throw new Error(`No lot ${id}`);
  return found;
}

function onHand(p: Plan, partnerId: string, partId: string): number | undefined {
  return p.stock.find((s) => s.partnerId === partnerId && s.partId === partId)?.onHand;
}

describe("formatDateLong and formatDateShort", () => {
  it("write the weekday, month and day", () => {
    expect(formatDateLong("2026-12-15")).toBe("Tuesday, December 15");
    expect(formatDateShort("2026-12-17")).toBe("Thu Dec 17");
    expect(formatDateLong("2027-01-08")).toBe("Friday, January 8");
    expect(formatDateShort("2027-01-08")).toBe("Fri Jan 8");
  });

  it("throw on a date that isn't a real calendar date", () => {
    expect(() => formatDateLong("2026-02-30")).toThrow();
    expect(() => formatDateShort("Dec 17")).toThrow();
  });
});

describe("buildSample", () => {
  it("has the counts from IDEA.md", () => {
    expect(plan.partners).toHaveLength(2);
    expect(plan.lanes).toHaveLength(2);
    expect(plan.suppliers).toHaveLength(5);
    expect(plan.parts).toHaveLength(12);
    expect(plan.rackTypes.map((r) => r.id)).toEqual(["CMP-G4", "STO-G2", "NET-S3"]);
    expect(plan.builds).toHaveLength(8);
    expect(plan.lots).toHaveLength(11);
    expect(plan.lots.every((l) => l.status === "open" && l.kind === "supplier")).toBe(true);
    expect(plan.receipts).toHaveLength(40);
    for (const supplier of plan.suppliers) {
      expect(plan.receipts.filter((r) => r.supplierId === supplier.id)).toHaveLength(8);
    }
    expect(plan.firstInLine).toEqual([]);
  });

  it("sets the partners, lanes and spot-checked rows from IDEA.md", () => {
    expect(plan.partners).toEqual([
      { id: "RNO", name: "Basalt Integration", city: "Reno", kitDays: 2 },
      { id: "VNL", name: "Lowmoor Systems", city: "Venlo", kitDays: 2 },
    ]);
    expect(plan.lanes).toEqual([
      { from: "RNO", to: "VNL", days: 8 },
      { from: "VNL", to: "RNO", days: 8 },
    ]);

    expect(lot(plan, "PO-4471")).toMatchObject({
      po: "PO-4471",
      partId: "OPT-SR8",
      partnerId: "VNL",
      qtyOpen: 120,
      date: d(6),
      firstPromised: d(6),
    });
    expect(plan.builds.find((b) => b.id === "RNO-1044")).toMatchObject({
      partnerId: "RNO",
      rackTypeId: "CMP-G4",
      racks: 3,
      plannedStart: d(33),
      priority: 3,
      destSite: "LAX-H3",
      siteDate: d(44),
    });
    expect(lot(plan, "PO-4480")).toMatchObject({ qtyOpen: 12, date: d(27), firstPromised: d(13) });
    expect(lot(plan, "PO-4478")).toMatchObject({ qtyOpen: 120, date: d(12) });
    expect(onHand(plan, "VNL", "CBL-DAC")).toBe(184);
    expect(plan.rackTypes.find((r) => r.id === "NET-S3")?.bom).toEqual([
      { partId: "SW-MGT", qtyPerRack: 1 },
      { partId: "SW-SPN", qtyPerRack: 4 },
      { partId: "PDU-3P", qtyPerRack: 2 },
      { partId: "OPT-SR8", qtyPerRack: 64 },
      { partId: "CBL-MPO", qtyPerRack: 16 },
      { partId: "FRM-48U", qtyPerRack: 1 },
    ]);
  });

  it("gives every lot except PO-4480 a first promised date equal to its date", () => {
    for (const l of plan.lots) {
      if (l.id !== "PO-4480") expect(l.firstPromised).toBe(l.date);
    }
  });

  it("keeps each supplier's receipts oldest first, before D-7, with consistent days late", () => {
    const kestrand = plan.receipts.filter((r) => r.supplierId === "KESTRAND");
    expect(kestrand.map((r) => r.daysLate)).toEqual([0, 0, 6, 9, 9, 10, 12, 16]);

    for (const supplier of plan.suppliers) {
      const rows = plan.receipts.filter((r) => r.supplierId === supplier.id);
      for (let i = 1; i < rows.length; i++) {
        expect(daysBetween(rows[i - 1].receivedDate, rows[i].receivedDate)).toBeGreaterThan(0);
      }
    }
    for (const r of plan.receipts) {
      expect(daysBetween(r.receivedDate, d(-7))).toBeGreaterThan(0);
      expect(daysLateAtReceipt(r.firstPromised, r.receivedDate)).toBe(r.daysLate);
    }
    expect(new Set(plan.receipts.map((r) => r.lotRef)).size).toBe(40);
  });

  it("resolves every reference", () => {
    const partners = new Set(plan.partners.map((p) => p.id));
    const suppliers = new Set(plan.suppliers.map((s) => s.id));
    const parts = new Map(plan.parts.map((p) => [p.id, p]));
    const rackTypes = new Set(plan.rackTypes.map((r) => r.id));

    for (const lane of plan.lanes) {
      expect(partners.has(lane.from) && partners.has(lane.to)).toBe(true);
    }
    for (const p of plan.parts) expect(suppliers.has(p.supplierId)).toBe(true);
    for (const r of plan.rackTypes) {
      for (const line of r.bom) expect(parts.has(line.partId)).toBe(true);
    }
    for (const b of plan.builds) {
      expect(partners.has(b.partnerId)).toBe(true);
      expect(rackTypes.has(b.rackTypeId)).toBe(true);
    }
    for (const s of plan.stock) {
      expect(partners.has(s.partnerId)).toBe(true);
      expect(parts.has(s.partId)).toBe(true);
    }
    for (const l of plan.lots) {
      expect(partners.has(l.partnerId)).toBe(true);
      expect(parts.has(l.partId)).toBe(true);
      // A supplier lot comes from the supplier that ships its part.
      expect(l.supplierId).toBe(parts.get(l.partId)?.supplierId);
    }
    for (const r of plan.receipts) expect(suppliers.has(r.supplierId)).toBe(true);
  });

  it("records PO-4480's two date changes as plain ISO dates", () => {
    expect(sample.history).toEqual([
      { lotId: "PO-4480", po: "PO-4480", oldDate: d(13), newDate: d(20), changedAt: d(-12) },
      { lotId: "PO-4480", po: "PO-4480", oldDate: d(20), newDate: d(27), changedAt: d(-3) },
    ]);
  });

  it("makes the D-7 baseline differ only in PO-4480's date, PO-4478's quantity and Venlo's CBL-DAC", () => {
    const { baseline } = sample;
    expect(baseline.asOf).toBe(d(-7));
    expect(baseline.publishedAt).toBe(d(-7));
    expect(baseline.summary).toBe("All 8 builds were clear to build.");

    expect(lot(baseline.plan, "PO-4480")).toMatchObject({ date: d(20), firstPromised: d(13) });
    expect(lot(baseline.plan, "PO-4478")).toMatchObject({ qtyOpen: 160 });
    expect(onHand(baseline.plan, "VNL", "CBL-DAC")).toBe(144);

    // Undo the three differences and the two plans are equal.
    const undone: Plan = {
      ...baseline.plan,
      stock: baseline.plan.stock.map((s) =>
        s.partnerId === "VNL" && s.partId === "CBL-DAC" ? { ...s, onHand: 184 } : s,
      ),
      lots: baseline.plan.lots.map((l) =>
        l.id === "PO-4480" ? { ...l, date: d(27) } : l.id === "PO-4478" ? { ...l, qtyOpen: 120 } : l,
      ),
    };
    expect(undone).toEqual(plan);
  });

  it("fills the sample email's dates", () => {
    expect(sample.sampleEmail).toContain("on Tuesday, December 15.");
    expect(sample.sampleEmail).toContain("72 to Venlo on Friday, December 25.");
    expect(sample.sampleEmail).toContain("48 will follow on Friday, January 8.");
    expect(sample.sampleEmail).toContain("PO-4471 (120 x 400G SR8 optics)");
    expect(sample.sampleEmail).not.toContain("{");
  });

  it("has the four chips, ending with the second sample message", () => {
    expect(sample.secondSampleMessage).toBe(`Kestrand says PO-4480 now arrives ${formatDateShort(d(34))}.`);
    expect(sample.secondSampleMessage).toBe("Kestrand says PO-4480 now arrives Tue Jan 12.");
    expect(sample.chips).toEqual([
      "Why is the AMS-H1 spine rack late?",
      "Which builds depend on Kestrand Power?",
      "What changed since last week's review?",
      sample.secondSampleMessage,
    ]);
  });

  it("gives the same sample for the same D0", () => {
    expect(buildSample(D0)).toEqual(sample);
    expect(sample.d0).toBe(D0);
  });
});
