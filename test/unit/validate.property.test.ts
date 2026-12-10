// Feature: clear-to-build, Property 12: Change validation accepts valid changes and names each failure
//
// Validates: Requirements 7.3, 7.6, 7.7, 7.8, 7.9, 7.10, 20.4
//
// The generators below make changes that are valid against a generated plan, for all seven change types, together
// with the resolved change each one should become. They work the expected result out from the plan's own rows, not
// from src/engine/validate.ts. A lot change names one open lot by its PO plus enough narrowing (part, partner, current
// date) to pick it out, or by its row id. Ids are spelled in mixed case or with spaces around them, which the checks
// allow.
//
// Each mutation then breaks one field of one change in a way that has exactly one right check code:
//
// - an unknown id: a PO, part, partner or build that no row of the plan has;
// - a bad quantity: zero, a negative whole number or a fraction;
// - a bad date: a value that can't be a real YYYY-MM-DD date (day 32, month 13, slashes, a time of day, words);
// - an out-of-range date: a real date 366 or more days from the as-of date, or a receipt dated after it;
// - a split whose deliveries don't add up to the open quantity, or that has 1 or 5 deliveries;
// - a receipt for more than the open quantity;
// - a missing field: deleted, undefined, null, or a blank string;
// - a sixth change;
// - an unlisted type, which parseRouteOutput drops before validation.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseRouteOutput } from "../../src/ai/schemas";
import {
  CHANGE_TYPES,
  MAX_CHANGES,
  MAX_DATE_DISTANCE_DAYS,
  MAX_SPLIT_PARTS,
  MIN_SPLIT_PARTS,
} from "../../src/engine/changes";
import type { ChangeInput, ChangeType, CheckCode, LotRef, ResolvedChange } from "../../src/engine/changes";
import { addDays } from "../../src/engine/dates";
import type { IsoDate, Lot, Partner, Plan } from "../../src/engine/types";
import { validateChanges } from "../../src/engine/validate";
import { arbPlan, arbPlanWith } from "./support/arbitraries";
import type { GeneratedPlan } from "./support/arbitraries";

const NUM_RUNS = 200;

// The rules, restated here so the generators don't read the constants they are checking.
const TYPES: readonly ChangeType[] = [
  "lot_date",
  "lot_split",
  "lot_qty",
  "lot_received",
  "new_lot",
  "build_start",
  "build_racks",
];
const MAX = 5;
const MIN_PARTS = 2;
const MAX_PARTS = 4;
const RANGE = 365;

const LOT_TYPES: ReadonlySet<ChangeType> = new Set<ChangeType>(["lot_date", "lot_split", "lot_qty", "lot_received"]);
const BUILD_TYPES: ReadonlySet<ChangeType> = new Set<ChangeType>(["build_start", "build_racks"]);

// The fields each type needs (the table on ChangeInput in src/engine/changes.ts).
const REQUIRED_FIELDS: Readonly<Record<ChangeType, readonly string[]>> = {
  lot_date: ["lot", "new_date"],
  lot_split: ["lot", "splits"],
  lot_qty: ["lot", "new_qty"],
  lot_received: ["lot", "qty", "date"],
  new_lot: ["po", "part", "partner", "qty", "date"],
  build_start: ["build", "new_date"],
  build_racks: ["build", "racks"],
};

// The top-level quantity and date of each type. A split's quantities and dates are inside `splits`.
const QTY_FIELD: Partial<Record<ChangeType, string>> = {
  lot_qty: "new_qty",
  lot_received: "qty",
  new_lot: "qty",
  build_racks: "racks",
};
const DATE_FIELD: Partial<Record<ChangeType, string>> = {
  lot_date: "new_date",
  lot_received: "date",
  new_lot: "date",
  build_start: "new_date",
};

// ---------------------------------------------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------------------------------------------

function openLots(plan: Plan): Lot[] {
  return plan.lots.filter((l) => l.status === "open" && l.qtyOpen > 0);
}

// Open lots with enough units to split into at least two deliveries of one or more.
function splittableLots(plan: Plan): Lot[] {
  return openLots(plan).filter((l) => l.qtyOpen >= MIN_PARTS);
}

// Plans in which every change type can be made: at least one open lot that can be split.
const richPlanArb = arbPlanWith({ minLots: 1 }).filter((gp) => splittableLots(gp.plan).length > 0);

// The default plan shape, which may have no open lots, or a rich one.
const anyPlanArb: fc.Arbitrary<GeneratedPlan> = fc.oneof(arbPlan, richPlanArb);

// The change types a plan has the rows for.
function availableTypes(plan: Plan): ChangeType[] {
  const hasOpen = openLots(plan).length > 0;
  const canSplit = splittableLots(plan).length > 0;
  return TYPES.filter((type) => {
    if (type === "lot_split") return canSplit;
    if (LOT_TYPES.has(type)) return hasOpen;
    if (BUILD_TYPES.has(type)) return plan.builds.length > 0;
    return plan.parts.length > 0 && plan.partners.length > 0;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Valid changes
// ---------------------------------------------------------------------------------------------------------------

/** A change that is valid against its plan, and what validateChanges should resolve it to. */
interface ValidCase {
  readonly change: ChangeInput;
  readonly expected: ResolvedChange;
  /** The open lot a lot change is about; null for the other types. */
  readonly lot: Lot | null;
}

// How an id or name is written. The checks ignore case and surrounding spaces.
type Spelling = "same" | "lower" | "upper" | "padded";
const spellingArb = fc.constantFrom<Spelling>("same", "lower", "upper", "padded");

function spell(text: string, how: Spelling): string {
  switch (how) {
    case "same":
      return text;
    case "lower":
      return text.toLowerCase();
    case "upper":
      return text.toUpperCase();
    case "padded":
      return `  ${text} `;
  }
}

// A partner written as its id, name or city.
function partnerTextArb(partner: Partner): fc.Arbitrary<string> {
  return fc
    .tuple(fc.constantFrom(partner.id, partner.name, partner.city), spellingArb)
    .map(([text, how]) => spell(text, how));
}

function partnerOf(plan: Plan, id: string): Partner {
  const partner = plan.partners.find((p) => p.id === id);
  if (partner === undefined) throw new Error(`The generated plan has no partner ${id}`);
  return partner;
}

// Days from the as-of date, with the two ends of the range drawn often.
function offsetArb(min: number, max: number): fc.Arbitrary<number> {
  return fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min, max }) },
    { weight: 1, arbitrary: fc.constantFrom(min, max) },
  );
}

// The open lots a reference names, worked out from the plan's own ids: the key is a PO number or a lot id, and the
// other fields narrow the match when they are given.
function namedLots(plan: Plan, key: string, partId?: string, partnerId?: string, date?: IsoDate): Lot[] {
  return openLots(plan).filter(
    (l) =>
      (l.po === key || l.id === key) &&
      (partId === undefined || l.partId === partId) &&
      (partnerId === undefined || l.partnerId === partnerId) &&
      (date === undefined || l.date === date),
  );
}

// A reference that names exactly `lot`. It uses the PO with the drawn narrowing when that is enough, and the lot's
// row id otherwise (a row id names one lot on its own).
function arbLotRef(plan: Plan, lot: Lot): fc.Arbitrary<LotRef> {
  return fc
    .record({
      byRowId: fc.boolean(),
      withPart: fc.boolean(),
      withPartner: fc.boolean(),
      withDate: fc.boolean(),
      poSpelling: spellingArb,
      partSpelling: spellingArb,
      partnerText: partnerTextArb(partnerOf(plan, lot.partnerId)),
    })
    .map((o): LotRef => {
      const partId = o.withPart ? lot.partId : undefined;
      const partnerId = o.withPartner ? lot.partnerId : undefined;
      const date = o.withDate ? lot.date : undefined;
      let key = o.byRowId ? lot.id : lot.po;
      if (namedLots(plan, key, partId, partnerId, date).length !== 1) key = lot.id;
      return {
        po: spell(key, o.poSpelling),
        ...(partId !== undefined ? { part: spell(partId, o.partSpelling) } : {}),
        ...(partnerId !== undefined ? { partner: o.partnerText } : {}),
        ...(date !== undefined ? { current_date: date } : {}),
      };
    });
}

// One valid change of `type`. The plan must have the rows for it (see availableTypes).
function arbValid(gp: GeneratedPlan, type: ChangeType): fc.Arbitrary<ValidCase> {
  const { plan, asOf } = gp;
  const date = (offset: number): IsoDate => addDays(asOf, offset);

  switch (type) {
    case "lot_date":
      return fc.constantFrom(...openLots(plan)).chain((lot) =>
        fc.record({ ref: arbLotRef(plan, lot), offset: offsetArb(-RANGE, RANGE) }).map(
          ({ ref, offset }): ValidCase => ({
            change: { type: "lot_date", lot: ref, new_date: date(offset) },
            expected: { type: "lot_date", lotId: lot.id, newDate: date(offset) },
            lot,
          }),
        ),
      );

    case "lot_split":
      return fc.constantFrom(...splittableLots(plan)).chain((lot) =>
        fc.integer({ min: MIN_PARTS, max: Math.min(MAX_PARTS, lot.qtyOpen) }).chain((n) =>
          fc
            .record({
              ref: arbLotRef(plan, lot),
              // Each delivery gets 1, plus a share of the other qtyOpen - n units cut at these points.
              cuts: fc.array(fc.integer({ min: 0, max: lot.qtyOpen - n }), { minLength: n - 1, maxLength: n - 1 }),
              offsets: fc.array(offsetArb(-RANGE, RANGE), { minLength: n, maxLength: n }),
            })
            .map(({ ref, cuts, offsets }): ValidCase => {
              const bounds = [0, ...[...cuts].sort((a, b) => a - b), lot.qtyOpen - n];
              const splits = offsets.map((o, i) => ({ qty: 1 + bounds[i + 1] - bounds[i], date: date(o) }));
              return {
                change: { type: "lot_split", lot: ref, splits },
                expected: { type: "lot_split", lotId: lot.id, splits: splits.map((s) => ({ ...s })) },
                lot,
              };
            }),
        ),
      );

    case "lot_qty":
      return fc.constantFrom(...openLots(plan)).chain((lot) =>
        fc.record({ ref: arbLotRef(plan, lot), newQty: fc.integer({ min: 1, max: 100_000 }) }).map(
          ({ ref, newQty }): ValidCase => ({
            change: { type: "lot_qty", lot: ref, new_qty: newQty },
            expected: { type: "lot_qty", lotId: lot.id, newQty },
            lot,
          }),
        ),
      );

    case "lot_received":
      return fc.constantFrom(...openLots(plan)).chain((lot) =>
        fc
          .record({
            ref: arbLotRef(plan, lot),
            // Often the whole open quantity, a receipt in full.
            qty: fc.oneof(fc.integer({ min: 1, max: lot.qtyOpen }), fc.constant(lot.qtyOpen)),
            // A receipt is dated on or before the as-of date.
            offset: offsetArb(-RANGE, 0),
          })
          .map(
            ({ ref, qty, offset }): ValidCase => ({
              change: { type: "lot_received", lot: ref, qty, date: date(offset) },
              expected: { type: "lot_received", lotId: lot.id, qty, receivedDate: date(offset) },
              lot,
            }),
          ),
      );

    case "new_lot": {
      // A PO the plan doesn't have yet (plan POs run from PO-4401 to PO-4499), resolved as written, or an existing
      // PO, resolved to the plan's spelling.
      const newPo = fc
        .tuple(fc.integer({ min: 5000, max: 8999 }), spellingArb)
        .map(([n, how]) => ({ text: spell(`PO-${n}`, how), po: spell(`PO-${n}`, how).trim() }));
      const poArbs = [newPo];
      if (plan.lots.length > 0) {
        poArbs.push(
          fc.tuple(fc.constantFrom(...plan.lots), spellingArb).map(([l, how]) => ({ text: spell(l.po, how), po: l.po })),
        );
      }
      return fc
        .record({
          po: fc.oneof(...poArbs),
          part: fc.constantFrom(...plan.parts),
          partSpelling: spellingArb,
          partner: fc
            .constantFrom(...plan.partners)
            .chain((p) => partnerTextArb(p).map((text) => ({ id: p.id, text }))),
          qty: fc.integer({ min: 1, max: 100_000 }),
          offset: offsetArb(-RANGE, RANGE),
        })
        .map(
          ({ po, part, partSpelling, partner, qty, offset }): ValidCase => ({
            change: {
              type: "new_lot",
              po: po.text,
              part: spell(part.id, partSpelling),
              partner: partner.text,
              qty,
              date: date(offset),
            },
            expected: {
              type: "new_lot",
              po: po.po,
              partId: part.id,
              partnerId: partner.id,
              supplierId: part.supplierId,
              qty,
              date: date(offset),
            },
            lot: null,
          }),
        );
    }

    case "build_start":
      return fc
        .record({ build: fc.constantFrom(...plan.builds), how: spellingArb, offset: offsetArb(-RANGE, RANGE) })
        .map(
          ({ build, how, offset }): ValidCase => ({
            change: { type: "build_start", build: spell(build.id, how), new_date: date(offset) },
            expected: { type: "build_start", buildId: build.id, newDate: date(offset) },
            lot: null,
          }),
        );

    case "build_racks":
      return fc
        .record({ build: fc.constantFrom(...plan.builds), how: spellingArb, racks: fc.integer({ min: 1, max: 50 }) })
        .map(
          ({ build, how, racks }): ValidCase => ({
            change: { type: "build_racks", build: spell(build.id, how), racks },
            expected: { type: "build_racks", buildId: build.id, racks },
            lot: null,
          }),
        );
  }
}

// One valid change of any type the plan has the rows for.
function arbAnyValid(gp: GeneratedPlan): fc.Arbitrary<ValidCase> {
  return fc.constantFrom(...availableTypes(gp.plan)).chain((type) => arbValid(gp, type));
}

// ---------------------------------------------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------------------------------------------

// Marks a field to remove rather than set.
const DELETE: unique symbol = Symbol("delete");

type Obj = Record<string, unknown>;

// A deep copy of `change` with the value at `path` ("lot.po", "splits[1].qty") set, or removed for DELETE.
function edited(change: ChangeInput, path: string, value: unknown): Obj {
  const copy = structuredClone(change) as unknown as Obj;
  const keys = path.replace(/\[(\d+)\]/g, ".$1").split(".");
  let holder = copy;
  for (const key of keys.slice(0, -1)) holder = holder[key] as Obj;
  const last = keys[keys.length - 1];
  if (value === DELETE) delete holder[last];
  else holder[last] = value;
  return copy;
}

function need<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("The generator expected a value here");
  return value;
}

const lowerTrim = (s: string): string => s.trim().toLowerCase();

function words(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== "");
}

// Ids and names that no generated plan has. The filters make sure of it for any plan shape.
function unknownPoArb(plan: Plan): fc.Arbitrary<string> {
  return fc
    .constantFrom("PO-9999", "PO-0001", "PO-44010", "XX-4401", "4401")
    .filter((v) => !plan.lots.some((l) => lowerTrim(l.po) === lowerTrim(v) || lowerTrim(l.id) === lowerTrim(v)));
}

function unknownPartArb(plan: Plan): fc.Arbitrary<string> {
  return fc
    .constantFrom("ZZ", "PART-9", "OPT-SR9", "A1")
    .filter((v) => !plan.parts.some((p) => lowerTrim(p.id) === lowerTrim(v)));
}

// Partner text that shares no word with any partner's id, name or city, so it can't match one.
function unknownPartnerArb(plan: Plan): fc.Arbitrary<string> {
  return fc.constantFrom("Acme Assembly", "Nowhere Integration", "Atlantis", "Q9").filter((v) => {
    const mine = new Set(words(v));
    return plan.partners.every((p) => [p.id, p.name, p.city].every((t) => words(t).every((w) => !mine.has(w))));
  });
}

function unknownBuildArb(plan: Plan): fc.Arbitrary<string> {
  return fc
    .constantFrom("B99", "B00", "VNL-9999", "BUILD-1")
    .filter((v) => !plan.builds.some((b) => lowerTrim(b.id) === lowerTrim(v)));
}

// Zero, a negative whole number, or a fraction.
const badQtyArb: fc.Arbitrary<number> = fc.oneof(
  fc.constant(0),
  fc.integer({ min: -100_000, max: -1 }),
  fc.integer({ min: -1000, max: 1000 }).map((n) => n + 0.5),
  fc.double({ min: -1000, max: 1000, noNaN: true }).filter((x) => !Number.isInteger(x)),
);

// Values that can't be a real YYYY-MM-DD date, most of them made from a real date near the as-of date. None is blank,
// which would count as missing.
function badDateArb(asOf: IsoDate): fc.Arbitrary<unknown> {
  const forms = (iso: IsoDate): unknown[] => {
    const [y, m, d] = iso.split("-");
    return [
      `${y}-${m}-32`,
      `${y}-13-${d}`,
      `${y}-00-${d}`,
      `${y}-${m}-00`,
      `${y}-02-30`,
      `${y}-04-31`,
      `${y}/${m}/${d}`,
      `${y}${m}${d}`,
      `${iso}T00:00:00Z`,
      `${d}-${m}-${y}`,
      `${y.slice(2)}-${m}-${d}`,
      Number(`${y}${m}${d}`),
    ];
  };
  const fromDate = fc.tuple(offsetArb(-RANGE, RANGE), fc.nat()).map(([o, k]) => {
    const all = forms(addDays(asOf, o));
    return all[k % all.length];
  });
  return fc.oneof(
    { weight: 4, arbitrary: fromDate },
    { weight: 1, arbitrary: fc.constantFrom<unknown>("Dec 25", "next Tuesday", "TBD", "2026-W52") },
  );
}

// More than 365 days before or after the as-of date, with 366 drawn often.
const farOffsetArb: fc.Arbitrary<number> = fc.oneof(
  fc.constantFrom(RANGE + 1, -(RANGE + 1)),
  fc.integer({ min: RANGE + 1, max: 2000 }),
  fc.integer({ min: -2000, max: -(RANGE + 1) }),
);

// After the as-of date but within range: out of range only for a received date.
const futureOffsetArb: fc.Arbitrary<number> = fc.oneof(fc.constant(1), fc.integer({ min: 1, max: RANGE }));

// Ways a field can be missing. A blank string counts as missing for text, dates and quantities.
const absentScalarArb = fc.constantFrom<unknown>(DELETE, undefined, null, "", "   ");
const absentObjectArb = fc.constantFrom<unknown>(DELETE, undefined, null);
const absentListArb = fc.constantFrom<unknown>(DELETE, undefined, null, []);
const absentItemArb = fc.constantFrom<unknown>(undefined, null);

type MutationKind = Exclude<CheckCode, "AMBIGUOUS_LOT" | "NO_OPEN_LOT" | "TOO_MANY_CHANGES">;

/** A broken copy of a valid change, and the field its one check should name. */
interface Mutated {
  readonly change: unknown;
  readonly field: string;
}

function qtyFields(c: ChangeInput): string[] {
  if (c.type === "lot_split") return need(c.splits).map((_, i) => `splits[${i}].qty`);
  const field = QTY_FIELD[c.type];
  return field === undefined ? [] : [field];
}

function dateFields(c: ChangeInput): string[] {
  const out: string[] = [];
  const field = DATE_FIELD[c.type];
  if (field !== undefined) out.push(field);
  if (c.type === "lot_split") need(c.splits).forEach((_, i) => out.push(`splits[${i}].date`));
  // The lot's current date only narrows the match, but it is a date in the change, so it gets the date checks.
  if (LOT_TYPES.has(c.type)) out.push("lot.current_date");
  return out;
}

function missingTargets(c: ChangeInput): { path: string; absent: fc.Arbitrary<unknown> }[] {
  const out = [{ path: "type", absent: absentScalarArb }];
  for (const field of REQUIRED_FIELDS[c.type]) {
    const absent = field === "lot" ? absentObjectArb : field === "splits" ? absentListArb : absentScalarArb;
    out.push({ path: field, absent });
  }
  if (LOT_TYPES.has(c.type)) out.push({ path: "lot.po", absent: absentScalarArb });
  (c.splits ?? []).forEach((_, i) => {
    out.push(
      { path: `splits[${i}]`, absent: absentItemArb },
      { path: `splits[${i}].qty`, absent: absentScalarArb },
      { path: `splits[${i}].date`, absent: absentScalarArb },
    );
  });
  return out;
}

// One mutation of `kind` of the valid change `vc`, whose type must support it (see MUTATIONS).
function arbMutation(gp: GeneratedPlan, kind: MutationKind, vc: ValidCase): fc.Arbitrary<Mutated> {
  const { plan, asOf } = gp;
  const c = vc.change;
  // Sets the value at `path`; the check names `field`, which is the same path unless given.
  const put =
    (path: string, field: string = path) =>
    (value: unknown): Mutated => ({ change: edited(c, path, value), field });

  switch (kind) {
    case "UNKNOWN_ID": {
      const options: fc.Arbitrary<Mutated>[] = [];
      if (LOT_TYPES.has(c.type)) {
        options.push(
          unknownPoArb(plan).map(put("lot.po")),
          unknownPartArb(plan).map(put("lot.part")),
          unknownPartnerArb(plan).map(put("lot.partner")),
        );
      }
      if (c.type === "new_lot") {
        options.push(unknownPartArb(plan).map(put("part")), unknownPartnerArb(plan).map(put("partner")));
      }
      if (BUILD_TYPES.has(c.type)) options.push(unknownBuildArb(plan).map(put("build")));
      return fc.oneof(...options);
    }

    case "QTY_NOT_POSITIVE_INT":
      return fc.constantFrom(...qtyFields(c)).chain((field) => badQtyArb.map(put(field)));

    case "BAD_DATE":
      return fc.constantFrom(...dateFields(c)).chain((field) => badDateArb(asOf).map(put(field)));

    case "DATE_OUT_OF_RANGE":
      return fc.constantFrom(...dateFields(c)).chain((field) => {
        const offsets =
          c.type === "lot_received" && field === "date" ? fc.oneof(farOffsetArb, futureOffsetArb) : farOffsetArb;
        return offsets.map((o) => put(field)(addDays(asOf, o)));
      });

    case "SPLIT_SUM": {
      const lot = need(vc.lot);
      const splits = need(c.splits);
      // One delivery's quantity moved up or down by 1 or more, staying a positive whole number.
      const sumOff = fc
        .record({
          i: fc.integer({ min: 0, max: splits.length - 1 }),
          delta: fc.integer({ min: 1, max: 60 }),
          up: fc.boolean(),
        })
        .map(({ i, delta, up }) => {
          const qty = splits[i].qty;
          const next = up || qty === 1 ? qty + delta : Math.max(1, qty - delta);
          return put(`splits[${i}].qty`, "splits")(next);
        });
      // Too few or too many deliveries, still adding up to the open quantity.
      const first = splits[0].date;
      const counts = [put("splits")([{ qty: lot.qtyOpen, date: first }])];
      if (lot.qtyOpen > MAX_PARTS) {
        const many = [...Array.from({ length: MAX_PARTS }, () => 1), lot.qtyOpen - MAX_PARTS];
        counts.push(put("splits")(many.map((qty) => ({ qty, date: first }))));
      }
      return fc.oneof({ weight: 3, arbitrary: sumOff }, { weight: 1, arbitrary: fc.constantFrom(...counts) });
    }

    case "RECEIVED_OVER_OPEN": {
      const lot = need(vc.lot);
      return fc
        .oneof(fc.constant(1), fc.integer({ min: 1, max: 1000 }))
        .map((extra) => put("qty")(lot.qtyOpen + extra));
    }

    case "MISSING_FIELD":
      return fc.constantFrom(...missingTargets(c)).chain((t) => t.absent.map(put(t.path)));
  }
}

interface MutationSpec {
  readonly kind: MutationKind;
  readonly what: string;
  /** The change types that have a field this mutation can break. */
  readonly types: readonly ChangeType[];
}

const DATED_TYPES: readonly ChangeType[] = TYPES.filter((t) => t !== "build_racks");

const MUTATIONS: readonly MutationSpec[] = [
  { kind: "UNKNOWN_ID", what: "an unknown PO, part, partner or build", types: TYPES },
  {
    kind: "QTY_NOT_POSITIVE_INT",
    what: "a quantity that is zero, negative or fractional",
    types: ["lot_split", "lot_qty", "lot_received", "new_lot", "build_racks"],
  },
  { kind: "BAD_DATE", what: "a date that isn't a real YYYY-MM-DD date", types: DATED_TYPES },
  {
    kind: "DATE_OUT_OF_RANGE",
    what: "a real date more than 365 days away, or a receipt after the as-of date",
    types: DATED_TYPES,
  },
  { kind: "SPLIT_SUM", what: "a split that doesn't add up to the open quantity", types: ["lot_split"] },
  { kind: "RECEIVED_OVER_OPEN", what: "a receipt for more than the open quantity", types: ["lot_received"] },
  { kind: "MISSING_FIELD", what: "a missing or blank field", types: TYPES },
];

// A plan, 0 to 4 valid changes, and one mutated change to put among them at `pos`.
function arbMutatedSet(m: MutationSpec) {
  // A kind that only lot changes have needs a plan with open lots.
  const planArb = m.types.some((t) => !LOT_TYPES.has(t)) ? anyPlanArb : richPlanArb;
  return planArb.chain((gp) => {
    const available = new Set(availableTypes(gp.plan));
    const types = m.types.filter((t) => available.has(t));
    return fc.record({
      gp: fc.constant(gp),
      target: fc
        .constantFrom(...types)
        .chain((type) => arbValid(gp, type))
        .chain((valid) => arbMutation(gp, m.kind, valid).map((mutated) => ({ valid, mutated }))),
      others: fc.array(arbAnyValid(gp), { maxLength: MAX - 1 }),
      pos: fc.nat({ max: MAX - 1 }),
    });
  });
}

// Change types that are not one of the seven. Case and spacing variants of the seven are left out on purpose.
const unlistedTypeArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom("delete_build", "lot_delete", "set_priority", "first_in_line", "lot_cancel", "new_build"),
  fc.string({ maxLength: 12 }).filter((s) => !TYPES.some((t) => t === s.trim().toLowerCase())),
  fc.constantFrom<unknown>(DELETE, null, 7, true),
);

// ---------------------------------------------------------------------------------------------------------------
// The properties
// ---------------------------------------------------------------------------------------------------------------

describe("Property 12: Change validation accepts valid changes and names each failure", () => {
  it("uses the rules' constants", () => {
    expect([...CHANGE_TYPES]).toEqual(TYPES);
    expect(MAX_CHANGES).toBe(MAX);
    expect(MIN_SPLIT_PARTS).toBe(MIN_PARTS);
    expect(MAX_SPLIT_PARTS).toBe(MAX_PARTS);
    expect(MAX_DATE_DISTANCE_DAYS).toBe(RANGE);
  });

  it("valid sets of 1 to 5 changes pass, with every change resolved to its type and ids", () => {
    const seen = new Set<ChangeType>();
    const arb = anyPlanArb.chain((gp) =>
      fc.record({ gp: fc.constant(gp), cases: fc.array(arbAnyValid(gp), { minLength: 1, maxLength: MAX }) }),
    );
    fc.assert(
      fc.property(arb, ({ gp, cases }) => {
        for (const c of cases) seen.add(c.change.type);
        const result = validateChanges(gp.plan, gp.asOf, cases.map((c) => c.change));
        expect(result).toEqual({ ok: true, checks: [], resolved: cases.map((c) => c.expected) });
      }),
      { numRuns: NUM_RUNS },
    );
    // The generator made every change type.
    expect([...seen].sort()).toEqual([...TYPES].sort());
  });

  for (const m of MUTATIONS) {
    it(`${m.what} gives exactly one ${m.kind} check, on that change`, () => {
      fc.assert(
        fc.property(arbMutatedSet(m), ({ gp, target, others, pos }) => {
          const at = pos % (others.length + 1);
          const changes: unknown[] = others.map((o) => o.change);
          changes.splice(at, 0, target.mutated.change);
          const result = validateChanges(gp.plan, gp.asOf, changes as ChangeInput[]);

          const checks = result.checks.map((c) => [c.index, c.code, c.field]);
          expect(checks).toEqual([[at, m.kind, target.mutated.field]]);
          expect(result.checks[0].message).not.toBe("");
          expect(result.ok).toBe(false);
          const resolved: (ResolvedChange | null)[] = others.map((o) => o.expected);
          resolved.splice(at, 0, null);
          expect(result.resolved).toEqual(resolved);
        }),
        { numRuns: NUM_RUNS },
      );
    });
  }

  it("six or more valid changes give one TOO_MANY_CHANGES check at index 5, and only the first five resolve", () => {
    const arb = anyPlanArb.chain((gp) =>
      fc.record({
        gp: fc.constant(gp),
        cases: fc.array(arbAnyValid(gp), { minLength: MAX + 1, maxLength: MAX + 3 }),
      }),
    );
    fc.assert(
      fc.property(arb, ({ gp, cases }) => {
        const result = validateChanges(gp.plan, gp.asOf, cases.map((c) => c.change));
        expect(result.checks.map((c) => [c.index, c.code])).toEqual([[MAX, "TOO_MANY_CHANGES"]]);
        expect(result.checks[0].field).toBeUndefined();
        expect(result.ok).toBe(false);
        expect(result.resolved).toEqual(cases.map((c, i) => (i < MAX ? c.expected : null)));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("parseRouteOutput drops each change of an unlisted type, counts it, and keeps the rest", () => {
    const arb = anyPlanArb.chain((gp) =>
      fc.record({
        gp: fc.constant(gp),
        kept: fc.array(arbAnyValid(gp), { maxLength: MAX }),
        // An unlisted type on a copy of a valid change, so only the type is wrong.
        unlisted: fc.array(fc.record({ base: arbAnyValid(gp), type: unlistedTypeArb, pos: fc.nat() }), {
          minLength: 1,
          maxLength: 3,
        }),
        asText: fc.boolean(),
      }),
    );
    fc.assert(
      fc.property(arb, ({ gp, kept, unlisted, asText }) => {
        const changes: unknown[] = kept.map((k) => k.change);
        for (const u of unlisted) {
          changes.splice(u.pos % (changes.length + 1), 0, edited(u.base.change, "type", u.type));
        }
        const raw = { kind: "update", changes };

        const parsed = parseRouteOutput(asText ? JSON.stringify(raw) : raw);
        expect(parsed).toMatchObject({ ok: true, dropped: unlisted.length });
        if (!parsed.ok) return;
        expect(parsed.value.changes).toEqual(kept.map((k) => k.change));
        // What is left still passes the plan checks.
        expect(validateChanges(gp.plan, gp.asOf, parsed.value.changes)).toEqual({
          ok: true,
          checks: [],
          resolved: kept.map((k) => k.expected),
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
