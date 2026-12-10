// Feature: clear-to-build, Property 24: Review asks match the rule
//
// Validates: Requirements 13.7, 13.8
//
// For any review input:
// - there is one confirm-dates ask for each supplier lot whose date changed since the baseline and that covers the
//   gating part of a build that is not Clear;
// - there is one ship ask for each transfer decision since the baseline;
// - there are no other asks.
//
// The asks put a PO's lots into one ask, because split rows PO-x.1 and PO-x.2 are still one order to the supplier. So
// "one ask for each supplier lot" is checked as one ask per PO, listing every qualifying lot of that PO and every
// build those lots hold up. A lot's date counts as changed when an event recorded strictly after the baseline date
// names the lot's id or its PO. A build's gating part is read from its headline view: likely for At risk, promised
// otherwise.
//
// Each input is a generated plan calculated on its as-of date, a baseline date 0 to 14 days before that, up to 8 lot
// date events and up to 4 transfer decisions. Events and decisions are dated from 10 days before the baseline to 10
// days after it, a quarter of them on the baseline day itself. Half the events are for a lot that covers some build's
// headline gating part, a third for any lot of the plan, and the rest for a lot the plan doesn't have. A third of the
// events for a plan lot name it by its PO only (the id of the original lot before a split).
//
// The oracle below is written here, apart from asks.ts. It starts from the plan's lots rather than from the builds,
// and compares dates as text, which orders "YYYY-MM-DD" dates correctly. The last test checks that the inputs reach
// the cases the property is about.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  reviewAsks,
  type Ask,
  type AsksInput,
  type ConfirmDatesAsk,
  type ShipAsk,
  type TransferDecision,
} from "../../src/engine/asks";
import { calculate } from "../../src/engine/calculate";
import { addDays } from "../../src/engine/dates";
import type { BuildResult, CoveringSource, IsoDate, Lot, LotDateEvent, Plan, SupplierLot } from "../../src/engine/types";
import { arbPlan, arbPlanWith, type GeneratedPlan } from "./support/arbitraries";

const NUM_RUNS = 300;

// Inputs drawn, with a fixed seed, to check what the inputs cover.
const COVERAGE_SAMPLES = 1000;

const MAX_EVENTS = 8;
const MAX_TRANSFERS = 4;

// ---------------------------------------------------------------------------------------------------------------
// The oracle
// ---------------------------------------------------------------------------------------------------------------

// What covers the gating part of a build's headline view (likely when At risk, promised otherwise), or null when the
// build needs no parts or its gating part has no supply.
function headlineCover(b: BuildResult): CoveringSource | null {
  const v = b.views[b.status === "AtRisk" ? "likely" : "promised"];
  if (v.gatingPart === "") return null;
  return v.parts[v.gatingPart]?.coveringSource ?? null;
}

// The plan's lot with this id. Generated plans never repeat a lot id (checkGeneratorPromises checks it).
function lotById(plan: Plan, lotId: string): Lot | undefined {
  return plan.lots.find((l) => l.id === lotId);
}

// True when an event recorded on a day `counts` names the lot's id or its PO.
function lotChangedWhen(lot: Lot, input: AsksInput, counts: (changedAt: IsoDate) => boolean): boolean {
  return input.history.some((e) => counts(e.changedAt) && (e.lotId === lot.id || e.po === lot.po));
}

// True when the lot's date changed strictly after the baseline date.
function lotChanged(lot: Lot, input: AsksInput): boolean {
  return lotChangedWhen(lot, input, (changedAt) => changedAt > input.baselineDate);
}

// The builds that are not Clear and whose headline gating part this lot covers.
function buildsHeldUpBy(lotId: string, input: AsksInput): string[] {
  return Object.values(input.result.builds)
    .filter((b) => b.status !== "Clear")
    .filter((b) => {
      const cover = headlineCover(b);
      return cover !== null && cover.kind === "lot" && cover.lotId === lotId;
    })
    .map((b) => b.buildId);
}

// Plain text order by UTF-16 code units. The default array sort uses the same order for strings.
function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// The asks the rule gives. Confirm asks come first, one per PO in PO order, then ship asks in decision id order.
function expectedAsks(input: AsksInput): Ask[] {
  // Every supplier lot whose date changed after the baseline and that holds up at least one build.
  const qualifying = input.plan.lots
    .filter((l): l is SupplierLot => l.kind === "supplier")
    .filter((l) => lotChanged(l, input))
    .map((lot) => ({ lot, builds: buildsHeldUpBy(lot.id, input) }))
    .filter((q) => q.builds.length > 0);

  const pos = [...new Set(qualifying.map((q) => q.lot.po))].sort();
  const confirm = pos.map((po): ConfirmDatesAsk => {
    const ofPo = qualifying.filter((q) => q.lot.po === po);
    return {
      kind: "confirm_dates",
      supplierId: ofPo[0].lot.supplierId,
      po,
      lotIds: ofPo.map((q) => q.lot.id).sort(),
      buildIds: [...new Set(ofPo.flatMap((q) => q.builds))].sort(),
    };
  });

  const ship = input.transfers
    .filter((t) => t.at > input.baselineDate)
    .sort((a, b) => byText(a.decisionId, b.decisionId))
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
    );

  return [...confirm, ...ship];
}

// The oracle relies on two things the generator promises: lot ids are unique, and a PO's lots share one supplier.
function checkGeneratorPromises(plan: Plan): void {
  expect(new Set(plan.lots.map((l) => l.id)).size).toBe(plan.lots.length);
  const supplierOfPo = new Map<string, string | null>();
  for (const lot of plan.lots) {
    if (supplierOfPo.has(lot.po)) expect(lot.supplierId).toBe(supplierOfPo.get(lot.po));
    else supplierOfPo.set(lot.po, lot.supplierId);
  }
}

// The builds listed by the input's confirm asks.
function listedBuilds(asks: readonly Ask[]): string[] {
  return asks.flatMap((a) => (a.kind === "confirm_dates" ? a.buildIds : []));
}

// ---------------------------------------------------------------------------------------------------------------
// The inputs
// ---------------------------------------------------------------------------------------------------------------

// An index into a list, taken modulo the list's length.
const index = fc.nat({ max: 99 });

function nth<T>(list: readonly T[], i: number): T | undefined {
  return list.length === 0 ? undefined : list[i % list.length];
}

// Days from the baseline date: a quarter on the baseline day, a quarter before it and half after it.
const fromBaseline = fc.oneof(
  { weight: 1, arbitrary: fc.constant(0) },
  { weight: 1, arbitrary: fc.integer({ min: -10, max: -1 }) },
  { weight: 2, arbitrary: fc.integer({ min: 1, max: 10 }) },
);

// Which lot an event is for: "plan" is any lot of the plan, "cover" is the lot that covers some build's headline
// gating part (Clear or not), so events often hit the lots that matter, and "unrelated" is a lot the plan doesn't
// have.
type EventTarget = "plan" | "cover" | "unrelated";

interface RawEvent {
  target: EventTarget;
  // Name the lot by its PO only, with the PO as the lot id, as an event recorded before a split does.
  byPo: boolean;
  pick: number;
  when: number;
  oldOffset: number;
  moved: number;
}

const rawEvent: fc.Arbitrary<RawEvent> = fc.record({
  target: fc.oneof(
    { weight: 2, arbitrary: fc.constant<EventTarget>("plan") },
    { weight: 3, arbitrary: fc.constant<EventTarget>("cover") },
    { weight: 1, arbitrary: fc.constant<EventTarget>("unrelated") },
  ),
  byPo: fc.oneof({ weight: 2, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
  pick: index,
  when: fromBaseline,
  oldOffset: fc.integer({ min: -20, max: 60 }),
  moved: fc.integer({ min: -15, max: 15 }).filter((n) => n !== 0),
});

interface RawTransfer {
  id: number;
  when: number;
  build: number;
  part: number;
  from: number;
  to: number;
  qty: number;
  arrive: number;
  lot: number | null;
}

const rawTransfer: fc.Arbitrary<RawTransfer> = fc.record({
  id: fc.nat({ max: 30 }),
  when: fromBaseline,
  build: index,
  part: index,
  from: index,
  to: index,
  qty: fc.integer({ min: 1, max: 60 }),
  arrive: fc.integer({ min: 1, max: 20 }),
  lot: fc.option(fc.integer({ min: 1, max: 9 }), { nil: null }),
});

interface RawScenario {
  generated: GeneratedPlan;
  back: number;
  events: RawEvent[];
  transfers: RawTransfer[];
  eventKeys: number[];
  transferKeys: number[];
}

interface Scenario {
  readonly input: AsksInput;
  /** The same input with the history and the transfers in another order. */
  readonly shuffled: AsksInput;
}

// The list in the order of its keys, ties kept in list order. Distinct keys can give any order.
function permute<T>(list: readonly T[], keys: readonly number[]): T[] {
  return list
    .map((item, i) => ({ item, key: keys[i], i }))
    .sort((a, b) => a.key - b.key || a.i - b.i)
    .map((x) => x.item);
}

function toScenario(raw: RawScenario): Scenario {
  const { plan, asOf } = raw.generated;
  const baselineDate = addDays(asOf, -raw.back);
  const at = (n: number): IsoDate => addDays(baselineDate, n);
  const result = calculate(plan, asOf);

  // The lots that cover some build's headline gating part, in build id order.
  const covering = Object.keys(result.builds)
    .sort()
    .map((id) => headlineCover(result.builds[id]))
    .flatMap((cover) => (cover?.kind === "lot" ? (lotById(plan, cover.lotId) ?? []) : []));

  const pickLot = (e: RawEvent): Lot | undefined => {
    if (e.target === "unrelated") return undefined;
    // With no covering lot, a "cover" event is for any lot of the plan.
    return (e.target === "cover" ? nth(covering, e.pick) : undefined) ?? nth(plan.lots, e.pick);
  };

  const history = raw.events.map((e): LotDateEvent => {
    const lot = pickLot(e);
    const unrelated = `PO-${9000 + e.pick}`;
    const ref =
      lot === undefined
        ? { lotId: unrelated, po: unrelated }
        : e.byPo
          ? { lotId: lot.po, po: lot.po }
          : { lotId: lot.id, po: lot.po };
    const oldDate = at(e.oldOffset);
    return { ...ref, oldDate, newDate: addDays(oldDate, e.moved), changedAt: at(e.when) };
  });

  // Decision ids are unique. "dec-10" sorts before "dec-2" as text.
  const transfers = raw.transfers.map((t): TransferDecision => {
    const decision: TransferDecision = {
      decisionId: `dec-${t.id}`,
      at: at(t.when),
      buildId: nth(plan.builds, t.build)?.id ?? "B99",
      partId: nth(plan.parts, t.part)?.id ?? "A",
      fromPartnerId: nth(plan.partners, t.from)?.id ?? "P1",
      toPartnerId: nth(plan.partners, t.to)?.id ?? "P1",
      qty: t.qty,
      arrivalDate: addDays(asOf, t.arrive),
    };
    return t.lot === null ? decision : { ...decision, lotId: `TR-${t.lot}` };
  });

  const input: AsksInput = { plan, result, baselineDate, history, transfers };
  return {
    input,
    shuffled: { ...input, history: permute(history, raw.eventKeys), transfers: permute(transfers, raw.transferKeys) },
  };
}

// The default plans, and larger ones with more builds and lots, so more builds share a lot.
const arbGeneratedPlan = fc.oneof(arbPlan, arbPlanWith({ minBuilds: 3, maxBuilds: 10, minLots: 2, maxLots: 12 }));

const arbScenario: fc.Arbitrary<Scenario> = fc
  .record({
    generated: arbGeneratedPlan,
    back: fc.integer({ min: 0, max: 14 }),
    events: fc.array(rawEvent, { maxLength: MAX_EVENTS }),
    transfers: fc.uniqueArray(rawTransfer, { maxLength: MAX_TRANSFERS, selector: (t) => t.id }),
    eventKeys: fc.array(fc.nat({ max: 999 }), { minLength: MAX_EVENTS, maxLength: MAX_EVENTS }),
    transferKeys: fc.array(fc.nat({ max: 999 }), { minLength: MAX_TRANSFERS, maxLength: MAX_TRANSFERS }),
  })
  .map(toScenario);

// The input with every event and decision dated on the baseline day removed.
function withoutBaselineDay(input: AsksInput): AsksInput {
  return {
    ...input,
    history: input.history.filter((e) => e.changedAt !== input.baselineDate),
    transfers: input.transfers.filter((t) => t.at !== input.baselineDate),
  };
}

// The input with every event and decision dated on the baseline day moved one day later.
function baselineDayMovedLater(input: AsksInput): AsksInput {
  const later = addDays(input.baselineDate, 1);
  return {
    ...input,
    history: input.history.map((e) => (e.changedAt === input.baselineDate ? { ...e, changedAt: later } : e)),
    transfers: input.transfers.map((t) => (t.at === input.baselineDate ? { ...t, at: later } : t)),
  };
}

// The input with one more event after the baseline for every lot of the plan.
function everyLotChanged(input: AsksInput): AsksInput {
  const changedAt = addDays(input.baselineDate, 1);
  const events = input.plan.lots.map(
    (l): LotDateEvent => ({ lotId: l.id, po: l.po, oldDate: l.firstPromised, newDate: l.date, changedAt }),
  );
  return { ...input, history: [...input.history, ...events] };
}

// ---------------------------------------------------------------------------------------------------------------
// The properties
// ---------------------------------------------------------------------------------------------------------------

describe("Property 24: Review asks match the rule", () => {
  it("gives exactly the oracle's asks, in order", () => {
    fc.assert(
      fc.property(arbScenario, ({ input }) => {
        checkGeneratorPromises(input.plan);
        expect(reviewAsks(input)).toStrictEqual(expectedAsks(input));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("gives the same asks whatever the order of the history and the transfers", () => {
    fc.assert(
      fc.property(arbScenario, ({ input, shuffled }) => {
        expect(reviewAsks(shuffled)).toStrictEqual(reviewAsks(input));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("never lists a Clear build, even when every lot changed after the baseline", () => {
    fc.assert(
      fc.property(arbScenario, ({ input }) => {
        const builds = input.result.builds;
        for (const id of listedBuilds(reviewAsks(input))) expect(builds[id].status).not.toBe("Clear");

        // With every lot changed, the listed builds are exactly the builds that are not Clear and whose headline
        // gating part a supplier lot covers.
        const heldUp = Object.values(builds)
          .filter((b) => {
            const cover = headlineCover(b);
            return (
              b.status !== "Clear" && cover?.kind === "lot" && lotById(input.plan, cover.lotId)?.kind === "supplier"
            );
          })
          .map((b) => b.buildId);
        expect(listedBuilds(reviewAsks(everyLotChanged(input))).sort()).toStrictEqual(heldUp.sort());
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("does not count events or decisions recorded on the baseline day", () => {
    fc.assert(
      fc.property(arbScenario, ({ input }) => {
        expect(reviewAsks(withoutBaselineDay(input))).toStrictEqual(reviewAsks(input));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("does not change its input", () => {
    fc.assert(
      fc.property(arbScenario, ({ input }) => {
        const copy = structuredClone(input);
        reviewAsks(input);
        expect(input).toStrictEqual(copy);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("Property 24: the inputs reach the cases that matter", () => {
  it("give confirm and ship asks, and builds left out for each reason", () => {
    const counts = {
      confirmAsks: 0,
      shipAsks: 0,
      // A confirm ask listing two or more lots of one PO.
      multiLotAsks: 0,
      // A confirm ask listing two or more builds.
      multiBuildAsks: 0,
      // An At risk build listed, so its likely view was read.
      atRiskListed: 0,
      // A listed lot whose only events after the baseline name another lot id on the same PO.
      poOnlyMatches: 0,
      // Builds left out that a changed supplier lot covers, because they are Clear.
      excludedClear: 0,
      // Builds that are not Clear left out because stock covers their gating part.
      excludedStock: 0,
      // Builds that are not Clear left out because a transfer lot covers their gating part, though an event after the
      // baseline names that lot.
      excludedTransfer: 0,
      // Builds that are not Clear left out because their supplier lot didn't change after the baseline.
      excludedUnchanged: 0,
      // Of those, builds whose supplier lot changed on the baseline day.
      excludedBaselineDay: 0,
      // Inputs whose asks change when the baseline-day events and decisions move one day later.
      baselineDayMatters: 0,
    };

    for (const { input } of fc.sample(arbScenario, { numRuns: COVERAGE_SAMPLES, seed: 24 })) {
      const asks = reviewAsks(input);
      for (const a of asks) {
        if (a.kind === "ship") {
          counts.shipAsks += 1;
          continue;
        }
        counts.confirmAsks += 1;
        if (a.lotIds.length >= 2) counts.multiLotAsks += 1;
        if (a.buildIds.length >= 2) counts.multiBuildAsks += 1;
        if (a.buildIds.some((id) => input.result.builds[id].status === "AtRisk")) counts.atRiskListed += 1;
        for (const lotId of a.lotIds) {
          const after = input.history.filter((e) => e.changedAt > input.baselineDate);
          if (after.some((e) => e.po === a.po) && !after.some((e) => e.lotId === lotId)) counts.poOnlyMatches += 1;
        }
      }

      for (const b of Object.values(input.result.builds)) {
        const cover = headlineCover(b);
        const lot = cover?.kind === "lot" ? lotById(input.plan, cover.lotId) : undefined;
        if (b.status === "Clear") {
          if (lot?.kind === "supplier" && lotChanged(lot, input)) counts.excludedClear += 1;
        } else if (cover?.kind === "stock") {
          counts.excludedStock += 1;
        } else if (lot?.kind === "transfer") {
          if (lotChanged(lot, input)) counts.excludedTransfer += 1;
        } else if (lot?.kind === "supplier" && !lotChanged(lot, input)) {
          counts.excludedUnchanged += 1;
          if (lotChangedWhen(lot, input, (changedAt) => changedAt === input.baselineDate)) {
            counts.excludedBaselineDay += 1;
          }
        }
      }

      const moved = reviewAsks(baselineDayMovedLater(input));
      if (JSON.stringify(moved) !== JSON.stringify(asks)) counts.baselineDayMatters += 1;
    }

    // Measured with seed 24 over 1,000 inputs: 194 confirm and 960 ship asks; 8 confirm asks with two or more lots, 62
    // with two or more builds, 42 listing an At risk build, and 31 lots listed through an event for their PO only.
    // Left out: 548 Clear builds covered by a changed supplier lot, 44 builds covered from stock, 36 covered by a
    // changed transfer lot, and 289 whose supplier lot didn't change after the baseline, 79 of them changed on the
    // baseline day. Moving the baseline-day events and decisions one day later changes the asks of 427 inputs.
    expect(counts.confirmAsks).toBeGreaterThan(100);
    expect(counts.shipAsks).toBeGreaterThan(500);
    expect(counts.multiLotAsks).toBeGreaterThan(2);
    expect(counts.multiBuildAsks).toBeGreaterThan(30);
    expect(counts.atRiskListed).toBeGreaterThan(20);
    expect(counts.poOnlyMatches).toBeGreaterThan(15);
    expect(counts.excludedClear).toBeGreaterThan(250);
    expect(counts.excludedStock).toBeGreaterThan(20);
    expect(counts.excludedTransfer).toBeGreaterThan(15);
    expect(counts.excludedUnchanged).toBeGreaterThan(150);
    expect(counts.excludedBaselineDay).toBeGreaterThan(40);
    expect(counts.baselineDayMatters).toBeGreaterThan(200);
  });
});
