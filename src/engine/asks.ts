// The asks of a weekly review (Requirements 13.7 and 13.8): what the planner needs from suppliers and partners.
//
// There are two kinds, and no others:
//
// - Confirm dates, to a supplier. For each build that is not Clear, the review looks at the build's headline view
//   (likely for At risk, promised otherwise; see ./diff), its gating part in that view, and the stock or lot that
//   covers that part. When the cover is a supplier lot whose date changed since the last approved review, the
//   supplier is asked to confirm its dates. The asks are grouped by PO, one per PO, because a split replaces a lot
//   with rows PO-x.1, PO-x.2 that are still one order to the supplier. For the same reason a date change counts when
//   it was recorded for the lot itself or for any lot on the same PO.
// - Ship, to a partner. Each transfer decision made since the last approved review asks the sending partner to ship.
//
// "Since the last approved review" means strictly after the baseline date. A change recorded on the baseline day was
// already in that review.
//
// A build with no supply for its gating part has nothing covering it, so it gets no confirm ask. A build covered from
// stock or by a transfer lot gets none either: there is no supplier date to confirm.
//
// Everything here is a pure function of its input. Nothing reads a clock, and nothing changes the input: every ask
// is a new object.

import { toDay } from "./dates";
import { headlineView } from "./diff";
import type { CalculatedResult, IsoDate, LotDateEvent, Plan, SupplierLot } from "./types";

/** A fix option the planner applied that ships stock from one partner to another. */
export interface TransferDecision {
  decisionId: string;
  /** The date the decision was made. */
  at: IsoDate;
  /** The build the transfer was chosen for. */
  buildId: string;
  partId: string;
  /** The partner that ships the parts. The ship ask goes to it. */
  fromPartnerId: string;
  /** The partner that receives them. */
  toPartnerId: string;
  qty: number;
  arrivalDate: IsoDate;
  /** The transfer lot the decision added, for example "TR-1". */
  lotId?: string;
}

/** What the review's compare step knows when it works out the asks. */
export interface AsksInput {
  /** The current plan. */
  plan: Plan;
  /** calculate(plan, asOf). */
  result: CalculatedResult;
  /** The date of the last approved review. */
  baselineDate: IsoDate;
  /** All lot date events. Only those with `changedAt` after the baseline date count. */
  history: readonly LotDateEvent[];
  /** All transfer decisions. Only those with `at` after the baseline date count. */
  transfers: readonly TransferDecision[];
}

/** One ask in a weekly review. */
export type Ask =
  | {
      /** Ask a supplier to confirm the dates of one PO. */
      kind: "confirm_dates";
      supplierId: string;
      po: string;
      /** The PO's lots that cover a held-up build's gating part, sorted. */
      lotIds: string[];
      /** The builds those lots hold up, sorted. */
      buildIds: string[];
    }
  | {
      /** Ask the sending partner of a transfer decision to ship. */
      kind: "ship";
      fromPartnerId: string;
      toPartnerId: string;
      partId: string;
      qty: number;
      arrivalDate: IsoDate;
      buildId: string;
      decisionId: string;
    };

export type ConfirmDatesAsk = Extract<Ask, { kind: "confirm_dates" }>;

export type ShipAsk = Extract<Ask, { kind: "ship" }>;

/**
 * The review asks: one confirm-dates ask per PO whose changed supplier lot covers the gating part of a build that is
 * not Clear, sorted by PO, then one ship ask per transfer decision made after the baseline date, sorted by decision
 * id. Throws if the baseline date, an event's `changedAt` or a decision's `at` isn't a real "YYYY-MM-DD" date. The
 * input is not changed.
 */
export function reviewAsks(input: AsksInput): Ask[] {
  const baselineDay = toDay(input.baselineDate);
  return [...confirmAsks(input, baselineDay), ...shipAsks(input.transfers, baselineDay)];
}

// ---------------------------------------------------------------------------------------------------------------
// Confirm dates
// ---------------------------------------------------------------------------------------------------------------

// The lots and builds of one PO's ask while they are collected.
interface PoGroup {
  supplierId: string;
  lots: Set<string>;
  builds: Set<string>;
}

function confirmAsks(input: AsksInput, baselineDay: number): ConfirmDatesAsk[] {
  const { plan, result } = input;

  // The lot ids and POs with a date change after the baseline.
  const changedLots = new Set<string>();
  const changedPos = new Set<string>();
  for (const event of input.history) {
    if (toDay(event.changedAt) > baselineDay) {
      changedLots.add(event.lotId);
      changedPos.add(event.po);
    }
  }

  // Supplier lots by id. If a plan repeats a lot id, the first lot with that id counts.
  const supplierLots = new Map<string, SupplierLot>();
  const seen = new Set<string>();
  for (const lot of plan.lots) {
    if (seen.has(lot.id)) continue;
    seen.add(lot.id);
    if (lot.kind === "supplier") supplierLots.set(lot.id, lot);
  }

  const groups = new Map<string, PoGroup>();
  for (const buildId of Object.keys(result.builds).sort(compareText)) {
    const build = result.builds[buildId];
    if (build.status === "Clear") continue;
    const view = build.views[headlineView(build.status)];
    // A build that needs no parts has no gating part, and Object.hasOwn keeps an odd part id from reaching the
    // object's prototype.
    if (view.gatingPart === "" || !Object.hasOwn(view.parts, view.gatingPart)) continue;
    const source = view.parts[view.gatingPart].coveringSource;
    // No supply, or covered from stock: there is no supplier date to confirm.
    if (source === null || source.kind !== "lot") continue;
    const lot = supplierLots.get(source.lotId);
    // A transfer lot, or a lot the plan doesn't have.
    if (lot === undefined) continue;
    if (!changedLots.has(lot.id) && !changedPos.has(lot.po)) continue;

    let group = groups.get(lot.po);
    if (group === undefined) {
      group = { supplierId: lot.supplierId, lots: new Set(), builds: new Set() };
      groups.set(lot.po, group);
    }
    group.lots.add(lot.id);
    group.builds.add(buildId);
  }

  return [...groups.keys()].sort(compareText).map((po): ConfirmDatesAsk => {
    const group = groups.get(po) as PoGroup;
    return {
      kind: "confirm_dates",
      supplierId: group.supplierId,
      po,
      lotIds: [...group.lots].sort(compareText),
      buildIds: [...group.builds].sort(compareText),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Ship
// ---------------------------------------------------------------------------------------------------------------

function shipAsks(transfers: readonly TransferDecision[], baselineDay: number): ShipAsk[] {
  return transfers
    .filter((t) => toDay(t.at) > baselineDay)
    .map(
      (t): ShipAsk => ({
        kind: "ship",
        fromPartnerId: t.fromPartnerId,
        toPartnerId: t.toPartnerId,
        partId: t.partId,
        qty: t.qty,
        arrivalDate: t.arrivalDate,
        buildId: t.buildId,
        decisionId: t.decisionId,
      }),
    )
    .sort((a, b) => compareText(a.decisionId, b.decisionId));
}

// Plain text order by UTF-16 code units, the same on every machine and in every locale. It matches the order the
// build calculation uses for ids.
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
