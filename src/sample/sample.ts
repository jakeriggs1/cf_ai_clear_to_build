// The Sample_Seeder: the invented sample plan from "The sample dataset" in IDEA.md, with every date set from D0.
//
// D0 is the day the sample is loaded. The caller passes it in, and this module never reads the clock. A date written
// d(27) below is D+27 and d(-3) is D-3, so the tables read like the ones in IDEA.md and the sample never goes stale.
//
// Every name, part number and quantity is invented. The names are the ones that passed the name check recorded in
// research/IDEATION.md.

import { calculate } from "../engine/calculate";
import { addDays } from "../engine/dates";
import type {
  Build,
  IsoDate,
  Lane,
  LotDateEvent,
  Part,
  Partner,
  Plan,
  RackType,
  Receipt,
  Status,
  Stock,
  Supplier,
  SupplierLot,
} from "../engine/types";
import { formatDateLong, formatDateShort } from "../text/format";

/** The approved weekly review the sample starts with. It was published on D-7, when every build was clear. */
export interface SampleBaseline {
  /** The plan as it stood on D-7. The baseline result is `calculate(plan, asOf)`, the same code as today's. */
  readonly plan: Plan;
  /** D-7, the baseline plan's as-of date. */
  readonly asOf: IsoDate;
  /** D-7, the day the review was approved and published. */
  readonly publishedAt: IsoDate;
  /** The published review's text, written by code from the baseline's calculated result. */
  readonly summary: string;
}

/** Everything Load sample stores and shows. */
export interface SampleData {
  /** The load day. Every date in the sample is an offset from it. */
  readonly d0: IsoDate;
  /** The plan as of D0. */
  readonly plan: Plan;
  /** PO-4480's date changes, oldest first. Each `changedAt` is a plain ISO date ("YYYY-MM-DD"), not a timestamp. */
  readonly history: readonly LotDateEvent[];
  /** The last approved review and the D-7 plan it was calculated from. */
  readonly baseline: SampleBaseline;
  /** Prismline's PO-4471 delivery email, with its dates filled in. Paste sample email puts it in the chat box. */
  readonly sampleEmail: string;
  /** Kestrand's PO-4480 note, with its date filled in. It is also the last chip. */
  readonly secondSampleMessage: string;
  /** The suggestion chips under the chat box, in the order of IDEA.md. */
  readonly chips: string[];
}

// Partner ids.
const RNO = "RNO"; // Basalt Integration, Reno
const VNL = "VNL"; // Lowmoor Systems, Venlo

// Supplier ids.
const VARNHOLM = "VARNHOLM";
const MARROW_BAY = "MARROW-BAY";
const PRISMLINE = "PRISMLINE";
const KESTRAND = "KESTRAND";
const KETTLE_CREEK = "KETTLE-CREEK";

/** Builds the sample for load day `d0`. The same `d0` always gives the same sample. */
export function buildSample(d0: IsoDate): SampleData {
  const d = (n: number): IsoDate => addDays(d0, n);

  const plan = planOnD0(d);
  const baselinePlan = planOnDMinus7(d);
  const baselineAsOf = d(-7);

  const secondSampleMessage = `Kestrand says PO-4480 now arrives ${formatDateShort(d(34))}.`;

  return {
    d0,
    plan,
    history: po4480History(d),
    baseline: {
      plan: baselinePlan,
      asOf: baselineAsOf,
      publishedAt: d(-7),
      summary: reviewSummary(baselinePlan, baselineAsOf),
    },
    sampleEmail: sampleEmail(d),
    secondSampleMessage,
    chips: [
      "Why is the AMS-H1 spine rack late?",
      "Which builds depend on Kestrand Power?",
      "What changed since last week's review?",
      secondSampleMessage,
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The plan as of D0
// ---------------------------------------------------------------------------------------------------------------

// Each call returns fresh objects, so the D0 plan and the D-7 plan share nothing.
function planOnD0(d: (n: number) => IsoDate): Plan {
  const partners: Partner[] = [
    { id: RNO, name: "Basalt Integration", city: "Reno", kitDays: 2 },
    { id: VNL, name: "Lowmoor Systems", city: "Venlo", kitDays: 2 },
  ];

  // Air freight and customs, both ways.
  const lanes: Lane[] = [
    { from: RNO, to: VNL, days: 8 },
    { from: VNL, to: RNO, days: 8 },
  ];

  const suppliers: Supplier[] = [
    { id: VARNHOLM, name: "Varnholm Compute" },
    { id: MARROW_BAY, name: "Marrow Bay Networks" },
    { id: PRISMLINE, name: "Prismline Optics" },
    { id: KESTRAND, name: "Kestrand Power" },
    { id: KETTLE_CREEK, name: "Kettle Creek Cable & Rack" },
  ];

  const parts: Part[] = [
    //   id         description                      supplier
    part("SRV-C4",  "Compute server, 1U (L10)",      VARNHOLM),
    part("SRV-S2",  "Storage server, 2U (L10)",      VARNHOLM),
    part("SW-TOR",  "Top-of-rack switch, 32 x 400G", MARROW_BAY),
    part("SW-MGT",  "Management switch, 48 x 1G",    MARROW_BAY),
    part("SW-SPN",  "Spine switch, 64 x 400G",       MARROW_BAY),
    part("PDU-3P",  "Three-phase rack PDU",          KESTRAND),
    part("OPT-SR8", "400G SR8 optical transceiver",  PRISMLINE),
    part("CBL-DAC", "100G copper cable, 3 m",        KETTLE_CREEK),
    part("CBL-MPO", "MPO fiber trunk cable",         KETTLE_CREEK),
    part("RAIL-1U", "1U rail kit",                   KETTLE_CREEK),
    part("RAIL-2U", "2U rail kit",                   KETTLE_CREEK),
    part("FRM-48U", "48U rack frame",                KETTLE_CREEK),
  ];

  // Quantity per rack. A 0 means the rack type doesn't use the part, and it gets no BOM line.
  const bomTable: readonly (readonly [partId: string, cmpG4: number, stoG2: number, netS3: number])[] = [
    // part     CMP-G4  STO-G2  NET-S3
    ["SRV-C4",  32,     0,      0],
    ["SRV-S2",  0,      16,     0],
    ["SW-TOR",  2,      2,      0],
    ["SW-MGT",  1,      1,      1],
    ["SW-SPN",  0,      0,      4],
    ["PDU-3P",  2,      2,      2],
    ["OPT-SR8", 8,      8,      64],
    ["CBL-DAC", 32,     16,     0],
    ["CBL-MPO", 0,      0,      16],
    ["RAIL-1U", 32,     0,      0],
    ["RAIL-2U", 0,      16,     0],
    ["FRM-48U", 1,      1,      1],
  ];
  const rackTypes: RackType[] = [
    rackType("CMP-G4", "Compute", bomTable.map(([partId, qty]) => [partId, qty])),
    rackType("STO-G2", "Storage", bomTable.map(([partId, , qty]) => [partId, qty])),
    rackType("NET-S3", "Network spine", bomTable.map(([partId, , , qty]) => [partId, qty])),
  ];

  const builds: Build[] = [
    // "start" is the planned start. Priority 1 is the highest.
    //    id          partner  rack type  racks  start  priority  site      site date  label
    build("RNO-1041", RNO,     "CMP-G4",  4,     d(8),  2,        "LAX-H3", d(20),     "Growth"),
    build("RNO-1042", RNO,     "STO-G2",  2,     d(15), 2,        "ORD-H2", d(26),     "Growth"),
    build("RNO-1043", RNO,     "NET-S3",  1,     d(22), 1,        "ORD-H2", d(33),     "Committed network expansion"),
    build("RNO-1044", RNO,     "CMP-G4",  3,     d(33), 3,        "LAX-H3", d(44),     "Refresh"),
    build("VNL-2071", VNL,     "NET-S3",  1,     d(9),  2,        "AMS-H1", d(19),     "Network expansion"),
    build("VNL-2072", VNL,     "CMP-G4",  4,     d(12), 1,        "FRA-H2", d(22),     "Customer launch"),
    build("VNL-2073", VNL,     "STO-G2",  2,     d(16), 3,        "AMS-H1", d(26),     "Refresh"),
    build("VNL-2074", VNL,     "CMP-G4",  3,     d(30), 2,        "FRA-H2", d(40),     "Growth"),
  ];

  // Stock on hand at D0. Venlo's 184 CBL-DAC include the 40 received early from PO-4478 on D-5.
  const stockTable: readonly (readonly [partId: string, reno: number, venlo: number])[] = [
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
  const stock: Stock[] = [
    ...stockTable.map(([partId, reno]) => ({ partnerId: RNO, partId, onHand: reno })),
    ...stockTable.map(([partId, , venlo]) => ({ partnerId: VNL, partId, onHand: venlo })),
  ];

  // Open lots. "open" is the quantity not yet received. The first promised date is the promised date unless shown.
  // - PO-4480 was first promised for D+13. It moved to D+20 on D-12, then to D+27 on D-3 (see po4480History).
  // - PO-4471 is the lot the sample email splits.
  // - PO-4478 was for 160. 40 were received on D-5 and are in Venlo's stock, so 120 are open.
  const lots: SupplierLot[] = [
    //          PO         supplier      part       partner  open  promised  first promised
    supplierLot("PO-4460", VARNHOLM,     "SRV-C4",  RNO,     96,   d(24)),
    supplierLot("PO-4462", VARNHOLM,     "SRV-S2",  RNO,     32,   d(10)),
    supplierLot("PO-4470", MARROW_BAY,   "SW-SPN",  RNO,     4,    d(14)),
    supplierLot("PO-4475", PRISMLINE,    "OPT-SR8", RNO,     96,   d(18)),
    supplierLot("PO-4479", KETTLE_CREEK, "FRM-48U", RNO,     6,    d(20)),
    supplierLot("PO-4480", KESTRAND,     "PDU-3P",  RNO,     12,   d(27),    d(13)),
    supplierLot("PO-4465", VARNHOLM,     "SRV-C4",  VNL,     160,  d(7)),
    supplierLot("PO-4471", PRISMLINE,    "OPT-SR8", VNL,     120,  d(6)),
    supplierLot("PO-4472", MARROW_BAY,   "SW-TOR",  VNL,     12,   d(20)),
    supplierLot("PO-4478", KETTLE_CREEK, "CBL-DAC", VNL,     120,  d(12)),
    supplierLot("PO-4488", PRISMLINE,    "OPT-SR8", VNL,     96,   d(27)),
  ];

  return {
    partners,
    lanes,
    suppliers,
    parts,
    rackTypes,
    builds,
    stock,
    lots,
    receipts: receipts(d),
    firstInLine: [],
  };
}

// Each supplier's last 8 received lots, oldest first, all received before D-7. The days late are the ones in IDEA.md;
// the first promised date is the received date minus the days late, so daysLateAtReceipt agrees with the stored value.
function receipts(d: (n: number) => IsoDate): Receipt[] {
  return [
    //      supplier      lot ref    received  days late
    receipt(VARNHOLM,     "PO-4306", d(-118),  0),
    receipt(VARNHOLM,     "PO-4316", d(-104),  0),
    receipt(VARNHOLM,     "PO-4327", d(-89),   1),
    receipt(VARNHOLM,     "PO-4337", d(-75),   0),
    receipt(VARNHOLM,     "PO-4348", d(-61),   2),
    receipt(VARNHOLM,     "PO-4359", d(-46),   0),
    receipt(VARNHOLM,     "PO-4370", d(-31),   0),
    receipt(VARNHOLM,     "PO-4382", d(-17),   1),

    receipt(MARROW_BAY,   "PO-4302", d(-122),  0),
    receipt(MARROW_BAY,   "PO-4314", d(-106),  3),
    receipt(MARROW_BAY,   "PO-4325", d(-92),   0),
    receipt(MARROW_BAY,   "PO-4334", d(-77),   0),
    receipt(MARROW_BAY,   "PO-4345", d(-63),   1),
    receipt(MARROW_BAY,   "PO-4356", d(-48),   0),
    receipt(MARROW_BAY,   "PO-4368", d(-34),   0),
    receipt(MARROW_BAY,   "PO-4379", d(-19),   2),

    receipt(PRISMLINE,    "PO-4309", d(-115),  0),
    receipt(PRISMLINE,    "PO-4320", d(-100),  0),
    receipt(PRISMLINE,    "PO-4331", d(-86),   0),
    receipt(PRISMLINE,    "PO-4339", d(-72),   1),
    receipt(PRISMLINE,    "PO-4350", d(-57),   0),
    receipt(PRISMLINE,    "PO-4361", d(-43),   0),
    receipt(PRISMLINE,    "PO-4373", d(-29),   0),
    receipt(PRISMLINE,    "PO-4384", d(-14),   0),

    receipt(KESTRAND,     "PO-4305", d(-120),  0),
    receipt(KESTRAND,     "PO-4317", d(-102),  0),
    receipt(KESTRAND,     "PO-4328", d(-87),   6),
    receipt(KESTRAND,     "PO-4342", d(-70),   9),
    receipt(KESTRAND,     "PO-4353", d(-55),   9),
    receipt(KESTRAND,     "PO-4363", d(-40),   10),
    receipt(KESTRAND,     "PO-4374", d(-26),   12),
    receipt(KESTRAND,     "PO-4386", d(-11),   16),

    receipt(KETTLE_CREEK, "PO-4311", d(-113),  0),
    receipt(KETTLE_CREEK, "PO-4322", d(-98),   0),
    receipt(KETTLE_CREEK, "PO-4333", d(-84),   0),
    receipt(KETTLE_CREEK, "PO-4344", d(-68),   0),
    receipt(KETTLE_CREEK, "PO-4355", d(-53),   2),
    receipt(KETTLE_CREEK, "PO-4366", d(-38),   0),
    receipt(KETTLE_CREEK, "PO-4377", d(-24),   1),
    receipt(KETTLE_CREEK, "PO-4389", d(-9),    0),
  ];
}

// PO-4480's date history. `changedAt` is stored as a plain ISO date ("YYYY-MM-DD"), the day the change was applied,
// with no time of day.
function po4480History(d: (n: number) => IsoDate): LotDateEvent[] {
  return [
    { lotId: "PO-4480", po: "PO-4480", oldDate: d(13), newDate: d(20), changedAt: d(-12) },
    { lotId: "PO-4480", po: "PO-4480", oldDate: d(20), newDate: d(27), changedAt: d(-3) },
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// The plan as of D-7, the last approved review
// ---------------------------------------------------------------------------------------------------------------

// The same as the D0 plan except for three things that happened after D-7:
// - PO-4480 was still promised for D+20 (it moved to D+27 on D-3);
// - PO-4478 had all 160 open (40 arrived early on D-5);
// - Venlo held 184 - 40 = 144 CBL-DAC, because those 40 had not arrived yet.
function planOnDMinus7(d: (n: number) => IsoDate): Plan {
  const plan = planOnD0(d);
  return {
    ...plan,
    stock: plan.stock.map((s) => (s.partnerId === VNL && s.partId === "CBL-DAC" ? { ...s, onHand: 144 } : s)),
    lots: plan.lots.map((lot) => {
      if (lot.id === "PO-4480") return { ...lot, date: d(20) };
      if (lot.id === "PO-4478") return { ...lot, qtyOpen: 160 };
      return lot;
    }),
  };
}

// The approved review's text. It is written from the baseline's calculated result, so it always agrees with the
// engine.
function reviewSummary(plan: Plan, asOf: IsoDate): string {
  const statuses = Object.values(calculate(plan, asOf).builds).map((b) => b.status);
  const count = (status: Status): number => statuses.filter((s) => s === status).length;
  const total = statuses.length;
  const clear = count("Clear");
  if (clear === total) return `All ${total} builds were clear to build.`;
  return `${clear} of ${total} builds were clear to build, ${count("AtRisk")} at risk and ${count("Short")} short.`;
}

// ---------------------------------------------------------------------------------------------------------------
// The sample email
// ---------------------------------------------------------------------------------------------------------------

function sampleEmail(d: (n: number) => IsoDate): string {
  return [
    "Subject: PO-4471 delivery update",
    "",
    "Hi Lowmoor team, our test line had a yield problem this week, so we can't deliver all of PO-4471 " +
      `(120 x 400G SR8 optics) on ${formatDateLong(d(6))}. We can deliver 72 to Venlo on ${formatDateLong(d(16))}. ` +
      `The remaining 48 will follow on ${formatDateLong(d(30))}. Sorry for the delay. We'll confirm both dates by ` +
      "Friday.",
    "",
    "Prismline Optics, order desk",
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Row helpers, so the tables above stay one line per row
// ---------------------------------------------------------------------------------------------------------------

function part(id: string, description: string, supplierId: string): Part {
  return { id, description, supplierId };
}

function rackType(id: string, name: string, quantities: readonly (readonly [string, number])[]): RackType {
  return {
    id,
    name,
    bom: quantities.filter(([, qty]) => qty > 0).map(([partId, qtyPerRack]) => ({ partId, qtyPerRack })),
  };
}

function build(
  id: string,
  partnerId: string,
  rackTypeId: string,
  racks: number,
  plannedStart: IsoDate,
  priority: number,
  destSite: string,
  siteDate: IsoDate,
  label: string,
): Build {
  return { id, partnerId, rackTypeId, racks, plannedStart, destSite, siteDate, priority, label };
}

// A whole open lot on a PO: the lot id is the PO number. The first promised date defaults to the promised date.
function supplierLot(
  po: string,
  supplierId: string,
  partId: string,
  partnerId: string,
  qtyOpen: number,
  date: IsoDate,
  firstPromised: IsoDate = date,
): SupplierLot {
  return { id: po, po, kind: "supplier", supplierId, partId, partnerId, qtyOpen, date, firstPromised, status: "open" };
}

// A received lot in a supplier's record. Its first promised date is the received date minus the days late.
function receipt(supplierId: string, lotRef: string, receivedDate: IsoDate, daysLate: number): Receipt {
  return { supplierId, lotRef, firstPromised: addDays(receivedDate, -daysLate), receivedDate, daysLate };
}
