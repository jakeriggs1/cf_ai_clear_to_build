// Likely dates: the dates a planner can believe, based on each supplier's delivery record.
//
// A supplier's record is its last 8 received lots. When the record has at least 4 receipts, the supplier's likely
// delay is the median of their days late at receipt, rounded up to a whole day and never below zero. An open supplier
// lot's likely date is its promised date plus that delay. A transfer lot is not a supplier promise, so it keeps its
// own date.
//
// Past-due lots are not handled here. `calculate` moves any lot dated before the as-of date to the as-of date, after
// working out its likely date.

import { addDays, daysBetween, toDay } from "./dates";
import type { IsoDate, Lot, Receipt } from "./types";

/** How many of a supplier's most recent receipts make up its record. */
export const SUPPLIER_RECORD_LENGTH = 8;

/** The fewest receipts a supplier needs before its record moves likely dates. */
export const MIN_RECEIPTS_FOR_LIKELY = 4;

/** Days late at receipt: the received date minus the first promised date, or zero when the lot came on or early. */
export function daysLateAtReceipt(firstPromised: IsoDate, received: IsoDate): number {
  return Math.max(0, daysBetween(firstPromised, received));
}

// Oldest first by received date. Ties go by lot reference and then by days late, compared as plain code units, so
// the order never depends on the input order or the locale.
function byReceivedDate(a: Receipt, b: Receipt): number {
  const byDate = toDay(a.receivedDate) - toDay(b.receivedDate);
  if (byDate !== 0) return byDate;
  if (a.lotRef !== b.lotRef) return a.lotRef < b.lotRef ? -1 : 1;
  return a.daysLate - b.daysLate;
}

/**
 * A supplier's record: its last 8 receipts by received date, oldest first. It can hold fewer than 8 when the supplier
 * has fewer receipts. The input is not changed.
 */
export function supplierRecord(receipts: readonly Receipt[], supplierId: string): Receipt[] {
  return receipts
    .filter((r) => r.supplierId === supplierId)
    .sort(byReceivedDate)
    .slice(-SUPPLIER_RECORD_LENGTH);
}

/**
 * A supplier's likely delay in whole days. It is zero when the supplier has fewer than 4 receipts. Otherwise it is the
 * median days late of its last 8 receipts (the mean of the two middle values for an even count), rounded up and never
 * below zero.
 */
export function likelyDelay(receipts: readonly Receipt[], supplierId: string): number {
  const record = supplierRecord(receipts, supplierId);
  if (record.length < MIN_RECEIPTS_FOR_LIKELY) return 0;
  const late = record.map((r) => r.daysLate).sort((a, b) => a - b);
  const mid = Math.floor(late.length / 2);
  const median = late.length % 2 === 1 ? late[mid] : (late[mid - 1] + late[mid]) / 2;
  const rounded = Math.ceil(median);
  return rounded > 0 ? rounded : 0;
}

/**
 * A lot's likely arrival date. A supplier lot arrives on its date plus its supplier's likely delay. A transfer lot
 * keeps its own date. No past-due adjustment is made here.
 */
export function likelyDate(lot: Lot, receipts: readonly Receipt[]): IsoDate {
  if (lot.kind === "transfer") return lot.date;
  return addDays(lot.date, likelyDelay(receipts, lot.supplierId));
}
