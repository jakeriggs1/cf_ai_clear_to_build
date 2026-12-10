// The plan checks for proposed changes (Requirements 7.3 to 7.10 and 7.13).
//
// - coerceNumbers turns quantities the model wrote as strings ("72") into numbers before any schema check.
// - resolveLot finds the open lot a change is about, and says when there is none or more than one.
// - validateChanges runs every plan check on a list of changes and resolves the ones that pass.
//
// None of these change the plan or their input. Names and ids are matched without regard to case or surrounding
// spaces. Dates must be strict "YYYY-MM-DD" strings. Messages are plain words, because they appear on the change card
// and go back to the model in the retry prompt. Dates in messages stay in ISO form, because the engine can't import
// the shared date formatter.

import {
  CHANGE_TYPES,
  MAX_CHANGES,
  MAX_DATE_DISTANCE_DAYS,
  MAX_SPLIT_PARTS,
  MIN_SPLIT_PARTS,
} from "./changes";
import type { ChangeInput, ChangeType, Check, CheckCode, LotRef, ResolvedChange, ValidationResult } from "./changes";
import { isIsoDate, toDay } from "./dates";
import type { Build, IsoDate, Lot, Part, Plan } from "./types";

export type { Check, CheckCode, ValidationResult } from "./changes";

// ---------------------------------------------------------------------------------------------------------------
// Number coercion
// ---------------------------------------------------------------------------------------------------------------

// The keys whose string values are read as numbers. `qty` covers both a change's quantity and each split's quantity.
const NUMERIC_KEYS: ReadonlySet<string> = new Set(["qty", "new_qty", "racks"]);

// A plain decimal number: "72", "-3", "+5", "1.5", ".5", "2.", "1e3".
const PLAIN_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

// A whole number with commas between groups of three digits: "1,200", "12,000,000".
const GROUPED_WHOLE_NUMBER = /^\d{1,3}(?:,\d{3})+$/;

// Model output is parsed JSON, so it has no cycles. The cap is a guard against a pathologically deep value.
const MAX_COERCE_DEPTH = 32;

// The number a string spells, or null when it isn't one of the two accepted forms or isn't finite.
function numberFromText(text: string): number | null {
  const t = text.trim();
  let n: number;
  if (PLAIN_NUMBER.test(t)) n = Number(t);
  else if (GROUPED_WHOLE_NUMBER.test(t)) n = Number(t.replace(/,/g, ""));
  else return null;
  return Number.isFinite(n) ? n : null;
}

/**
 * A copy of `raw` in which number-like strings under the keys `qty`, `new_qty` and `racks` are numbers (Requirement
 * 7.5). It works at any depth, so it takes one change, a list of changes or the whole routing output.
 *
 * Accepted forms, after trimming spaces: plain decimals ("72", " 48 ", "1.5", "-3", "1e3") and whole numbers with
 * comma thousands separators ("1,200"). A comma is never read as a decimal point, so "1,2" stays a string. Any other
 * string ("72 units", "", "NaN") is left as it is, and the schema check then names it. Strings under every other key
 * (dates, ids, names) are never touched. The input is never changed.
 */
export function coerceNumbers(raw: unknown): unknown {
  return coerce(raw, 0);
}

function coerce(value: unknown, depth: number): unknown {
  if (depth > MAX_COERCE_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item: unknown) => coerce(item, depth + 1));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const next =
      NUMERIC_KEYS.has(key) && typeof item === "string" ? (numberFromText(item) ?? item) : coerce(item, depth + 1);
    // defineProperty, not assignment, so a "__proto__" key from JSON.parse stays a plain own property.
    Object.defineProperty(out, key, { value: next, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Matching names and ids
// ---------------------------------------------------------------------------------------------------------------

// Lower case, trimmed, with runs of spaces made single.
function norm(s: string): string {
  return s.trim().replace(/\s+/g, " ").toLowerCase();
}

// The trimmed text of an optional field, or null when it is absent, blank or not a string.
function optionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t === "" ? null : t;
}

function isWordChar(c: string | undefined): boolean {
  return c !== undefined && /^[a-z0-9]$/.test(c);
}

// True when `needle` appears in `haystack` as whole words. Both are already normalized.
function containsWords(haystack: string, needle: string): boolean {
  if (needle === "") return false;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    if (!isWordChar(haystack[at - 1]) && !isWordChar(haystack[at + needle.length])) return true;
    from = at + 1;
  }
}

/**
 * The ids of the partners a piece of text names, sorted. Case and extra spaces are ignored.
 *
 * - An exact match of a partner's id, name or city wins: "VNL", "lowmoor systems", "Venlo".
 * - Otherwise a partner matches when the text contains its id, name or city as whole words ("Lowmoor Systems
 *   (Venlo)", "VNL Venlo"), or when the text is the leading word or words of its name ("Lowmoor").
 *
 * The result is empty when nothing matches, and can hold more than one id when the text fits several partners.
 */
export function matchPartners(plan: Plan, text: string): string[] {
  const t = norm(text);
  if (t === "") return [];
  const exact = plan.partners.filter((p) => [p.id, p.name, p.city].some((v) => norm(v) === t));
  const matched =
    exact.length > 0
      ? exact
      : plan.partners.filter(
          (p) => [p.id, p.name, p.city].some((v) => containsWords(t, norm(v))) || norm(p.name).startsWith(t + " "),
        );
  return matched.map((p) => p.id).sort();
}

function findPart(plan: Plan, text: string): Part | undefined {
  const t = norm(text);
  return plan.parts.find((p) => norm(p.id) === t);
}

function findBuild(plan: Plan, text: string): Build | undefined {
  const t = norm(text);
  return plan.builds.find((b) => norm(b.id) === t);
}

// A lot (open or closed) whose PO number, or else whose lot id, is the text.
function findLotByPo(plan: Plan, text: string): Lot | undefined {
  const t = norm(text);
  return plan.lots.find((l) => norm(l.po) === t) ?? plan.lots.find((l) => norm(l.id) === t);
}

// ---------------------------------------------------------------------------------------------------------------
// The lot resolver
// ---------------------------------------------------------------------------------------------------------------

/** Which open lot a reference names: exactly one, none, or several (with every matching id, sorted). */
export type LotResolution = { kind: "one"; lotId: string } | { kind: "none" } | { kind: "many"; lotIds: string[] };

function isOpen(lot: Lot): boolean {
  return lot.status === "open" && lot.qtyOpen > 0;
}

// The open lots a reference matches, in plan order.
function matchingLots(plan: Plan, ref: LotRef): Lot[] {
  const po = optionalText(ref.po);
  if (po === null) return [];
  const poKey = norm(po);
  const part = optionalText(ref.part);
  const partKey = part === null ? null : norm(part);
  const partner = optionalText(ref.partner);
  const partnerIds = partner === null ? null : new Set(matchPartners(plan, partner));
  const currentDate = optionalText(ref.current_date);
  return plan.lots.filter(
    (lot) =>
      isOpen(lot) &&
      (norm(lot.po) === poKey || norm(lot.id) === poKey) &&
      (partKey === null || norm(lot.partId) === partKey) &&
      (partnerIds === null || partnerIds.has(lot.partnerId)) &&
      (currentDate === null || lot.date === currentDate),
  );
}

/**
 * The open lot (status "open" with a quantity above zero) that `ref` names (Requirement 7.13).
 *
 * `ref.po` matches a lot's PO number, or its lot id, so "PO-4471" matches every open row of PO-4471 and "PO-4471.1"
 * matches only that split row. `part` (a part id), `partner` (see matchPartners) and `current_date` (the lot's date)
 * narrow the match when they are given. Blank fields count as not given.
 */
export function resolveLot(plan: Plan, ref: LotRef): LotResolution {
  const ids = matchingLots(plan, ref)
    .map((lot) => lot.id)
    .sort();
  if (ids.length === 0) return { kind: "none" };
  if (ids.length === 1) return { kind: "one", lotId: ids[0] };
  return { kind: "many", lotIds: ids };
}

// ---------------------------------------------------------------------------------------------------------------
// The plan checks
// ---------------------------------------------------------------------------------------------------------------

const TYPE_LABELS: Readonly<Record<ChangeType, string>> = {
  lot_date: "A lot date change",
  lot_split: "A lot split",
  lot_qty: "A lot quantity change",
  lot_received: "A lot receipt",
  new_lot: "A new lot",
  build_start: "A build start change",
  build_racks: "A rack count change",
};

const CHANGE_TYPE_SET: ReadonlySet<string> = new Set(CHANGE_TYPES);

// A short copy of a value for messages. Strings are quoted, so a stray space or an empty string is visible.
function show(value: unknown): string {
  if (typeof value !== "string") return String(value);
  return JSON.stringify(value.length > 40 ? value.slice(0, 40) + "..." : value);
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

// Collects the checks of one change.
class ChangeChecker {
  readonly checks: Check[] = [];
  readonly plan: Plan;
  readonly asOf: IsoDate;
  private readonly asOfDay: number;
  private readonly index: number;
  private readonly typeLabel: string;

  constructor(plan: Plan, asOf: IsoDate, index: number, typeLabel: string) {
    this.plan = plan;
    this.asOf = asOf;
    // toDay throws if the as-of date itself is invalid, which is a caller error.
    this.asOfDay = toDay(asOf);
    this.index = index;
    this.typeLabel = typeLabel;
  }

  fail(code: CheckCode, field: string, message: string): void {
    this.checks.push({ index: this.index, code, field, message });
  }

  missing(field: string, what: string): void {
    this.fail("MISSING_FIELD", field, `${this.typeLabel} needs ${what}.`);
  }

  // A required id or name: its trimmed text, or null after a MISSING_FIELD check.
  text(value: unknown, field: string, what: string): string | null {
    const t = optionalText(value);
    if (t === null) this.missing(field, what);
    return t;
  }

  // A required quantity: a positive whole number, or null after a check.
  qty(value: unknown, field: string, what: string, label: string): number | null {
    if (isAbsent(value)) {
      this.missing(field, what);
      return null;
    }
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      this.fail(
        "QTY_NOT_POSITIVE_INT",
        field,
        `${capitalize(label)} must be a whole number above zero, not ${show(value)}.`,
      );
      return null;
    }
    return value;
  }

  // A required date: a real "YYYY-MM-DD" date within 365 days of the as-of date, or null after a check. With
  // `notAfterAsOf`, a date after the as-of date also fails, because it hasn't happened yet.
  date(value: unknown, field: string, what: string, label: string, notAfterAsOf = false): IsoDate | null {
    if (isAbsent(value)) {
      this.missing(field, what);
      return null;
    }
    return this.dateValue(value, field, label, notAfterAsOf);
  }

  // The BAD_DATE and DATE_OUT_OF_RANGE checks on a date that is present.
  dateValue(value: unknown, field: string, label: string, notAfterAsOf = false): IsoDate | null {
    if (!isIsoDate(value)) {
      this.fail("BAD_DATE", field, `${capitalize(label)} ${show(value)} is not a real date in YYYY-MM-DD form.`);
      return null;
    }
    const distance = toDay(value) - this.asOfDay;
    if (Math.abs(distance) > MAX_DATE_DISTANCE_DAYS) {
      this.fail(
        "DATE_OUT_OF_RANGE",
        field,
        `${capitalize(label)} ${value} is more than ${MAX_DATE_DISTANCE_DAYS} days from the plan date, ${this.asOf}.`,
      );
      return null;
    }
    if (notAfterAsOf && distance > 0) {
      this.fail(
        "DATE_OUT_OF_RANGE",
        field,
        `${capitalize(label)} ${value} is after the plan date, ${this.asOf}, so it hasn't happened yet.`,
      );
      return null;
    }
    return value;
  }

  // The open lot a change is about, or null after one or more checks. The reference's own fields are checked first;
  // the lot is looked up only when they all pass, so one wrong field gives one check.
  lot(ref: unknown): Lot | null {
    if (ref === undefined || ref === null || typeof ref !== "object" || Array.isArray(ref)) {
      this.missing("lot", "the lot it is about (its PO number)");
      return null;
    }
    const r = ref as Partial<Record<keyof LotRef, unknown>>;
    let usable = true;

    const po = this.text(r.po, "lot.po", "the lot's PO number");
    if (po === null) usable = false;

    const part = optionalText(r.part);
    if (part !== null && findPart(this.plan, part) === undefined) {
      this.fail("UNKNOWN_ID", "lot.part", `There is no part ${show(part)} in the plan.`);
      usable = false;
    }

    const partner = optionalText(r.partner);
    if (partner !== null && matchPartners(this.plan, partner).length === 0) {
      this.fail("UNKNOWN_ID", "lot.partner", `There is no partner ${show(partner)} in the plan.`);
      usable = false;
    }

    // The current date only narrows the match, but it is still a date in the change, so it gets both date checks.
    let currentDate: IsoDate | null = null;
    if (!isAbsent(r.current_date)) {
      currentDate = this.dateValue(r.current_date, "lot.current_date", "the lot's current date");
      if (currentDate === null) usable = false;
    }

    if (po !== null && findLotByPo(this.plan, po) === undefined) {
      this.fail("UNKNOWN_ID", "lot.po", `There is no PO ${show(po)} in the plan.`);
      usable = false;
    }

    if (!usable || po === null) return null;

    const lotRef: LotRef = {
      po,
      ...(part !== null ? { part } : {}),
      ...(partner !== null ? { partner } : {}),
      ...(currentDate !== null ? { current_date: currentDate } : {}),
    };
    const resolution = resolveLot(this.plan, lotRef);
    if (resolution.kind === "none") {
      this.fail("NO_OPEN_LOT", "lot", noOpenLotMessage(lotRef, part, partner));
      return null;
    }
    if (resolution.kind === "many") {
      const listed = resolution.lotIds
        .map((id) => this.plan.lots.find((l) => l.id === id))
        .filter((l): l is Lot => l !== undefined)
        .map((l) => `${l.id} (${l.qtyOpen} due ${l.date})`)
        .join(", ");
      this.fail(
        "AMBIGUOUS_LOT",
        "lot",
        `${po} matches ${resolution.lotIds.length} open lots: ${listed}. Name the lot id or its current date.`,
      );
      return null;
    }

    const lot = this.plan.lots.find((l) => l.id === resolution.lotId);
    if (lot === undefined) return null; // resolveLot only returns ids from the plan
    if (lot.kind === "supplier" && !this.plan.suppliers.some((s) => s.id === lot.supplierId)) {
      this.fail("UNKNOWN_ID", "lot", `The supplier ${show(lot.supplierId)} on ${lot.po} is not in the plan.`);
    }
    return lot;
  }

  build(value: unknown): Build | null {
    const text = this.text(value, "build", "a build");
    if (text === null) return null;
    const build = findBuild(this.plan, text);
    if (build === undefined) this.fail("UNKNOWN_ID", "build", `There is no build ${show(text)} in the plan.`);
    return build ?? null;
  }
}

function noOpenLotMessage(ref: LotRef, part: string | null, partner: string | null): string {
  const filters: string[] = [];
  if (part !== null) filters.push(`part ${part}`);
  if (partner !== null) filters.push(`partner ${show(partner)}`);
  if (ref.current_date !== undefined) filters.push(`date ${ref.current_date}`);
  if (filters.length === 0) return `${ref.po} has no open lot.`;
  const joined =
    filters.length === 1 ? filters[0] : `${filters.slice(0, -1).join(", ")} and ${filters[filters.length - 1]}`;
  return `No open lot on ${ref.po} matches ${joined}.`;
}

// A change as it may arrive at run time: any field can be missing or of the wrong kind.
type RawChange = Partial<Record<keyof ChangeInput, unknown>>;

// The checks of one change and, when it passes them all, the resolved change.
function checkOne(
  plan: Plan,
  asOf: IsoDate,
  index: number,
  change: unknown,
): { checks: Check[]; resolved: ResolvedChange | null } {
  const raw: RawChange = change !== null && typeof change === "object" ? (change as RawChange) : {};
  const type = raw.type;
  if (typeof type !== "string" || !CHANGE_TYPE_SET.has(type)) {
    const message = isAbsent(type) ? "The change has no type." : `${show(type)} is not a change type the App can apply.`;
    return { checks: [{ index, code: "MISSING_FIELD", field: "type", message }], resolved: null };
  }

  const changeType = type as ChangeType;
  const c = new ChangeChecker(plan, asOf, index, TYPE_LABELS[changeType]);
  const resolved = resolveByType(c, changeType, raw);
  return { checks: c.checks, resolved: c.checks.length === 0 ? resolved : null };
}

function resolveByType(c: ChangeChecker, type: ChangeType, raw: RawChange): ResolvedChange | null {
  switch (type) {
    case "lot_date": {
      const lot = c.lot(raw.lot);
      const newDate = c.date(raw.new_date, "new_date", "a new date", "the new date");
      return lot && newDate ? { type, lotId: lot.id, newDate } : null;
    }

    case "lot_split": {
      const lot = c.lot(raw.lot);
      const splits = checkSplits(c, raw.splits, lot);
      return lot && splits ? { type, lotId: lot.id, splits } : null;
    }

    case "lot_qty": {
      const lot = c.lot(raw.lot);
      const newQty = c.qty(raw.new_qty, "new_qty", "a new quantity", "the new quantity");
      return lot && newQty !== null ? { type, lotId: lot.id, newQty } : null;
    }

    case "lot_received": {
      const lot = c.lot(raw.lot);
      const qty = c.qty(raw.qty, "qty", "the quantity received", "the received quantity");
      const receivedDate = c.date(raw.date, "date", "the date it was received", "the received date", true);
      if (lot !== null && qty !== null && qty > lot.qtyOpen) {
        c.fail("RECEIVED_OVER_OPEN", "qty", `${lot.id} has ${lot.qtyOpen} open, but the receipt is for ${qty}.`);
      }
      return lot && qty !== null && receivedDate ? { type, lotId: lot.id, qty, receivedDate } : null;
    }

    case "new_lot": {
      const poText = c.text(raw.po, "po", "a PO number");
      const part = checkNewLotPart(c, raw.part);
      const partnerId = checkNewLotPartner(c, raw.partner);
      const qty = c.qty(raw.qty, "qty", "a quantity", "the quantity");
      const date = c.date(raw.date, "date", "a promised date", "the promised date");
      if (poText === null || part === null || partnerId === null || qty === null || date === null) return null;
      const po = findLotByPo(c.plan, poText)?.po ?? poText;
      return { type, po, partId: part.id, partnerId, supplierId: part.supplierId, qty, date };
    }

    case "build_start": {
      const build = c.build(raw.build);
      const newDate = c.date(raw.new_date, "new_date", "a new planned start", "the new planned start");
      return build && newDate ? { type, buildId: build.id, newDate } : null;
    }

    case "build_racks": {
      const build = c.build(raw.build);
      const racks = c.qty(raw.racks, "racks", "a rack count", "the rack count");
      return build && racks !== null ? { type, buildId: build.id, racks } : null;
    }
  }
}

// A split's deliveries, or null after one or more checks. The sum is checked only when the lot is known and every
// delivery's quantity is valid, so one bad quantity gives one check.
function checkSplits(c: ChangeChecker, value: unknown, lot: Lot | null): { qty: number; date: IsoDate }[] | null {
  if (!Array.isArray(value) || value.length === 0) {
    c.missing("splits", "the deliveries the lot splits into");
    return null;
  }
  let ok = true;
  if (value.length < MIN_SPLIT_PARTS || value.length > MAX_SPLIT_PARTS) {
    c.fail(
      "SPLIT_SUM",
      "splits",
      `A split needs ${MIN_SPLIT_PARTS} to ${MAX_SPLIT_PARTS} deliveries, but this one has ${value.length}.`,
    );
    ok = false;
  }

  const parts: { qty: number; date: IsoDate }[] = [];
  let sum = 0;
  let quantitiesValid = true;
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i];
    const field = `splits[${i}]`;
    const n = i + 1;
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      c.missing(field, `a quantity and a date for delivery ${n}`);
      quantitiesValid = false;
      ok = false;
      continue;
    }
    const split = item as { qty?: unknown; date?: unknown };
    const qty = c.qty(split.qty, `${field}.qty`, `a quantity for delivery ${n}`, `the quantity of delivery ${n}`);
    const date = c.date(split.date, `${field}.date`, `a date for delivery ${n}`, `the date of delivery ${n}`);
    if (qty === null) quantitiesValid = false;
    else sum += qty;
    if (qty === null || date === null) ok = false;
    else parts.push({ qty, date });
  }

  if (lot !== null && quantitiesValid) {
    if (sum !== lot.qtyOpen) {
      c.fail("SPLIT_SUM", "splits", `${lot.id} has ${lot.qtyOpen} open, but the split adds up to ${sum}.`);
      ok = false;
    }
  }
  return ok ? parts : null;
}

function checkNewLotPart(c: ChangeChecker, value: unknown): Part | null {
  const text = c.text(value, "part", "a part");
  if (text === null) return null;
  const part = findPart(c.plan, text);
  if (part === undefined) {
    c.fail("UNKNOWN_ID", "part", `There is no part ${show(text)} in the plan.`);
    return null;
  }
  if (!c.plan.suppliers.some((s) => s.id === part.supplierId)) {
    c.fail("UNKNOWN_ID", "part", `The supplier ${show(part.supplierId)} of part ${part.id} is not in the plan.`);
    return null;
  }
  return part;
}

function checkNewLotPartner(c: ChangeChecker, value: unknown): string | null {
  const text = c.text(value, "partner", "a partner");
  if (text === null) return null;
  const ids = matchPartners(c.plan, text);
  if (ids.length === 0) {
    c.fail("UNKNOWN_ID", "partner", `There is no partner ${show(text)} in the plan.`);
    return null;
  }
  if (ids.length > 1) {
    c.fail(
      "UNKNOWN_ID",
      "partner",
      `${show(text)} matches more than one partner (${ids.join(", ")}). Use the partner id.`,
    );
    return null;
  }
  return ids[0];
}

/**
 * Runs every plan check on a list of proposed changes (Requirements 7.3 to 7.10 and 7.13). It never changes the plan.
 *
 * - Only the first 5 changes are checked. A longer list also gets one TOO_MANY_CHANGES check at index 5, and the
 *   changes after the fifth are not resolved.
 * - Each change reports every check it fails, not just the first, so the change card can name each one. A check
 *   that depends on another value is skipped when that value already failed: the split sum needs a known lot and
 *   valid quantities, a receipt over the open quantity needs a valid quantity, and a lot is looked up only when its
 *   reference's own fields pass.
 * - A type outside the seven gets a MISSING_FIELD check on "type". The schema in src/ai/schemas.ts drops such
 *   changes before they get here (Requirement 20.4).
 *
 * `resolved` has one entry per input change: the resolved change, or null when the change failed or came after the
 * fifth. `asOf` must be a real "YYYY-MM-DD" date; this throws otherwise.
 */
export function validateChanges(plan: Plan, asOf: IsoDate, changes: readonly ChangeInput[]): ValidationResult {
  const checks: Check[] = [];
  const resolved: (ResolvedChange | null)[] = [];
  changes.forEach((change, index) => {
    if (index >= MAX_CHANGES) {
      resolved.push(null);
      return;
    }
    const one = checkOne(plan, asOf, index, change);
    checks.push(...one.checks);
    resolved.push(one.resolved);
  });
  if (changes.length > MAX_CHANGES) {
    checks.push({
      index: MAX_CHANGES,
      code: "TOO_MANY_CHANGES",
      message:
        `One message can make at most ${MAX_CHANGES} changes, but this one has ${changes.length}. ` +
        `Only the first ${MAX_CHANGES} were checked.`,
    });
  }
  return { ok: checks.length === 0, checks, resolved };
}
