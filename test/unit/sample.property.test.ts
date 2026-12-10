// Feature: clear-to-build, Property 10: The seeded sample is relative to D0
//
// Validates: Requirements 2.2
//
// For any load day D0 from 2020-01-01 to 2035-12-31, buildSample(D0) must put every date at D0 plus its offset in
// "The sample dataset" in IDEA.md, and must seed the quantities in its tables whatever D0 is.
//
// The expected tables below are typed in from IDEA.md, not copied from src/sample/sample.ts, so the test and the
// seeder check each other. IDEA.md gives each supplier's days late but not the receipt dates, so those dates are
// covered by the last property: once every date is replaced by its offset from its own D0, the sample for any D0
// equals the sample for 2026-12-09.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { addDays, daysBetween, isIsoDate, toDay } from "../../src/engine/dates";
import type { Build, IsoDate, LotDateEvent, Plan, SupplierLot } from "../../src/engine/types";
import { buildSample } from "../../src/sample/sample";
import { formatDateLong, formatDateShort } from "../../src/text/format";
import { arbIsoDate } from "./support/arbitraries";

const NUM_RUNS = 200;
const REFERENCE_D0: IsoDate = "2026-12-09";
const arbD0 = arbIsoDate({ min: "2020-01-01", max: "2035-12-31" });

// The date `n` days from D0.
type DayFrom = (n: number) => IsoDate;

function daysFrom(d0: IsoDate): DayFrom {
  return (n) => addDays(d0, n);
}

// ---------------------------------------------------------------------------------------------------------------
// The tables in "The sample dataset" in IDEA.md. Offsets are days from D0: 8 is D+8 and -7 is D-7.
// Reno is partner RNO (Basalt Integration) and Venlo is partner VNL (Lowmoor Systems).
// ---------------------------------------------------------------------------------------------------------------

// Partners: kit days of 2 at both. Transfers between them take 8 days.
const KIT_DAYS = { RNO: 2, VNL: 2 };
const LANE_DAYS = { "RNO to VNL": 8, "VNL to RNO": 8 };

// Builds.
const BUILDS: readonly (readonly [
  id: string,
  partner: string,
  rackType: string,
  racks: number,
  plannedStart: number,
  priority: number,
  site: string,
  siteDate: number,
  label: string,
])[] = [
  // build      partner  rack type  racks  start  priority  site      site date  label
  ["RNO-1041", "RNO",    "CMP-G4",  4,     8,     2,        "LAX-H3", 20,        "Growth"],
  ["RNO-1042", "RNO",    "STO-G2",  2,     15,    2,        "ORD-H2", 26,        "Growth"],
  ["RNO-1043", "RNO",    "NET-S3",  1,     22,    1,        "ORD-H2", 33,        "Committed network expansion"],
  ["RNO-1044", "RNO",    "CMP-G4",  3,     33,    3,        "LAX-H3", 44,        "Refresh"],
  ["VNL-2071", "VNL",    "NET-S3",  1,     9,     2,        "AMS-H1", 19,        "Network expansion"],
  ["VNL-2072", "VNL",    "CMP-G4",  4,     12,    1,        "FRA-H2", 22,        "Customer launch"],
  ["VNL-2073", "VNL",    "STO-G2",  2,     16,    3,        "AMS-H1", 26,        "Refresh"],
  ["VNL-2074", "VNL",    "CMP-G4",  3,     30,    2,        "FRA-H2", 40,        "Growth"],
];

// Rack types, quantity per rack. null is a blank cell: the rack type doesn't use the part.
const BOM: readonly (readonly [part: string, cmpG4: number | null, stoG2: number | null, netS3: number | null])[] = [
  // part     CMP-G4  STO-G2  NET-S3
  ["SRV-C4",  32,     null,   null],
  ["SRV-S2",  null,   16,     null],
  ["SW-TOR",  2,      2,      null],
  ["SW-MGT",  1,      1,      1],
  ["SW-SPN",  null,   null,   4],
  ["PDU-3P",  2,      2,      2],
  ["OPT-SR8", 8,      8,      64],
  ["CBL-DAC", 32,     16,     null],
  ["CBL-MPO", null,   null,   16],
  ["RAIL-1U", 32,     null,   null],
  ["RAIL-2U", null,   16,     null],
  ["FRM-48U", 1,      1,      1],
];

// Stock on hand at D0.
const STOCK: readonly (readonly [part: string, reno: number, venlo: number])[] = [
  // part     Reno  Venlo
  ["SRV-C4",  128,  64],
  ["SRV-S2",  0,    32],
  ["SW-TOR",  20,   14],
  ["SW-MGT",  13,   11],
  ["SW-SPN",  0,    4],
  ["PDU-3P",  14,   24],
  ["OPT-SR8", 152,  40],
  ["CBL-DAC", 296,  184],
  ["CBL-MPO", 20,   16],
  ["RAIL-1U", 236,  228],
  ["RAIL-2U", 40,   32],
  ["FRM-48U", 8,    12],
];

// Open lots. IDEA.md records date moves only for PO-4480 (first promised D+13), so every other lot is still on its
// first promised date.
const LOTS: readonly (readonly [
  lot: string,
  supplier: string,
  part: string,
  partner: string,
  qty: number,
  promised: number,
  firstPromised: number,
])[] = [
  // lot       supplier        part       partner  qty  promised  first promised
  ["PO-4460", "VARNHOLM",     "SRV-C4",  "RNO",   96,  24,       24],
  ["PO-4462", "VARNHOLM",     "SRV-S2",  "RNO",   32,  10,       10],
  ["PO-4470", "MARROW-BAY",   "SW-SPN",  "RNO",   4,   14,       14],
  ["PO-4475", "PRISMLINE",    "OPT-SR8", "RNO",   96,  18,       18],
  ["PO-4479", "KETTLE-CREEK", "FRM-48U", "RNO",   6,   20,       20],
  ["PO-4480", "KESTRAND",     "PDU-3P",  "RNO",   12,  27,       13],
  ["PO-4465", "VARNHOLM",     "SRV-C4",  "VNL",   160, 7,        7],
  ["PO-4471", "PRISMLINE",    "OPT-SR8", "VNL",   120, 6,        6],
  ["PO-4472", "MARROW-BAY",   "SW-TOR",  "VNL",   12,  20,       20],
  ["PO-4478", "KETTLE-CREEK", "CBL-DAC", "VNL",   120, 12,       12],
  ["PO-4488", "PRISMLINE",    "OPT-SR8", "VNL",   96,  27,       27],
];

// PO-4480's date history: first promised D+13, moved to D+20 on D-12, then to D+27 on D-3.
const PO_4480_HISTORY = [
  { oldDate: 13, newDate: 20, changedAt: -12 },
  { oldDate: 20, newDate: 27, changedAt: -3 },
] as const;

// The last approved review was published on D-7 and calculated as of D-7. On that day PO-4480 was still promised for
// D+20, and the 40 CBL-DAC that Venlo received from PO-4478 on D-5 had not arrived: PO-4478 had all 160 open and
// Venlo held 184 - 40 = 144.
const REVIEW_DAY = -7;
const ON_REVIEW_DAY = { po4480Date: 20, po4478Open: 160, venloCblDac: 144 } as const;

// Each supplier's days late at receipt, last 8 received lots, oldest first.
const RECORDS: Record<string, readonly number[]> = {
  VARNHOLM: [0, 0, 1, 0, 2, 0, 0, 1],
  "MARROW-BAY": [0, 3, 0, 0, 1, 0, 0, 2],
  PRISMLINE: [0, 0, 0, 1, 0, 0, 0, 0],
  KESTRAND: [0, 0, 6, 9, 9, 10, 12, 16],
  "KETTLE-CREEK": [0, 0, 0, 0, 2, 0, 1, 0],
};

// ---------------------------------------------------------------------------------------------------------------
// The expected rows for a D0, built from the tables
// ---------------------------------------------------------------------------------------------------------------

// The plan as of D0, or the plan as it stood on D-7 for the last approved review.
type PlanDay = "D0" | "review";

function expectedBuilds(d: DayFrom): Build[] {
  return BUILDS.map(([id, partnerId, rackTypeId, racks, start, priority, destSite, site, label]) => ({
    id,
    partnerId,
    rackTypeId,
    racks,
    plannedStart: d(start),
    destSite,
    siteDate: d(site),
    priority,
    label,
  }));
}

function expectedLots(d: DayFrom, day: PlanDay): SupplierLot[] {
  return LOTS.map(([id, supplierId, partId, partnerId, qty, promised, firstPromised]) => {
    const onReview = day === "review";
    const date = onReview && id === "PO-4480" ? ON_REVIEW_DAY.po4480Date : promised;
    const qtyOpen = onReview && id === "PO-4478" ? ON_REVIEW_DAY.po4478Open : qty;
    return {
      id,
      po: id,
      kind: "supplier",
      supplierId,
      partId,
      partnerId,
      qtyOpen,
      date: d(date),
      firstPromised: d(firstPromised),
      status: "open",
    };
  });
}

function expectedOnHand(day: PlanDay): Record<string, number> {
  const table: Record<string, number> = {};
  for (const [part, reno, venlo] of STOCK) {
    table[`RNO ${part}`] = reno;
    table[`VNL ${part}`] = day === "review" && part === "CBL-DAC" ? ON_REVIEW_DAY.venloCblDac : venlo;
  }
  return withoutZeros(table);
}

function expectedBom(): Record<string, Record<string, number>> {
  const bom: Record<string, Record<string, number>> = { "CMP-G4": {}, "STO-G2": {}, "NET-S3": {} };
  for (const [part, cmpG4, stoG2, netS3] of BOM) {
    if (cmpG4 !== null) bom["CMP-G4"][part] = cmpG4;
    if (stoG2 !== null) bom["STO-G2"][part] = stoG2;
    if (netS3 !== null) bom["NET-S3"][part] = netS3;
  }
  return bom;
}

function expectedHistory(d: DayFrom): LotDateEvent[] {
  return PO_4480_HISTORY.map((h) => ({
    lotId: "PO-4480",
    po: "PO-4480",
    oldDate: d(h.oldDate),
    newDate: d(h.newDate),
    changedAt: d(h.changedAt),
  }));
}

// ---------------------------------------------------------------------------------------------------------------
// Views of a seeded plan that compare directly with the tables
// ---------------------------------------------------------------------------------------------------------------

function byId<T extends { readonly id: string }>(rows: readonly T[]): Record<string, T> {
  return Object.fromEntries(rows.map((row) => [row.id, row]));
}

// A missing stock row or BOM line means none, so zeros are dropped on both sides.
function withoutZeros(table: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(table).filter(([, n]) => n !== 0));
}

function onHandTable(plan: Plan): Record<string, number> {
  const table: Record<string, number> = {};
  for (const s of plan.stock) {
    const key = `${s.partnerId} ${s.partId}`;
    table[key] = (table[key] ?? 0) + s.onHand;
  }
  return withoutZeros(table);
}

function bomTable(plan: Plan): Record<string, Record<string, number>> {
  const table: Record<string, Record<string, number>> = {};
  for (const rackType of plan.rackTypes) {
    const lines: Record<string, number> = {};
    for (const line of rackType.bom) lines[line.partId] = (lines[line.partId] ?? 0) + line.qtyPerRack;
    table[rackType.id] = withoutZeros(lines);
  }
  return table;
}

function expectPlanMatchesTables(plan: Plan, d: DayFrom, day: PlanDay): void {
  expect(Object.fromEntries(plan.partners.map((p) => [p.id, p.kitDays]))).toEqual(KIT_DAYS);
  expect(plan.lanes).toHaveLength(2);
  expect(Object.fromEntries(plan.lanes.map((l) => [`${l.from} to ${l.to}`, l.days]))).toEqual(LANE_DAYS);
  expect(plan.builds).toHaveLength(BUILDS.length);
  expect(byId(plan.builds)).toEqual(byId(expectedBuilds(d)));
  expect(plan.lots).toHaveLength(LOTS.length);
  expect(byId(plan.lots)).toEqual(byId(expectedLots(d, day)));
  expect(onHandTable(plan)).toEqual(expectedOnHand(day));
  expect(bomTable(plan)).toEqual(expectedBom());
}

// ---------------------------------------------------------------------------------------------------------------
// Replacing every date with its offset from D0
// ---------------------------------------------------------------------------------------------------------------

// An ISO date, a long date ("Tuesday, December 15") or a short date ("Thu Dec 17") anywhere in a string.
const DATE_IN_TEXT = new RegExp(
  [
    String.raw`\d{4}-\d{2}-\d{2}`,
    String.raw`(?:Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)day, [A-Z][a-z]+ \d{1,2}(?!\d)`,
    String.raw`(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) [A-Z][a-z]{2} \d{1,2}(?!\d)`,
  ].join("|"),
  "g",
);

// Written dates up to 180 days either side of D0. In that span no month and day comes twice, so each written date
// names one offset.
const WRITTEN_SPAN = 180;

function offsetToken(n: number): string {
  return n < 0 ? `{D${n}}` : `{D+${n}}`;
}

function writtenDates(d0: IsoDate): Map<string, number> {
  const offsets = new Map<string, number>();
  for (let n = -WRITTEN_SPAN; n <= WRITTEN_SPAN; n++) {
    const date = addDays(d0, n);
    offsets.set(formatDateLong(date), n);
    offsets.set(formatDateShort(date), n);
  }
  return offsets;
}

// A deep copy of `value` with every date, whole or inside text, replaced by a token such as "{D+13}". A date the
// pattern finds but can't place is left as it is, so it shows up in the comparison.
function withOffsets(value: unknown, d0: IsoDate, written: Map<string, number>): unknown {
  if (typeof value === "string") {
    return value.replace(DATE_IN_TEXT, (match) => {
      if (isIsoDate(match)) return offsetToken(daysBetween(d0, match));
      const n = written.get(match);
      return n === undefined ? match : offsetToken(n);
    });
  }
  if (Array.isArray(value)) return value.map((v) => withOffsets(v, d0, written));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withOffsets(v, d0, written)]));
  }
  return value;
}

function sampleWithOffsets(d0: IsoDate): unknown {
  return withOffsets(buildSample(d0), d0, writtenDates(d0));
}

const REFERENCE = sampleWithOffsets(REFERENCE_D0);

// ---------------------------------------------------------------------------------------------------------------
// The properties
// ---------------------------------------------------------------------------------------------------------------

describe("Property 10: The seeded sample is relative to D0", () => {
  it("seeds the D0 plan from the IDEA.md tables, with each date at D0 plus its offset", () => {
    fc.assert(
      fc.property(arbD0, (d0) => {
        const sample = buildSample(d0);
        expect(sample.d0).toBe(d0);
        expectPlanMatchesTables(sample.plan, daysFrom(d0), "D0");
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("dates the review D-7 with PO-4480 on D+20, and keeps PO-4480's history from IDEA.md", () => {
    fc.assert(
      fc.property(arbD0, (d0) => {
        const d = daysFrom(d0);
        const { baseline, history } = buildSample(d0);
        expect(baseline.asOf).toBe(d(REVIEW_DAY));
        expect(baseline.publishedAt).toBe(d(REVIEW_DAY));
        expect(baseline.plan.lots.find((l) => l.id === "PO-4480")?.date).toBe(d(20));
        expectPlanMatchesTables(baseline.plan, d, "review");
        expect(history).toEqual(expectedHistory(d));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("keeps each supplier's last 8 days late from IDEA.md, all received before D-7", () => {
    fc.assert(
      fc.property(arbD0, (d0) => {
        const sample = buildSample(d0);
        const reviewDay = toDay(daysFrom(d0)(REVIEW_DAY));
        for (const plan of [sample.plan, sample.baseline.plan]) {
          for (const r of plan.receipts) {
            expect(toDay(r.receivedDate), r.lotRef).toBeLessThan(reviewDay);
            expect(r.daysLate, r.lotRef).toBe(Math.max(0, daysBetween(r.firstPromised, r.receivedDate)));
          }
          const records: Record<string, number[]> = {};
          const oldestFirst = [...plan.receipts].sort((a, b) => toDay(a.receivedDate) - toDay(b.receivedDate));
          for (const r of oldestFirst) (records[r.supplierId] ??= []).push(r.daysLate);
          expect(records).toEqual(RECORDS);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("gives the same sample for every D0 once each date is replaced by its offset from D0", () => {
    fc.assert(
      fc.property(arbD0, (d0) => {
        expect(sampleWithOffsets(d0)).toEqual(REFERENCE);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("fills the sample email and the second sample message with dates from D0", () => {
    fc.assert(
      fc.property(arbD0, (d0) => {
        const d = daysFrom(d0);
        const { sampleEmail, secondSampleMessage, chips } = buildSample(d0);
        expect(sampleEmail).toContain(`PO-4471 (120 x 400G SR8 optics) on ${formatDateLong(d(6))}.`);
        expect(sampleEmail).toContain(`72 to Venlo on ${formatDateLong(d(16))}.`);
        expect(sampleEmail).toContain(`48 will follow on ${formatDateLong(d(30))}.`);
        expect(sampleEmail).not.toContain("{");
        expect(sampleEmail).not.toContain("}");
        expect(secondSampleMessage).toContain("PO-4480");
        expect(secondSampleMessage).toContain(formatDateShort(d(34)));
        expect(chips.at(-1)).toBe(secondSampleMessage);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// The offset view must actually find the dates, or the comparison above would prove little.
describe("the offset view of the sample", () => {
  it("shows the 2026-12-09 sample's dates as offsets", () => {
    const sample = REFERENCE as {
      d0: string;
      plan: { builds: { id: string; plannedStart: string }[] };
      sampleEmail: string;
      secondSampleMessage: string;
    };
    expect(sample.d0).toBe("{D+0}");
    expect(sample.plan.builds.find((b) => b.id === "RNO-1041")?.plannedStart).toBe("{D+8}");
    expect(sample.sampleEmail).toContain("on {D+6}. We can deliver 72 to Venlo on {D+16}.");
    expect(sample.sampleEmail).toContain("The remaining 48 will follow on {D+30}.");
    expect(sample.secondSampleMessage).toBe("Kestrand says PO-4480 now arrives {D+34}.");
  });
});
