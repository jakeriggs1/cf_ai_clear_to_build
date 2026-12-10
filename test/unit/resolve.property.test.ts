// Feature: clear-to-build, Property 14: The lot resolver reports ambiguity
//
// Validates: Requirements 7.13
//
// For any plan and lot reference, resolveLot returns "one" exactly when one open lot matches, "none" when none
// matches, and "many" with every matching lot id, sorted, when two or more match. A lot is open when its status is
// "open" and it has a quantity above zero. A reference names a lot by its PO or its own lot id, and its part,
// partner and current date narrow the match.
//
// The test has its own matcher to compare against. It follows the same rules with its own code: trimmed, lower-case
// comparison of the PO, lot id and part, the lot's date as written, and for the partner only the exact rule (the
// text is a partner's id, name or city). When the partner text is anything else, such as "Partner 1 (Reno)" or the
// name prefix "Partner", the matcher asks matchPartners which partners the text means, as the task allows.
//
// Plans come from the shared generator. A light tweak adds two kinds of rows it never makes: supplier lots that join
// another lot's PO (a PO with lines for different parts or partners, so the part and partner fields have something
// to narrow), and lots with nothing left open. References are built from the plan's own lots, by PO or by lot id,
// with random subsets of part, partner and date, in random letter case and sometimes with spaces around them. Some
// match nothing: an unknown PO, a PO missing its last character, or a part, partner or date that excludes the lot.
// Most references start from a lot whose PO has two or more rows, so ambiguous references come up often.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LotRef } from "../../src/engine/changes";
import type { IsoDate, Lot, Partner, Plan } from "../../src/engine/types";
import { matchPartners, resolveLot, type LotResolution } from "../../src/engine/validate";
import { arbPlan, arbPlanWith } from "./support/arbitraries";

const NUM_RUNS = 500;

// ---------------------------------------------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------------------------------------------

// An index into a list, taken modulo the list's length.
const index = fc.nat({ max: 99 });

// True about `p` percent of the time. Shrinks toward false.
function percent(p: number): fc.Arbitrary<boolean> {
  return fc.oneof({ weight: 100 - p, arbitrary: fc.constant(false) }, { weight: p, arbitrary: fc.constant(true) });
}

// A change to one lot row: join another supplier lot's PO, and set the open quantity to zero.
interface LotTweak {
  joinPo: boolean;
  target: number;
  zeroQty: boolean;
}

const arbTweak: fc.Arbitrary<LotTweak> = fc.record({ joinPo: percent(30), target: index, zeroQty: percent(10) });

// Lot i gets tweaks[i], or no tweak when the list is shorter. Ids stay as they are, so they stay unique.
function tweakLots(plan: Plan, tweaks: readonly LotTweak[]): Plan {
  const supplierPos = [...new Set(plan.lots.filter((l) => l.kind === "supplier").map((l) => l.po))];
  const lots = plan.lots.map((lot, i): Lot => {
    const t = tweaks[i];
    if (t === undefined) return lot;
    let out: Lot = lot;
    if (t.joinPo && lot.kind === "supplier" && supplierPos.length > 0) {
      out = { ...lot, po: supplierPos[t.target % supplierPos.length] };
    }
    if (t.zeroQty) out = { ...out, qtyOpen: 0 };
    return out;
  });
  return { ...plan, lots };
}

// Mostly plans with at least two lot rows; sometimes the default shape, which can have none.
const arbPlanAndTweaks = fc
  .record({
    generated: fc.oneof(
      { weight: 1, arbitrary: arbPlan },
      { weight: 3, arbitrary: arbPlanWith({ minLots: 2, maxLots: 10 }) },
    ),
    tweaks: fc.array(arbTweak, { maxLength: 10 }),
  })
  .map(({ generated, tweaks }) => ({ plan: tweakLots(generated.plan, tweaks), asOf: generated.asOf }));

// ---------------------------------------------------------------------------------------------------------------
// References
// ---------------------------------------------------------------------------------------------------------------

// How a text is spelled: `mask` picks the case of each letter (null keeps the plan's spelling), and `pad` adds
// spaces around it.
interface RawText {
  mask: number | null;
  pad: boolean;
}

const arbText: fc.Arbitrary<RawText> = fc.record({
  mask: fc.option(fc.nat(), { freq: 3 }),
  pad: percent(10),
});

// The PO field: the lot's PO, the lot's own id, the PO less its last character (a near miss), or a PO that isn't in
// the plan.
type PoForm = "po" | "id" | "nearMiss" | "unknown";
type PartForm = "none" | "own" | "other" | "unknown";
type PartnerForm = "none" | "id" | "name" | "city" | "nameCity" | "idCity" | "namePrefix" | "other" | "unknown";
type DateForm = "none" | "own" | "other" | "unknown";

interface RawRef {
  // When true, the reference starts from a lot whose PO has two or more rows, if the plan has one, so ambiguous
  // references come up often.
  shared: boolean;
  lot: number;
  po: PoForm;
  poText: RawText;
  part: PartForm;
  partIndex: number;
  partText: RawText;
  partner: PartnerForm;
  partnerIndex: number;
  partnerText: RawText;
  date: DateForm;
  dateIndex: number;
}

function weighted<T>(choices: readonly (readonly [T, number])[]): fc.Arbitrary<T> {
  return fc.oneof(...choices.map(([value, weight]) => ({ weight, arbitrary: fc.constant(value) })));
}

const arbRawRef: fc.Arbitrary<RawRef> = fc.record({
  shared: percent(70),
  lot: index,
  po: weighted<PoForm>([
    ["po", 6],
    ["id", 2],
    ["nearMiss", 1],
    ["unknown", 1],
  ]),
  poText: arbText,
  part: weighted<PartForm>([
    ["none", 5],
    ["own", 3],
    ["other", 1],
    ["unknown", 1],
  ]),
  partIndex: index,
  partText: arbText,
  partner: weighted<PartnerForm>([
    ["none", 6],
    ["id", 1],
    ["name", 1],
    ["city", 1],
    ["nameCity", 1],
    ["idCity", 1],
    ["namePrefix", 1],
    ["other", 1],
    ["unknown", 1],
  ]),
  partnerIndex: index,
  partnerText: arbText,
  date: weighted<DateForm>([
    ["none", 5],
    ["own", 3],
    ["other", 1],
    ["unknown", 1],
  ]),
  dateIndex: index,
});

// A reference as separate fields, so a test can drop one. Null means the field is not given.
interface RefFields {
  po: string;
  part: string | null;
  partner: string | null;
  current_date: string | null;
}

const NARROWING = ["part", "partner", "current_date"] as const;
type Narrowing = (typeof NARROWING)[number];

function toLotRef(f: RefFields): LotRef {
  return {
    po: f.po,
    ...(f.part !== null ? { part: f.part } : {}),
    ...(f.partner !== null ? { partner: f.partner } : {}),
    ...(f.current_date !== null ? { current_date: f.current_date } : {}),
  };
}

function dropField(f: RefFields, field: Narrowing): RefFields {
  const out = { ...f };
  out[field] = null;
  return out;
}

// Each letter upper or lower case by one bit of the mask.
function recase(text: string, mask: number): string {
  return [...text].map((c, i) => ((mask >> (i % 30)) & 1 ? c.toUpperCase() : c.toLowerCase())).join("");
}

function spell(text: string, how: RawText): string {
  const cased = how.mask === null ? text : recase(text, how.mask);
  return how.pad ? `  ${cased} ` : cased;
}

const UNKNOWN_PO = "PO-9999";
const UNKNOWN_PART = "ZZ-9";
const UNKNOWN_PARTNER = "Nowhere Freight";
const UNKNOWN_DATE: IsoDate = "1999-12-31";

function partnerText(partner: Partner, form: Exclude<PartnerForm, "none" | "other" | "unknown">): string {
  switch (form) {
    case "id":
      return partner.id;
    case "name":
      return partner.name;
    case "city":
      return partner.city;
    case "nameCity":
      return `${partner.name} (${partner.city})`;
    case "idCity":
      return `${partner.id} ${partner.city}`;
    case "namePrefix":
      return partner.name.split(" ")[0];
  }
}

// The reference a raw draw describes, built from one of the plan's lots (or from nothing when the plan has none).
function buildRef(plan: Plan, asOf: IsoDate, raw: RawRef): RefFields {
  const onSharedPo = plan.lots.filter((l) => plan.lots.some((o) => o !== l && o.po === l.po));
  const pool = raw.shared && onSharedPo.length > 0 ? onSharedPo : plan.lots;
  const lot: Lot | undefined = pool.length > 0 ? pool[raw.lot % pool.length] : undefined;
  const anyPart = plan.parts[raw.partIndex % plan.parts.length];
  const anyPartner = plan.partners[raw.partnerIndex % plan.partners.length];
  const ownPartner = plan.partners.find((p) => p.id === lot?.partnerId) ?? anyPartner;

  let po: string;
  switch (raw.po) {
    case "po":
      po = lot?.po ?? UNKNOWN_PO;
      break;
    case "id":
      po = lot?.id ?? UNKNOWN_PO;
      break;
    case "nearMiss":
      po = lot === undefined ? UNKNOWN_PO : lot.po.slice(0, -1);
      break;
    case "unknown":
      po = UNKNOWN_PO;
      break;
  }

  let part: string | null;
  switch (raw.part) {
    case "none":
      part = null;
      break;
    case "own":
      part = lot?.partId ?? anyPart.id;
      break;
    case "other":
      part = anyPart.id;
      break;
    case "unknown":
      part = UNKNOWN_PART;
      break;
  }

  let partner: string | null;
  switch (raw.partner) {
    case "none":
      partner = null;
      break;
    case "other":
      partner = anyPartner.name;
      break;
    case "unknown":
      partner = UNKNOWN_PARTNER;
      break;
    default:
      partner = partnerText(ownPartner, raw.partner);
  }

  let currentDate: string | null;
  switch (raw.date) {
    case "none":
      currentDate = null;
      break;
    case "own":
      currentDate = lot?.date ?? asOf;
      break;
    case "other":
      currentDate = plan.lots.length > 0 ? plan.lots[raw.dateIndex % plan.lots.length].date : asOf;
      break;
    case "unknown":
      currentDate = UNKNOWN_DATE;
      break;
  }

  return {
    po: spell(po, raw.poText),
    part: part === null ? null : spell(part, raw.partText),
    partner: partner === null ? null : spell(partner, raw.partnerText),
    current_date: currentDate,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The reference matcher
// ---------------------------------------------------------------------------------------------------------------

function key(text: string): string {
  return text.trim().toLowerCase();
}

function isOpenLot(lot: Lot): boolean {
  return lot.status === "open" && lot.qtyOpen > 0;
}

// The partners a partner text means: those whose id, name or city it is, or else what matchPartners says.
function partnersMeant(plan: Plan, text: string): Set<string> {
  const t = key(text);
  const exact = plan.partners.filter((p) => [p.id, p.name, p.city].some((v) => key(v) === t)).map((p) => p.id);
  return new Set(exact.length > 0 ? exact : matchPartners(plan, text));
}

// The ids of the open lots a reference matches, sorted.
function expectedMatches(plan: Plan, ref: RefFields): string[] {
  const po = key(ref.po);
  if (po === "") return [];
  const part = ref.part === null ? null : key(ref.part);
  const partners = ref.partner === null ? null : partnersMeant(plan, ref.partner);
  const date = ref.current_date === null ? null : ref.current_date.trim();
  return plan.lots
    .filter(
      (lot) =>
        isOpenLot(lot) &&
        (key(lot.po) === po || key(lot.id) === po) &&
        (part === null || key(lot.partId) === part) &&
        (partners === null || partners.has(lot.partnerId)) &&
        (date === null || lot.date === date),
    )
    .map((lot) => lot.id)
    .sort();
}

function expectedResolution(ids: readonly string[]): LotResolution {
  if (ids.length === 0) return { kind: "none" };
  if (ids.length === 1) return { kind: "one", lotId: ids[0] };
  return { kind: "many", lotIds: [...ids] };
}

// The lot ids a resolution names.
function idsOf(r: LotResolution): string[] {
  switch (r.kind) {
    case "none":
      return [];
    case "one":
      return [r.lotId];
    case "many":
      return r.lotIds;
  }
}

function resolve(plan: Plan, ref: RefFields): LotResolution {
  return resolveLot(plan, toLotRef(ref));
}

function isSubset(small: readonly string[], big: readonly string[]): boolean {
  return small.every((id) => big.includes(id));
}

// ---------------------------------------------------------------------------------------------------------------
// The properties
// ---------------------------------------------------------------------------------------------------------------

const arbScenario = fc.record({ planAndAsOf: arbPlanAndTweaks, raw: arbRawRef });

describe("Property 14: The lot resolver reports ambiguity", () => {
  it("returns one, none or many by the number of matching open lots, with every match listed in order", () => {
    const kinds = { one: 0, none: 0, many: 0 };

    fc.assert(
      fc.property(arbScenario, ({ planAndAsOf: { plan, asOf }, raw }) => {
        const ref = buildRef(plan, asOf, raw);
        const actual = resolve(plan, ref);
        expect(actual).toStrictEqual(expectedResolution(expectedMatches(plan, ref)));

        // Every id it names is an open lot of the plan.
        for (const id of idsOf(actual)) {
          const lot = plan.lots.find((l) => l.id === id);
          expect(lot !== undefined && isOpenLot(lot)).toBe(true);
        }
        kinds[actual.kind] += 1;
      }),
      { numRuns: NUM_RUNS },
    );

    // Not a rule for every run: across the runs, each kind of answer came up, so each branch of the rule was
    // tested. Measured over five sets of 500 runs: 140 to 180 one, 260 to 310 none and 42 to 58 many. The floors
    // sit well below each.
    expect(kinds.one).toBeGreaterThan(NUM_RUNS / 10);
    expect(kinds.none).toBeGreaterThan(NUM_RUNS / 10);
    expect(kinds.many).toBeGreaterThan(NUM_RUNS / 40);
  });

  it("never matches a closed lot or a lot with nothing open", () => {
    let checked = 0;

    fc.assert(
      fc.property(arbPlanAndTweaks, fc.nat(), ({ plan }, mask) => {
        for (const lot of plan.lots.filter((l) => !isOpenLot(l))) {
          const refs: RefFields[] = [
            { po: lot.po, part: null, partner: null, current_date: null },
            { po: recase(lot.id, mask), part: null, partner: null, current_date: null },
            { po: lot.id, part: lot.partId, partner: lot.partnerId, current_date: lot.date },
          ];
          for (const ref of refs) expect(idsOf(resolve(plan, ref))).not.toContain(lot.id);
          checked += 1;
        }
      }),
      { numRuns: NUM_RUNS },
    );

    // Across the runs there were lots to check: about 490 to 580 lots per 500 runs were closed or had nothing open.
    expect(checked).toBeGreaterThan(NUM_RUNS / 4);
  });

  it("only narrows the match when a part, partner or date is added", () => {
    let narrowedToOne = 0;

    fc.assert(
      fc.property(arbScenario, ({ planAndAsOf: { plan, asOf }, raw }) => {
        const ref = buildRef(plan, asOf, raw);
        const matched = idsOf(resolve(plan, ref));
        const poOnly = idsOf(resolve(plan, { po: ref.po, part: null, partner: null, current_date: null }));
        expect(isSubset(matched, poOnly)).toBe(true);

        for (const field of NARROWING) {
          if (ref[field] === null) continue;
          const wider = idsOf(resolve(plan, dropField(ref, field)));
          expect(isSubset(matched, wider)).toBe(true);
          if (wider.length >= 2 && matched.length === 1) narrowedToOne += 1;
        }
      }),
      { numRuns: NUM_RUNS },
    );

    // Across the runs, adding one field sometimes turned several matches into one: 30 to 45 times per 500 runs.
    expect(narrowedToOne).toBeGreaterThan(NUM_RUNS / 40);
  });

  it("names exactly one lot when the reference is an open lot's own id", () => {
    let checked = 0;
    const partnerForms = ["id", "name", "city"] as const;

    fc.assert(
      fc.property(arbPlanAndTweaks, fc.nat(), fc.nat(), index, ({ plan }, idMask, partnerMask, form) => {
        for (const lot of plan.lots.filter(isOpenLot)) {
          // A whole lot's id is also its PO number, so when another open lot has joined that PO, the id names the
          // PO and rightly matches both. Every other open lot's id names only that lot.
          const sharesItsId = plan.lots.some((o) => o !== lot && isOpenLot(o) && key(o.po) === key(lot.id));
          if (sharesItsId) continue;

          const partner = plan.partners.find((p) => p.id === lot.partnerId);
          if (partner === undefined) throw new Error(`Lot ${lot.id} names a partner that isn't in the plan.`);
          const partnerName = partnerText(partner, partnerForms[form % partnerForms.length]);
          const byId: RefFields = { po: recase(lot.id, idMask), part: null, partner: null, current_date: null };
          const narrowed: RefFields = {
            po: recase(lot.id, idMask),
            part: recase(lot.partId, idMask),
            partner: recase(partnerName, partnerMask),
            current_date: lot.date,
          };
          expect(resolve(plan, byId)).toStrictEqual({ kind: "one", lotId: lot.id });
          expect(resolve(plan, narrowed)).toStrictEqual({ kind: "one", lotId: lot.id });
          checked += 1;
        }
      }),
      { numRuns: NUM_RUNS },
    );

    // Across the runs there were open lots to check: about 1,880 to 2,020 per 500 runs.
    expect(checked).toBeGreaterThan(NUM_RUNS);
  });

  it("ignores letter case in the PO, part and partner", () => {
    fc.assert(
      fc.property(arbScenario, fc.nat(), ({ planAndAsOf: { plan, asOf }, raw }, mask) => {
        const plain: RawText = { mask: null, pad: false };
        const asWritten = buildRef(plan, asOf, { ...raw, poText: plain, partText: plain, partnerText: plain });
        const expected = resolve(plan, asWritten);
        const spellings: RawText[] = [
          { mask: 0, pad: false }, // all lower case
          { mask: 0x3fffffff, pad: false }, // all upper case
          { mask, pad: false }, // mixed
        ];
        for (const how of spellings) {
          const ref = buildRef(plan, asOf, { ...raw, poText: how, partText: how, partnerText: how });
          expect(resolve(plan, ref)).toStrictEqual(expected);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
