// Applying changes and fix options to a plan (Requirements 4.7, 8.6, 8.7, 8.8, 11.13 and 11.14).
//
// - applyChanges applies the changes of one change card, in order, as one unit.
// - applyOption applies the action of one fix option.
//
// Both work on a copy. The input plan is never changed, and the result shares no objects with it. When a change
// can't be applied they throw a ChangeError and return nothing, so a card applies in full or not at all.
//
// Callers run validateChanges (./validate) first. The checks here are the ones that keep the plan itself sound: ids
// that exist, lots that are still open, whole quantities above zero, real dates, splits that add up, receipts no larger
// than what is open, and no lot changed twice on one card. They don't check what only matters for reading an update,
// such as dates within 365 days of the as-of date or at most 5 changes.
//
// Lot ids:
// - A split replaces the lot with one row per delivery, numbered `${po}.1`, `${po}.2` and so on. The numbers start
//   after the highest `${po}.n` the plan already has, so splitting PO-4471.1 when PO-4471.1 and PO-4471.2 exist gives
//   PO-4471.3 and PO-4471.4. A number is never used twice.
// - A new lot uses the PO number as its id when no lot is on that PO yet, and the next `${po}.n` otherwise.
// - A transfer lot is `TR-n`, with the next unused n. It uses the same text as its PO.

import { MAX_SPLIT_PARTS, MIN_SPLIT_PARTS } from "./changes";
import type { OptionAction, ResolvedChange } from "./changes";
import { isIsoDate } from "./dates";
import { daysLateAtReceipt } from "./likely";
import type {
  Build,
  FirstInLine,
  IsoDate,
  Lane,
  Lot,
  LotDateEvent,
  Part,
  Partner,
  Plan,
  RackType,
  Receipt,
  Stock,
  Supplier,
} from "./types";

export type { OptionAction, ResolvedChange } from "./changes";

/** A change or fix option that can't be applied to the plan. The message says why, in plain words. */
export class ChangeError extends Error {
  /** The position of the change that failed, from 0. applyOption always uses 0. */
  readonly index: number;

  constructor(index: number, message: string) {
    super(message);
    this.name = "ChangeError";
    this.index = index;
  }
}

/** What applyChanges returns. */
export interface ApplyResult {
  /** The changed copy of the plan. */
  readonly plan: Plan;
  /** The new date-history events, in change order: one per lot date change and one per row of each split. */
  readonly history: LotDateEvent[];
  /** The receipts added to the supplier record, one per supplier lot received in full. They are in plan.receipts
   * too. */
  readonly receipts: Receipt[];
}

// ---------------------------------------------------------------------------------------------------------------
// The working copy
// ---------------------------------------------------------------------------------------------------------------

// A plan whose arrays can be changed. Records are never changed in place: a changed record replaces the old one.
interface WorkingPlan {
  partners: Partner[];
  lanes: Lane[];
  suppliers: Supplier[];
  parts: Part[];
  rackTypes: RackType[];
  builds: Build[];
  stock: Stock[];
  lots: Lot[];
  receipts: Receipt[];
  firstInLine: FirstInLine[];
}

// A deep copy, so the result shares no objects with the input.
function copyPlan(plan: Plan): WorkingPlan {
  return {
    partners: plan.partners.map((p) => ({ ...p })),
    lanes: plan.lanes.map((l) => ({ ...l })),
    suppliers: plan.suppliers.map((s) => ({ ...s })),
    parts: plan.parts.map((p) => ({ ...p })),
    rackTypes: plan.rackTypes.map((r) => ({ ...r, bom: r.bom.map((line) => ({ ...line })) })),
    builds: plan.builds.map((b) => ({ ...b })),
    stock: plan.stock.map((s) => ({ ...s })),
    lots: plan.lots.map((l) => ({ ...l })),
    receipts: plan.receipts.map((r) => ({ ...r })),
    firstInLine: plan.firstInLine.map((f) => ({ ...f })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Shared checks
// ---------------------------------------------------------------------------------------------------------------

type Fail = (message: string) => never;

function failAt(index: number): Fail {
  return (message: string): never => {
    throw new ChangeError(index, message);
  };
}

// A short copy of a value for messages. Strings are quoted, so an empty string is visible.
function show(value: unknown): string {
  if (typeof value !== "string") return String(value);
  return JSON.stringify(value.length > 40 ? value.slice(0, 40) + "..." : value);
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function checkQty(value: unknown, label: string, fail: Fail): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    fail(`${capitalize(label)} must be a whole number above zero, not ${show(value)}.`);
  }
  return value as number;
}

function checkDate(value: unknown, label: string, fail: Fail): IsoDate {
  if (!isIsoDate(value)) fail(`${capitalize(label)} ${show(value)} is not a real date in YYYY-MM-DD form.`);
  return value as IsoDate;
}

function findPart(w: WorkingPlan, partId: string, fail: Fail): Part {
  return w.parts.find((p) => p.id === partId) ?? fail(`There is no part ${show(partId)} in the plan.`);
}

function findPartner(w: WorkingPlan, partnerId: string, fail: Fail): Partner {
  return w.partners.find((p) => p.id === partnerId) ?? fail(`There is no partner ${show(partnerId)} in the plan.`);
}

function findBuildIndex(w: WorkingPlan, buildId: string, fail: Fail): number {
  const i = w.builds.findIndex((b) => b.id === buildId);
  if (i < 0) fail(`There is no build ${show(buildId)} in the plan.`);
  return i;
}

function stockIndex(w: WorkingPlan, partnerId: string, partId: string): number {
  return w.stock.findIndex((s) => s.partnerId === partnerId && s.partId === partId);
}

// The highest n of any lot id `${po}.n` in the plan, or 0 when there is none.
function highestSuffix(lots: readonly Lot[], po: string): number {
  const prefix = po + ".";
  let max = 0;
  for (const lot of lots) {
    if (!lot.id.startsWith(prefix)) continue;
    const rest = lot.id.slice(prefix.length);
    if (/^\d+$/.test(rest)) max = Math.max(max, Number(rest));
  }
  return max;
}

// The highest n of any lot id or PO "TR-n" in the plan, or 0 when there is none.
function highestTransferNumber(lots: readonly Lot[]): number {
  let max = 0;
  for (const lot of lots) {
    for (const text of [lot.id, lot.po]) {
      const match = /^TR-(\d+)$/.exec(text);
      if (match !== null) max = Math.max(max, Number(match[1]));
    }
  }
  return max;
}

// ---------------------------------------------------------------------------------------------------------------
// applyChanges
// ---------------------------------------------------------------------------------------------------------------

// The state of one applyChanges call.
interface Run {
  readonly w: WorkingPlan;
  readonly at: IsoDate;
  readonly history: LotDateEvent[];
  readonly receipts: Receipt[];
  // Lots changed, split or created by an earlier change in this call. A split's new rows are in it too.
  readonly touched: Set<string>;
}

/**
 * Applies the changes of one change card to a copy of the plan, in order (Requirements 4.7, 8.6, 8.7 and 8.8). `at`
 * is the date the changes are applied, used as `changedAt` in the date history.
 *
 * - lot_date sets the lot's date and records one history event.
 * - lot_split replaces the lot with one open row per delivery (see the lot id rules at the top of this file). Each row
 *   keeps the lot's PO, kind, supplier, part, partner and first promised date. Each row gets one history event, from
 *   the lot's old date to the row's date.
 * - lot_qty sets the open quantity.
 * - lot_received adds the quantity to the partner's stock on hand (creating the stock row if there is none) and takes
 *   it off the lot. A lot with nothing left open is closed. When the last of a supplier lot is received, a receipt
 *   with its days late at receipt joins the supplier's record. Partial receipts and transfer lots add no receipt.
 * - new_lot adds an open supplier lot whose first promised date is its date.
 * - build_start sets the planned start. build_racks sets the rack count.
 *
 * Throws a ChangeError, with the index of the change, when a change names a lot, build, part, partner or supplier the
 * plan doesn't have, names a lot that is no longer open, has a quantity that isn't a whole number above zero or a date
 * that isn't a real "YYYY-MM-DD" date, splits into fewer than 2 or more than 4 deliveries or into quantities that
 * don't add up to the open quantity, receives more than is open, or changes a lot that an earlier change on the card
 * already changed, split or created. The input plan is never changed. Throws a plain Error if `at` isn't a real date.
 */
export function applyChanges(plan: Plan, changes: readonly ResolvedChange[], at: IsoDate): ApplyResult {
  if (!isIsoDate(at)) {
    throw new Error(`Invalid date ${show(at)}: the date changes are applied must be a real date in YYYY-MM-DD form`);
  }
  const run: Run = { w: copyPlan(plan), at, history: [], receipts: [], touched: new Set() };
  changes.forEach((change, index) => applyOne(run, change, index));
  return { plan: run.w, history: run.history, receipts: run.receipts };
}

// The index of the open lot a change is about. It marks the lot as changed by this call.
function takeOpenLot(run: Run, lotId: string, fail: Fail): number {
  if (run.touched.has(lotId)) {
    fail(`${lotId} was already changed by an earlier change on this card. Make one change per lot.`);
  }
  const i = run.w.lots.findIndex((l) => l.id === lotId);
  if (i < 0) fail(`There is no lot ${show(lotId)} in the plan.`);
  const lot = run.w.lots[i];
  if (lot.status !== "open" || lot.qtyOpen <= 0) fail(`${lot.id} is no longer open.`);
  run.touched.add(lotId);
  return i;
}

function applyOne(run: Run, change: ResolvedChange, index: number): void {
  const fail: Fail = failAt(index);
  if (change === null || typeof change !== "object") fail("The change is empty.");
  const { w } = run;

  switch (change.type) {
    case "lot_date": {
      const i = takeOpenLot(run, change.lotId, fail);
      const newDate = checkDate(change.newDate, "the new date", fail);
      const lot = w.lots[i];
      w.lots[i] = { ...lot, date: newDate };
      run.history.push({ lotId: lot.id, po: lot.po, oldDate: lot.date, newDate, changedAt: run.at });
      return;
    }

    case "lot_split": {
      const i = takeOpenLot(run, change.lotId, fail);
      const lot = w.lots[i];
      const splits: unknown = change.splits;
      if (!Array.isArray(splits) || splits.length < MIN_SPLIT_PARTS || splits.length > MAX_SPLIT_PARTS) {
        const count = Array.isArray(splits) ? splits.length : 0;
        fail(`A split needs ${MIN_SPLIT_PARTS} to ${MAX_SPLIT_PARTS} deliveries, but this one has ${count}.`);
      }
      const parts = (splits as readonly unknown[]).map((item, k) => {
        const split = (item !== null && typeof item === "object" ? item : {}) as { qty?: unknown; date?: unknown };
        return {
          qty: checkQty(split.qty, `the quantity of delivery ${k + 1}`, fail),
          date: checkDate(split.date, `the date of delivery ${k + 1}`, fail),
        };
      });
      const sum = parts.reduce((total, p) => total + p.qty, 0);
      if (sum !== lot.qtyOpen) fail(`${lot.id} has ${lot.qtyOpen} open, but the split adds up to ${sum}.`);

      // Number the rows after the highest existing `${po}.n`, counting the lot being split.
      let n = highestSuffix(w.lots, lot.po);
      const rows: Lot[] = parts.map((p) => ({
        ...lot,
        id: `${lot.po}.${++n}`,
        qtyOpen: p.qty,
        date: p.date,
        status: "open" as const,
      }));
      w.lots.splice(i, 1, ...rows);
      for (const row of rows) {
        run.touched.add(row.id);
        run.history.push({ lotId: row.id, po: lot.po, oldDate: lot.date, newDate: row.date, changedAt: run.at });
      }
      return;
    }

    case "lot_qty": {
      const i = takeOpenLot(run, change.lotId, fail);
      const newQty = checkQty(change.newQty, "the new quantity", fail);
      w.lots[i] = { ...w.lots[i], qtyOpen: newQty };
      return;
    }

    case "lot_received": {
      const i = takeOpenLot(run, change.lotId, fail);
      const lot = w.lots[i];
      const qty = checkQty(change.qty, "the received quantity", fail);
      const receivedDate = checkDate(change.receivedDate, "the received date", fail);
      if (qty > lot.qtyOpen) fail(`${lot.id} has ${lot.qtyOpen} open, but the receipt is for ${qty}.`);

      const s = stockIndex(w, lot.partnerId, lot.partId);
      if (s < 0) w.stock.push({ partnerId: lot.partnerId, partId: lot.partId, onHand: qty });
      else w.stock[s] = { ...w.stock[s], onHand: w.stock[s].onHand + qty };

      const remaining = lot.qtyOpen - qty;
      if (remaining > 0) {
        w.lots[i] = { ...lot, qtyOpen: remaining };
        return;
      }
      w.lots[i] = { ...lot, qtyOpen: 0, status: "closed" };
      // The last of a supplier lot is in: it joins the supplier's record (Requirement 4.7). A transfer lot is not a
      // supplier promise, so it adds nothing.
      if (lot.kind === "supplier") {
        const receipt: Receipt = {
          supplierId: lot.supplierId,
          lotRef: lot.id,
          firstPromised: lot.firstPromised,
          receivedDate,
          daysLate: daysLateAtReceipt(lot.firstPromised, receivedDate),
        };
        w.receipts.push(receipt);
        run.receipts.push({ ...receipt });
      }
      return;
    }

    case "new_lot": {
      const po = typeof change.po === "string" ? change.po.trim() : "";
      if (po === "") fail("A new lot needs a PO number.");
      const part = findPart(w, change.partId, fail);
      const partner = findPartner(w, change.partnerId, fail);
      if (!w.suppliers.some((s) => s.id === change.supplierId)) {
        fail(`There is no supplier ${show(change.supplierId)} in the plan.`);
      }
      if (part.supplierId !== change.supplierId) {
        fail(`${change.supplierId} doesn't supply ${part.id}. Its supplier is ${part.supplierId}.`);
      }
      const qty = checkQty(change.qty, "the quantity", fail);
      const date = checkDate(change.date, "the promised date", fail);

      const poInUse = w.lots.some((l) => l.po === po || l.id === po);
      const id = poInUse ? `${po}.${highestSuffix(w.lots, po) + 1}` : po;
      w.lots.push({
        id,
        po,
        kind: "supplier",
        supplierId: part.supplierId,
        partId: part.id,
        partnerId: partner.id,
        qtyOpen: qty,
        date,
        firstPromised: date,
        status: "open",
      });
      run.touched.add(id);
      return;
    }

    case "build_start": {
      const i = findBuildIndex(w, change.buildId, fail);
      const newDate = checkDate(change.newDate, "the new planned start", fail);
      // Only the planned start moves. The site date stays as it is, because the site still expects the racks on the
      // same day.
      w.builds[i] = { ...w.builds[i], plannedStart: newDate };
      return;
    }

    case "build_racks": {
      const i = findBuildIndex(w, change.buildId, fail);
      const racks = checkQty(change.racks, "the rack count", fail);
      w.builds[i] = { ...w.builds[i], racks };
      return;
    }

    default: {
      // Changes can come back from storage, so an unknown type is possible at run time.
      const type: unknown = (change as { type?: unknown }).type;
      fail(`${show(type)} is not a change type the App can apply.`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// applyOption
// ---------------------------------------------------------------------------------------------------------------

/**
 * Applies a fix option's action to a copy of the plan (Requirements 11.13 and 11.14).
 *
 * - transfer takes `qty` off the sending partner's stock on hand of the part and adds an open transfer lot of `qty` at
 *   the receiving partner, arriving on `arrivalDate`. The lot's id and PO are `TR-n`, with the next unused n, and its
 *   first promised date is its arrival date.
 * - first_in_line replaces every first-in-line rank for the partner and part with ranks 1, 2, 3 and so on for the
 *   builds in `order`, first to last.
 *
 * Throws a ChangeError (index 0) when a partner, part or build isn't in the plan, a transfer has the same partner at
 * both ends, ships more than the sender has on hand, or has a quantity that isn't a whole number above zero or an
 * arrival date that isn't a real date, or when a first-in-line order is empty, repeats a build or names a build at
 * another partner. The input plan is never changed.
 */
export function applyOption(plan: Plan, action: OptionAction): Plan {
  const fail: Fail = failAt(0);
  if (action === null || typeof action !== "object") fail("The option is empty.");
  const w = copyPlan(plan);

  switch (action.type) {
    case "transfer": {
      const part = findPart(w, action.partId, fail);
      const from = findPartner(w, action.fromPartnerId, fail);
      const to = findPartner(w, action.toPartnerId, fail);
      if (from.id === to.id) fail(`A transfer needs two different partners, but both ends are ${from.id}.`);
      const qty = checkQty(action.qty, "the transfer quantity", fail);
      const arrivalDate = checkDate(action.arrivalDate, "the arrival date", fail);

      // A plan has one stock row per partner and part. A missing row means none on hand.
      const s = stockIndex(w, from.id, part.id);
      const onHand = s < 0 ? 0 : w.stock[s].onHand;
      if (onHand < qty) fail(`${from.id} has ${onHand} ${part.id} on hand, fewer than the ${qty} to ship.`);
      w.stock[s] = { ...w.stock[s], onHand: onHand - qty };

      const id = `TR-${highestTransferNumber(w.lots) + 1}`;
      w.lots.push({
        id,
        po: id,
        kind: "transfer",
        supplierId: null,
        partId: part.id,
        partnerId: to.id,
        qtyOpen: qty,
        date: arrivalDate,
        firstPromised: arrivalDate,
        status: "open",
      });
      return w;
    }

    case "first_in_line": {
      const partner = findPartner(w, action.partnerId, fail);
      const part = findPart(w, action.partId, fail);
      const order: unknown = action.order;
      if (!Array.isArray(order) || order.length === 0) fail("A first-in-line option needs at least one build.");
      const seen = new Set<string>();
      for (const buildId of order as readonly string[]) {
        const build = w.builds[findBuildIndex(w, buildId, fail)];
        if (build.partnerId !== partner.id) {
          fail(`${build.id} is built at ${build.partnerId}, not ${partner.id}.`);
        }
        if (seen.has(build.id)) fail(`${build.id} is listed twice in the first-in-line order.`);
        seen.add(build.id);
      }

      w.firstInLine = w.firstInLine.filter((f) => !(f.partnerId === partner.id && f.partId === part.id));
      (order as readonly string[]).forEach((buildId, k) => {
        w.firstInLine.push({ partnerId: partner.id, partId: part.id, buildId, rank: k + 1 });
      });
      return w;
    }

    default: {
      // Options can come back from storage, so an unknown type is possible at run time.
      const type: unknown = (action as { type?: unknown }).type;
      return fail(`${show(type)} is not a fix option the App can apply.`);
    }
  }
}
