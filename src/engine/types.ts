// The shared vocabulary of the Planning_Engine.
//
// A Plan is everything the engine needs to calculate every build: partners, parts, rack types, builds, stock, open
// lots, supplier receipts and first-in-line decisions. It is plain data: arrays of readonly records with string ids,
// numbers and ISO dates, and no Maps, classes or functions. That keeps it JSON-serializable, because the Plan_Agent
// stores it in SQLite and sends it to the Review_Workflow as a step result.
//
// The engine never mutates a Plan. Functions that change one (applyChanges, applyOption) return a new copy.
//
// Every date is a UTC calendar date in "YYYY-MM-DD" form (see ./dates). Every duration is a whole number of days.

import type { IsoDate } from "./dates";

export type { IsoDate } from "./dates";

// ---------------------------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------------------------

/** An integration partner: the site that receives parts and builds racks (for example, Basalt Integration in Reno). */
export interface Partner {
  readonly id: string;
  readonly name: string;
  readonly city: string;
  /** Days the partner needs to receive and stage parts before a build starts. A build's need date is its planned
   * start minus these days. */
  readonly kitDays: number;
}

/** A transfer lane: parts shipped from one partner's stock arrive at the other partner after `days` days. */
export interface Lane {
  /** The sending partner's id. */
  readonly from: string;
  /** The receiving partner's id. */
  readonly to: string;
  /** Transfer days, including freight and customs. */
  readonly days: number;
}

export interface Supplier {
  readonly id: string;
  readonly name: string;
}

export interface Part {
  readonly id: string;
  readonly description: string;
  /** The supplier that ships this part. */
  readonly supplierId: string;
}

/** One line of a one-level bill of materials: how many of a part one rack needs. */
export interface BomLine {
  readonly partId: string;
  readonly qtyPerRack: number;
}

/** A rack type (for example, CMP-G4 compute) with its bill of materials. */
export interface RackType {
  readonly id: string;
  readonly name: string;
  readonly bom: readonly BomLine[];
}

/** A rack build at one partner. */
export interface Build {
  readonly id: string;
  /** The partner that builds it. Only that partner's supply counts toward it. */
  readonly partnerId: string;
  readonly rackTypeId: string;
  /** How many racks of the rack type the build makes. */
  readonly racks: number;
  readonly plannedStart: IsoDate;
  /** The data center site the racks ship to (for example, FRA-H2). */
  readonly destSite: string;
  /** The date the racks are due at the site. */
  readonly siteDate: IsoDate;
  /** 1 is the highest priority. A larger number is a lower priority. */
  readonly priority: number;
  /** A short free-text label, for example "Customer launch". */
  readonly label: string;
}

/** A partner's stock on hand of one part on the as-of date. */
export interface Stock {
  readonly partnerId: string;
  readonly partId: string;
  readonly onHand: number;
}

/** The fields every inbound lot has, whichever kind it is. */
interface LotFields {
  /** The lot id. A whole PO lot uses the PO number ("PO-4471"). Split rows add a suffix ("PO-4471.1",
   * "PO-4471.2"). Transfer lots are "TR-1", "TR-2" and so on. */
  readonly id: string;
  /** The purchase order number. Split rows keep the original PO. A transfer lot uses its own id here. */
  readonly po: string;
  readonly partId: string;
  /** The partner the lot is delivered to. */
  readonly partnerId: string;
  /** The quantity not yet received. */
  readonly qtyOpen: number;
  /** The current arrival date: the promised date for a supplier lot, or the arrival date of a transfer. */
  readonly date: IsoDate;
  /** The first date promised for this lot. Days late at receipt are counted from it. For a transfer lot it equals
   * `date`. */
  readonly firstPromised: IsoDate;
  /** "closed" once the lot is fully received. Closed lots are no longer supply; their quantity is in stock. */
  readonly status: "open" | "closed";
}

/** A delivery from a supplier on a purchase order. Its likely date follows the supplier's record. */
export interface SupplierLot extends LotFields {
  readonly kind: "supplier";
  readonly supplierId: string;
}

/** A shipment of stock from one partner to another. It always keeps its own date. */
export interface TransferLot extends LotFields {
  readonly kind: "transfer";
  readonly supplierId: null;
}

/** One inbound delivery of a part to a partner. */
export type Lot = SupplierLot | TransferLot;

export type LotKind = Lot["kind"];

export type LotStatus = Lot["status"];

/** One received supplier lot in a supplier's record. The record drives likely dates. */
export interface Receipt {
  readonly supplierId: string;
  /** The id of the lot that was received (a lot id, or a seeded history reference). */
  readonly lotRef: string;
  readonly firstPromised: IsoDate;
  readonly receivedDate: IsoDate;
  /** Days late at receipt: max(0, received date - first promised date). See daysLateAtReceipt in ./likely. */
  readonly daysLate: number;
}

/** A "first in line" decision: at one partner, for one part, this build claims supply before unranked builds. */
export interface FirstInLine {
  readonly partnerId: string;
  readonly partId: string;
  readonly buildId: string;
  /** Lower ranks claim first. Ranked builds always claim before unranked builds. */
  readonly rank: number;
}

/** Everything the Planning_Engine reads. The as-of date is passed separately, so the same plan always gives the same
 * result. */
export interface Plan {
  readonly partners: readonly Partner[];
  readonly lanes: readonly Lane[];
  readonly suppliers: readonly Supplier[];
  readonly parts: readonly Part[];
  readonly rackTypes: readonly RackType[];
  readonly builds: readonly Build[];
  /** One row per partner and part. A missing row means none on hand. */
  readonly stock: readonly Stock[];
  /** Open and closed lots. Only open lots count as supply. */
  readonly lots: readonly Lot[];
  /** Every supplier's received lots, oldest and newest together. The engine picks each supplier's last 8. */
  readonly receipts: readonly Receipt[];
  readonly firstInLine: readonly FirstInLine[];
}

/** One change of a lot's date, kept so the board can show "the third date on this order". */
export interface LotDateEvent {
  readonly lotId: string;
  readonly po: string;
  readonly oldDate: IsoDate;
  readonly newDate: IsoDate;
  /** The date the change was applied. */
  readonly changedAt: IsoDate;
}

// ---------------------------------------------------------------------------------------------------------------
// The calculated result
// ---------------------------------------------------------------------------------------------------------------

/** "promised" uses each open supplier lot's promised date; "likely" uses its likely date. Transfer lots keep their
 * own date in both. */
export type View = "promised" | "likely";

/** Short: late on promised dates, or a part has no supply. AtRisk: on time on promised dates but late on likely
 * dates. Clear: on time on both, with every part supplied. */
export type Status = "Clear" | "AtRisk" | "Short";

/** The stock or lot whose arrival made the cumulative supply reach a build's cumulative requirement. */
export type CoveringSource = { kind: "stock" } | { kind: "lot"; lotId: string; po: string };

/** How one part of one build is covered in one view. */
export interface PartCoverage {
  /** Racks times quantity per rack. */
  required: number;
  /** The build's planned start minus its partner's kit days. */
  needDate: IsoDate;
  /** The first date cumulative supply reaches the cumulative requirement through this build, or null when it never
   * does (no supply). */
  coveredDate: IsoDate | null;
  /** What crossed the line on the covered date, or null when there is no supply. */
  coveringSource: CoveringSource | null;
  /** Ids of open lots of this part at this partner whose date is before the as-of date. They are counted as arriving
   * on the as-of date. */
  pastDueLots: string[];
}

/** One build's result in one view. */
export interface BuildView {
  /** The later of the planned start and (the latest covered date plus kit days). Null when a part has no supply. */
  earliestStart: IsoDate | null;
  /** Earliest start minus planned start, never negative. Null when a part has no supply. */
  daysLate: number | null;
  /** Site date plus days late. Null when a part has no supply. */
  projectedSiteDate: IsoDate | null;
  /** The part with the latest covered date. No supply counts as latest, and ties go to the lowest part id. Empty when
   * the build needs no parts (zero racks, or a rack type with no BOM lines). */
  gatingPart: string;
  /** Coverage of each part the build needs (racks times quantity per rack above zero), keyed by part id, in part id
   * order. A part listed on more than one BOM line is required once, with the quantities added up. */
  parts: Record<string, PartCoverage>;
}

/** One build's result in both views, with its status. */
export interface BuildResult {
  buildId: string;
  status: Status;
  views: Record<View, BuildView>;
}

/** The engine's output for a plan and an as-of date. */
export interface CalculatedResult {
  asOf: IsoDate;
  /** Keyed by build id. */
  builds: Record<string, BuildResult>;
}
