// Plan changes: the shapes a pasted update turns into, before and after the plan checks.
//
// A ChangeInput is the flat object the model writes (and the Edit form sends). Every field except `type` is optional,
// because one flat object per change is easier for the model to fill than a union of shapes. The field names are
// snake_case because they are the names the model writes; src/ai/schemas.ts holds the matching zod schema.
//
// validateChanges (./validate) checks each ChangeInput against the plan. A change that passes becomes a
// ResolvedChange: one shape per change type, with every id resolved to the plan's own spelling, ready for
// applyChanges.
//
// An OptionAction is what a fix option does to the plan. fixOptions (./options) produces them and applyOption
// (./apply) applies them.
//
// This module is plain types and constants. Like the rest of the engine, it imports nothing outside src/engine/.

import type { IsoDate } from "./dates";

/** The seven change types an update can make (Requirement 7.3). Anything else is dropped. */
export const CHANGE_TYPES = [
  "lot_date",
  "lot_split",
  "lot_qty",
  "lot_received",
  "new_lot",
  "build_start",
  "build_racks",
] as const;

export type ChangeType = (typeof CHANGE_TYPES)[number];

/** The most changes one message can make (Requirement 7.4). */
export const MAX_CHANGES = 5;

/** A split has at least this many deliveries. */
export const MIN_SPLIT_PARTS = 2;

/** A split has at most this many deliveries. */
export const MAX_SPLIT_PARTS = 4;

/** Dates in a change must be within this many days of the as-of date, before or after (Requirement 7.8). */
export const MAX_DATE_DISTANCE_DAYS = 365;

/**
 * How a change names an existing lot. `po` is a PO number ("PO-4471") or a split row id ("PO-4471.1"). The other
 * fields narrow the match when a PO has more than one open lot. Matching ignores case.
 */
export interface LotRef {
  readonly po: string;
  /** A part id, for example "OPT-SR8". */
  readonly part?: string;
  /** A partner id, name or city, for example "VNL", "Lowmoor Systems", "Venlo" or "Lowmoor Systems (Venlo)". */
  readonly partner?: string;
  /** The lot's current date, "YYYY-MM-DD". */
  readonly current_date?: string;
}

/** One delivery of a lot split. */
export interface SplitPart {
  readonly qty: number;
  readonly date: string;
}

/**
 * One proposed change, as the model writes it. Which fields a type needs:
 *
 * | type           | fields                                                        |
 * | -------------- | ------------------------------------------------------------- |
 * | `lot_date`     | `lot`, `new_date`                                             |
 * | `lot_split`    | `lot`, `splits` (2 to 4 deliveries)                           |
 * | `lot_qty`      | `lot`, `new_qty`                                              |
 * | `lot_received` | `lot`, `qty`, `date` (the received date)                      |
 * | `new_lot`      | `po`, `part`, `partner`, `qty`, `date` (the promised date)    |
 * | `build_start`  | `build`, `new_date`                                           |
 * | `build_racks`  | `build`, `racks`                                              |
 */
export interface ChangeInput {
  readonly type: ChangeType;
  readonly lot?: LotRef;
  readonly new_date?: string;
  readonly splits?: readonly SplitPart[];
  readonly new_qty?: number;
  readonly qty?: number;
  readonly date?: string;
  readonly po?: string;
  readonly part?: string;
  readonly partner?: string;
  readonly build?: string;
  readonly racks?: number;
}

/** A change that passed every plan check, with ids in the plan's own spelling. */
export type ResolvedChange =
  | { readonly type: "lot_date"; readonly lotId: string; readonly newDate: IsoDate }
  | {
      readonly type: "lot_split";
      readonly lotId: string;
      readonly splits: readonly { readonly qty: number; readonly date: IsoDate }[];
    }
  | { readonly type: "lot_qty"; readonly lotId: string; readonly newQty: number }
  | { readonly type: "lot_received"; readonly lotId: string; readonly qty: number; readonly receivedDate: IsoDate }
  | {
      readonly type: "new_lot";
      /** The existing PO's spelling when the PO is already in the plan, otherwise the PO as written, trimmed. */
      readonly po: string;
      readonly partId: string;
      readonly partnerId: string;
      /** Always the part's supplier. */
      readonly supplierId: string;
      readonly qty: number;
      /** The promised date. */
      readonly date: IsoDate;
    }
  | { readonly type: "build_start"; readonly buildId: string; readonly newDate: IsoDate }
  | { readonly type: "build_racks"; readonly buildId: string; readonly racks: number };

/** The name of each plan check. A change card shows one line per failed check. */
export type CheckCode =
  | "UNKNOWN_ID"
  | "AMBIGUOUS_LOT"
  | "NO_OPEN_LOT"
  | "QTY_NOT_POSITIVE_INT"
  | "BAD_DATE"
  | "DATE_OUT_OF_RANGE"
  | "SPLIT_SUM"
  | "RECEIVED_OVER_OPEN"
  | "MISSING_FIELD"
  | "TOO_MANY_CHANGES";

/** One failed plan check. */
export interface Check {
  /** The position of the change in the list, from 0. */
  readonly index: number;
  readonly code: CheckCode;
  /** The field that failed, as a path into the change: "new_date", "lot.po", "splits[1].qty". Absent when the check
   * is about the whole list (TOO_MANY_CHANGES). */
  readonly field?: string;
  /** What is wrong, in plain words, for the change card and the model's retry prompt. */
  readonly message: string;
}

/** The result of validateChanges. */
export interface ValidationResult {
  /** True only when there are no checks. */
  readonly ok: boolean;
  /** Every failed check, in change order. */
  readonly checks: readonly Check[];
  /** One entry per input change: the resolved change, or null when that change failed a check or came after the
   * fifth. */
  readonly resolved: readonly (ResolvedChange | null)[];
}

// ---------------------------------------------------------------------------------------------------------------
// Fix option actions
// ---------------------------------------------------------------------------------------------------------------

/** What confirming a fix option does to the plan (Requirements 11.13 and 11.14). */
export type OptionAction =
  | {
      /** Ship stock on hand from one partner to another. */
      readonly type: "transfer";
      readonly partId: string;
      /** The partner whose stock on hand ships the parts. */
      readonly fromPartnerId: string;
      /** The partner that receives the transfer lot. */
      readonly toPartnerId: string;
      readonly qty: number;
      /** The as-of date plus the lane's transfer days. */
      readonly arrivalDate: IsoDate;
    }
  | {
      /** Rank builds ahead of unranked builds for one part at one partner. */
      readonly type: "first_in_line";
      readonly partnerId: string;
      readonly partId: string;
      /** Build ids, first to last. They get ranks 1, 2, 3 and so on, and replace every rank for this partner and
       * part. */
      readonly order: readonly string[];
    };
