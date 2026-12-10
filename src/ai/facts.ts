// The facts objects (Requirement 10.1): what model-written text may say, built by code from the plan and the
// engine's results.
//
// Every model call that writes text for the planner gets one of these objects in its prompt: the explanation of an
// applied change, of the fix options for a build or of an applied fix, the answer to a question, and the weekly
// review draft. The Fact_Checker (./fact-check) then checks the text against the same object, through factsFrom. No
// value here comes from model output. The only arithmetic is adding up claims the engine has already put in order.
//
// The objects are plain JSON: strings, numbers, booleans, null, arrays and objects, with no undefined values. Dates
// are ISO strings ("2026-12-25"); the Fact_Checker accepts the written forms the model uses. Statuses are the
// board's labels ("Clear", "At risk", "Short"), and "view" says which dates a build's numbers are on: "promised" or
// "likely". Partners are named "Lowmoor Systems (Venlo)", or by city where a short name does. Each object holds only
// what its call needs, so the prompt stays small: there is never a dump of the whole plan.

import type { Ask } from "../engine/asks";
import { claimOrder, supplyEvents } from "../engine/calculate";
import type { SupplyEvent } from "../engine/calculate";
import type { OptionAction, ResolvedChange } from "../engine/changes";
import { toDay } from "../engine/dates";
import { diff, headline } from "../engine/diff";
import type { BuildDiff, Headline } from "../engine/diff";
import { likelyDelay, supplierRecord } from "../engine/likely";
import type { FixOption, FixOptionsResult, OptionEffect } from "../engine/options";
import type { Build, BuildResult, CalculatedResult, IsoDate, Lot, LotDateEvent, Plan, View } from "../engine/types";
import { statusLabel } from "../text/format";
import { changeLine } from "../text/templates";
import type { ReviewDecision, ReviewDraftInput } from "../text/templates";

// ---------------------------------------------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------------------------------------------

/** A build's headline: its status and the numbers of its headline view (likely for At risk, promised otherwise). */
export interface HeadlineFacts {
  status: string;
  view: View;
  /** Null when a part has no supply. */
  daysLate: number | null;
  earliestStart: IsoDate | null;
  /** Empty when the build needs no parts. */
  gatingPart: string;
  projectedSiteDate: IsoDate | null;
  /** The date the gating part is covered in the headline view, when the facts have the calculated result. Null
   * when it has no supply. */
  gatingCoveredDate?: IsoDate | null;
}

/** One build in a list of changes: where it goes, and its headline before and after. */
export interface ChangedBuildFacts {
  build: string;
  /** "Lowmoor Systems (Venlo)", or null when the plan doesn't have the build. */
  partner: string | null;
  site: string | null;
  siteDate: IsoDate | null;
  /** Null when the build was added. */
  before: HeadlineFacts | null;
  /** Null when the build was removed. */
  after: HeadlineFacts | null;
}

/** One build's row on the board, in its headline view. */
export interface BoardRowFacts {
  build: string;
  /** The partner's city. */
  partner: string;
  site: string;
  status: string;
  view: View;
  daysLate: number | null;
  earliestStart: IsoDate | null;
  gatingPart: string;
  projectedSiteDate: IsoDate | null;
}

/** A transfer or first-in-line decision, in plain fields. */
export type DecisionFacts =
  | {
      build: string;
      decision: "ship";
      qty: number;
      part: string;
      from: string;
      to: string;
      arrivalDate: IsoDate;
    }
  | {
      build: string;
      decision: "first in line";
      part: string;
      partner: string;
      /** The builds that claim the part first, in order. */
      claimOrder: string[];
    };

// ---------------------------------------------------------------------------------------------------------------
// An applied change
// ---------------------------------------------------------------------------------------------------------------

/** What the explanation of an applied change card is written from. */
export interface ChangeFactsInput {
  /** The card's changes, as they were applied. */
  readonly changes: readonly ResolvedChange[];
  /** The plan before the changes. The card lines describe the changes against it. */
  readonly planBefore: Plan;
  /** The plan after the changes. */
  readonly plan: Plan;
  /** calculate(planBefore, asOf). */
  readonly before: CalculatedResult;
  /** calculate(plan, asOf), on the same as-of date. */
  readonly after: CalculatedResult;
}

/** The part that holds up one or more changed builds at one partner, and the supply behind it. */
export interface GatingPartFacts {
  part: string;
  partner: string;
  /** The view of the numbers below: the headline view of the builds it holds up. */
  view: View;
  /** The partner's stock on hand on the as-of date. */
  onHand: number;
  /** The first lot to arrive on or after the as-of date (a past-due lot counts as arriving on the as-of date), or
   * null when no lot is on its way. */
  firstArrival: { lot: string; qty: number; date: IsoDate } | null;
  /** The changed builds it holds up, in claim order. */
  holdsUp: string[];
  /** Every build that claims the part, in claim order, up to and including the last of `holdsUp`. */
  claimOrder: string[];
  /** The total the builds in `claimOrder` require. */
  cumulativeNeed: number;
}

export interface ChangeFacts {
  kind: "change";
  today: IsoDate;
  /** Each applied change in plain words, as the change card showed it. */
  changes: string[];
  /** Every build whose headline changed, in build id order. */
  builds: ChangedBuildFacts[];
  /** The gating part of each changed build that is not Clear after the change, grouped by partner and part. */
  gatingParts: GatingPartFacts[];
}

/**
 * The facts for explaining an applied change. For the sample email they say that Venlo has 40 OPT-SR8 on hand until
 * 72 arrive on D+16, and that VNL-2071, VNL-2072 and VNL-2073 need 112 between them. The inputs are not changed.
 */
export function changeFacts(input: ChangeFactsInput): ChangeFacts {
  const { plan, after } = input;
  const diffs = diff(input.before, after);
  return {
    kind: "change",
    today: after.asOf,
    changes: input.changes.map((c) => changeLine(c, input.planBefore)),
    builds: changedBuilds(diffs, [plan, input.planBefore], after, input.before),
    gatingParts: gatingParts(diffs, plan, after),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Fix options
// ---------------------------------------------------------------------------------------------------------------

/** How an option changes one build's promised days late. */
export interface OptionEffectFacts {
  build: string;
  beforeStatus: string;
  afterStatus: string;
  beforeDaysLate: number | null;
  afterDaysLate: number | null;
}

/** One fix option, numbered from 1 in rank order. */
export type OptionFacts = {
  rank: number;
  /** The selected build is on time on promised dates with the option. */
  selectedBuildOnTime: boolean;
  /** How many builds the option makes later. */
  buildsMadeLater: number;
  /** The selected build first, then the others in build id order. */
  effects: OptionEffectFacts[];
} & (
  | {
      type: "transfer";
      qty: number;
      part: string;
      from: string;
      to: string;
      /** The lane's transfer days, or null when the plan has no lane. */
      laneDays: number | null;
      arrivalDate: IsoDate;
    }
  | { type: "first in line"; part: string; partner: string; claimOrder: string[] }
);

export interface OptionsFacts {
  kind: "options";
  build: string;
  site: string | null;
  /** The build's gating part on promised dates, or null when it isn't Short. */
  part: string | null;
  partner: string | null;
  /** Best first. */
  options: OptionFacts[];
  /** Why there is no option. Present only when there are none. */
  noFixReason?: string;
}

/** The facts for explaining the fix options of one build, in rank order. The inputs are not changed. */
export function optionsFacts(result: FixOptionsResult, plan: Plan): OptionsFacts {
  const build = findBuild([plan], result.buildId);
  const facts: OptionsFacts = {
    kind: "options",
    build: result.buildId,
    site: build?.destSite ?? null,
    part: result.partId,
    partner: result.partnerId === null ? null : partnerLabel(plan, result.partnerId),
    options: result.options.map((option, i) => optionFacts(option, i + 1, plan)),
  };
  if (result.options.length === 0 && result.noFixReason !== undefined) facts.noFixReason = result.noFixReason;
  return facts;
}

function optionFacts(option: FixOption, rank: number, plan: Plan): OptionFacts {
  const selected = option.effects.filter((e) => e.buildId === option.buildId);
  const others = option.effects.filter((e) => e.buildId !== option.buildId);
  const common = {
    rank,
    selectedBuildOnTime: option.selectedOnTime,
    buildsMadeLater: option.buildsMadeLater,
    effects: [...selected, ...others].map(effectFacts),
  };
  const { action } = option;
  if (action.type === "transfer") {
    return {
      ...common,
      type: "transfer",
      qty: action.qty,
      part: action.partId,
      from: partnerLabel(plan, action.fromPartnerId),
      to: partnerLabel(plan, action.toPartnerId),
      laneDays: laneDays(plan, action.fromPartnerId, action.toPartnerId),
      arrivalDate: action.arrivalDate,
    };
  }
  return {
    ...common,
    type: "first in line",
    part: action.partId,
    partner: partnerLabel(plan, action.partnerId),
    claimOrder: [...action.order],
  };
}

function effectFacts(e: OptionEffect): OptionEffectFacts {
  return {
    build: e.buildId,
    beforeStatus: statusLabel(e.beforeStatus),
    afterStatus: statusLabel(e.afterStatus),
    beforeDaysLate: e.beforeDaysLate,
    afterDaysLate: e.afterDaysLate,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// An applied fix
// ---------------------------------------------------------------------------------------------------------------

export interface FixFacts {
  kind: "fix";
  today: IsoDate;
  fix: DecisionFacts;
  /** Every build whose headline the fix changed, in build id order. */
  builds: ChangedBuildFacts[];
  /** Every build that is not Clear after the fix, in build id order. */
  stillLate: BoardRowFacts[];
}

/**
 * The facts for explaining an applied fix: what it did, the builds it changed and the builds still late. `diffs`
 * compares the results before and after the fix, `plan` is the plan after it and `result` its calculated result, as
 * for fixExplanation. The inputs are not changed.
 */
export function fixFacts(
  option: FixOption,
  diffs: readonly BuildDiff[],
  plan: Plan,
  result: CalculatedResult,
): FixFacts {
  return {
    kind: "fix",
    today: result.asOf,
    fix: decisionFacts({ buildId: option.buildId, action: option.action }, plan),
    builds: changedBuilds(diffs, [plan], result),
    stillLate: boardRows(plan, result).filter((row) => row.status !== statusLabel("Clear")),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// An answer to a question
// ---------------------------------------------------------------------------------------------------------------

/** The ids a question needs, after the lookup filter has kept only those in the plan. */
export interface AnswerLookup {
  readonly builds: readonly string[];
  /** Supplier ids (a supplier name is matched too). */
  readonly suppliers: readonly string[];
  readonly parts: readonly string[];
  /** POs or lot ids. */
  readonly pos: readonly string[];
}

/** What changed since the last approved review. */
export interface SinceReviewInput {
  /** The date the last review was approved. */
  readonly reviewDate: IsoDate;
  /** diff(baseline result, current result). */
  readonly diffs: readonly BuildDiff[];
  /** The fix options applied since the review, oldest first. */
  readonly decisions?: readonly ReviewDecision[];
  /** The change log lines applied since the review, as their cards showed them, oldest first. */
  readonly changes?: readonly string[];
}

export interface AnswerFactsInput {
  readonly plan: Plan;
  /** calculate(plan, asOf). */
  readonly result: CalculatedResult;
  /** Every lot date event on record. They give the dates on each order and the date moves since the review. */
  readonly history: readonly LotDateEvent[];
  readonly lookup: AnswerLookup;
  /** Looked-up ids that are not in the plan. Any lookup id this function can't find is added to them. */
  readonly notInPlan?: readonly string[];
  /** Null when no review has been approved yet. */
  readonly sinceReview: SinceReviewInput | null;
}

/** How a build stands in one view. */
export interface ViewFacts {
  daysLate: number | null;
  earliestStart: IsoDate | null;
  gatingPart: string;
  projectedSiteDate: IsoDate | null;
}

/** A looked-up build, with the parts that hold it up and the supply of its gating part. */
export interface BuildDetailFacts {
  build: string;
  partner: string;
  rackType: string;
  racks: number;
  /** 1 is the highest. */
  priority: number;
  label: string;
  plannedStart: IsoDate;
  /** The planned start minus the partner's kit days. Null when the build needs no parts. */
  needDate: IsoDate | null;
  kitDays: number | null;
  site: string;
  siteDate: IsoDate;
  status: string;
  /** The view of `heldUpBy` and `gatingSupply`. */
  view: View;
  promised: ViewFacts;
  likely: ViewFacts;
  /** The gating part, and every part covered after the need date or not at all, in the headline view. */
  heldUpBy: {
    part: string;
    required: number;
    coveredDate: IsoDate | null;
    /** "stock", a lot id, or null for no supply. */
    coveredBy: string | null;
    pastDueLots?: string[];
  }[];
  /** The partner's supply of the gating part in the headline view, and the claims on it through this build. Null
   * when the build needs no parts. */
  gatingSupply: {
    part: string;
    onHand: number;
    /** The first lots to arrive, at most MAX_ARRIVALS. */
    arrivals: { lot: string; qty: number; date: IsoDate }[];
    /** In claim order, up to and including this build. */
    claims: { build: string; required: number; cumulative: number }[];
  } | null;
}

/** A looked-up supplier and its delivery record. */
export interface SupplierFacts {
  supplier: string;
  name: string;
  record: {
    /** Days late at receipt of the last 8 received lots, oldest first. */
    daysLate: number[];
    /** The median of `daysLate`, or null with no receipts. */
    median: number | null;
    /** How many of them arrived on time. */
    onTime: number;
    /** The supplier's likely delay in days: the median rounded up, or 0 with fewer than 4 receipts. */
    likelyDelay: number;
  };
  parts: string[];
  openLots: { lot: string; part: string; partner: string; qty: number; date: IsoDate }[];
  /** Builds that use any of the supplier's parts. */
  buildsUsingParts: string[];
  /** Builds that are not Clear and whose gating part is one of the supplier's. */
  buildsHeldUp: string[];
}

/** A looked-up part at each partner that holds, receives or needs it. */
export interface PartFacts {
  part: string;
  description: string;
  supplier: string;
  partners: {
    partner: string;
    onHand: number;
    openLots: { lot: string; qty: number; date: IsoDate }[];
    /** The builds that need it, in claim order. */
    builds: { build: string; required: number }[];
  }[];
}

/** A looked-up purchase order: its lots and its dates. */
export interface OrderFacts {
  po: string;
  supplier: string | null;
  lots: {
    lot: string;
    part: string;
    partner: string;
    qty: number;
    date: IsoDate;
    firstPromised: IsoDate;
    status: "open" | "closed";
  }[];
  /** Every date recorded for the order, first to last. */
  datesOnOrder: IsoDate[];
  dateCount: number;
  /** Builds whose headline view is covered by one of the order's lots, for the order's part. */
  covers: string[];
}

/** A build's status, days late and gating part in its headline view, without its dates. */
export interface BriefHeadlineFacts {
  status: string;
  view: View;
  daysLate: number | null;
  gatingPart: string;
}

/** One build that changed since the review. The board has its current dates, so this entry leaves them out. */
export interface SinceReviewBuildFacts {
  build: string;
  site: string | null;
  before: BriefHeadlineFacts | null;
  after: BriefHeadlineFacts | null;
}

export interface SinceReviewFacts {
  reviewDate: IsoDate;
  /** Every build whose headline changed since the review, in build id order. */
  builds: SinceReviewBuildFacts[];
  /** Lot date moves recorded after the review date, oldest first. `dateNumber` is the moved-to date's place in the
   * order's dates (3 for its third date). */
  lotDateMoves: { lot: string; po: string; from: IsoDate; to: IsoDate; changedOn: IsoDate; dateNumber: number }[];
  decisions: DecisionFacts[];
  changes: string[];
}

export interface AnswerFacts {
  kind: "answer";
  today: IsoDate;
  /** Every build on the board, in build id order. */
  board: BoardRowFacts[];
  builds?: BuildDetailFacts[];
  suppliers?: SupplierFacts[];
  parts?: PartFacts[];
  orders?: OrderFacts[];
  /** Null when no review has been approved yet. */
  sinceReview: SinceReviewFacts | null;
  /** Looked-up ids that are not in the plan. */
  not_in_plan?: string[];
}

/** The most arrivals listed for a looked-up build's gating part. */
export const MAX_ARRIVALS = 5;

/**
 * The facts for answering a question: the board's headline for every build, the details of each looked-up build,
 * supplier, part and order, and what changed since the last review. A section with nothing looked up is left out.
 * The inputs are not changed.
 */
export function answerFacts(input: AnswerFactsInput): AnswerFacts {
  const { plan, result, lookup } = input;
  const missing: string[] = [...(input.notInPlan ?? [])];
  const pick = <T>(ids: readonly string[], find: (id: string) => T | undefined): T[] => {
    const out: T[] = [];
    for (const id of ids) {
      const found = find(id);
      if (found === undefined) missing.push(id);
      else if (!out.includes(found)) out.push(found);
    }
    return out;
  };

  const builds = pick(lookup.builds, (id) =>
    plan.builds.find((b) => sameId(b.id, id) && Object.hasOwn(result.builds, b.id)),
  );
  const suppliers = pick(lookup.suppliers, (id) =>
    plan.suppliers.find((s) => sameId(s.id, id) || sameId(s.name, id)),
  );
  const parts = pick(lookup.parts, (id) => plan.parts.find((p) => sameId(p.id, id)));
  const pos = pick(lookup.pos, (id) => plan.lots.find((l) => sameId(l.po, id) || sameId(l.id, id))?.po);

  const facts: AnswerFacts = {
    kind: "answer",
    today: result.asOf,
    board: boardRows(plan, result),
    sinceReview: input.sinceReview === null ? null : sinceReviewFacts(input.sinceReview, plan, input.history),
  };
  if (builds.length > 0) facts.builds = builds.map((b) => buildDetail(b, plan, result));
  if (suppliers.length > 0) facts.suppliers = suppliers.map((s) => supplierFacts(s.id, plan, result));
  if (parts.length > 0) facts.parts = parts.map((p) => partFacts(p.id, plan, result));
  if (pos.length > 0) facts.orders = pos.map((po) => orderFacts(po, plan, result, input.history));
  const notInPlan = [...new Set(missing.map((id) => id.trim()).filter((id) => id !== ""))];
  if (notInPlan.length > 0) facts.not_in_plan = notInPlan;
  return facts;
}

function buildDetail(build: Build, plan: Plan, result: CalculatedResult): BuildDetailFacts {
  const res = result.builds[build.id];
  const head = headline(res);
  const view = res.views[head.view];
  const partner = plan.partners.find((p) => p.id === build.partnerId);
  const coverages = Object.entries(view.parts);

  const heldUpBy = coverages
    .filter(
      ([partId, c]) =>
        partId === head.gatingPart || c.coveredDate === null || toDay(c.coveredDate) > toDay(c.needDate),
    )
    .map(([partId, c]) => ({
      part: partId,
      required: c.required,
      coveredDate: c.coveredDate,
      coveredBy:
        c.coveringSource === null ? null : c.coveringSource.kind === "stock" ? "stock" : c.coveringSource.lotId,
      ...(c.pastDueLots.length > 0 ? { pastDueLots: [...c.pastDueLots] } : {}),
    }));

  let gatingSupply: BuildDetailFacts["gatingSupply"] = null;
  if (head.gatingPart !== "") {
    const supply = supplyEvents(plan, result.asOf, build.partnerId, head.gatingPart, head.view);
    const claims = claimOrder(plan, build.partnerId, head.gatingPart);
    const through = claims.slice(0, claims.findIndex((c) => c.buildId === build.id) + 1);
    let cumulative = 0;
    gatingSupply = {
      part: head.gatingPart,
      onHand: onHandIn(supply.events),
      arrivals: lotArrivals(supply.events).slice(0, MAX_ARRIVALS),
      claims: through.map((c) => {
        cumulative += c.required;
        return { build: c.buildId, required: c.required, cumulative };
      }),
    };
  }

  return {
    build: build.id,
    partner: partnerLabel(plan, build.partnerId),
    rackType: plan.rackTypes.find((r) => r.id === build.rackTypeId)?.name ?? build.rackTypeId,
    racks: build.racks,
    priority: build.priority,
    label: build.label,
    plannedStart: build.plannedStart,
    needDate: coverages.length > 0 ? coverages[0][1].needDate : null,
    kitDays: partner?.kitDays ?? null,
    site: build.destSite,
    siteDate: build.siteDate,
    status: statusLabel(res.status),
    view: head.view,
    promised: viewFacts(res, "promised"),
    likely: viewFacts(res, "likely"),
    heldUpBy,
    gatingSupply,
  };
}

function viewFacts(res: BuildResult, view: View): ViewFacts {
  const v = res.views[view];
  return {
    daysLate: v.daysLate,
    earliestStart: v.earliestStart,
    gatingPart: v.gatingPart,
    projectedSiteDate: v.projectedSiteDate,
  };
}

function supplierFacts(supplierId: string, plan: Plan, result: CalculatedResult): SupplierFacts {
  const supplier = plan.suppliers.find((s) => s.id === supplierId);
  const daysLate = supplierRecord(plan.receipts, supplierId).map((r) => r.daysLate);
  const parts = plan.parts.filter((p) => p.supplierId === supplierId).map((p) => p.id);
  const partSet = new Set(parts);

  const buildsUsingParts = plan.builds
    .filter((b) => {
      const res = Object.hasOwn(result.builds, b.id) ? result.builds[b.id] : undefined;
      return res !== undefined && Object.keys(res.views.promised.parts).some((partId) => partSet.has(partId));
    })
    .map((b) => b.id)
    .sort(compareText);
  const buildsHeldUp = Object.keys(result.builds)
    .sort(compareText)
    .filter((id) => {
      const head = headline(result.builds[id]);
      return head.status !== "Clear" && partSet.has(head.gatingPart);
    });

  return {
    supplier: supplierId,
    name: supplier?.name ?? supplierId,
    record: {
      daysLate,
      median: median(daysLate),
      onTime: daysLate.filter((n) => n === 0).length,
      likelyDelay: likelyDelay(plan.receipts, supplierId),
    },
    parts,
    openLots: openLots(plan)
      .filter((l) => l.kind === "supplier" && l.supplierId === supplierId)
      .map((l) => ({
        lot: l.id,
        part: l.partId,
        partner: partnerCity(plan, l.partnerId),
        qty: l.qtyOpen,
        date: l.date,
      })),
    buildsUsingParts,
    buildsHeldUp,
  };
}

function partFacts(partId: string, plan: Plan, result: CalculatedResult): PartFacts {
  const part = plan.parts.find((p) => p.id === partId);
  const partners = plan.partners
    .map((partner) => {
      const supply = supplyEvents(plan, result.asOf, partner.id, partId, "promised");
      return {
        partner: partner.city,
        onHand: onHandIn(supply.events),
        openLots: openLots(plan)
          .filter((l) => l.partnerId === partner.id && l.partId === partId)
          .map((l) => ({ lot: l.id, qty: l.qtyOpen, date: l.date })),
        builds: claimOrder(plan, partner.id, partId).map((c) => ({ build: c.buildId, required: c.required })),
      };
    })
    .filter((p) => p.onHand > 0 || p.openLots.length > 0 || p.builds.length > 0);
  return {
    part: partId,
    description: part?.description ?? "",
    supplier: part === undefined ? "" : supplierName(plan, part.supplierId),
    partners,
  };
}

function orderFacts(po: string, plan: Plan, result: CalculatedResult, history: readonly LotDateEvent[]): OrderFacts {
  const lots = plan.lots.filter((l) => l.po === po).sort((a, b) => compareText(a.id, b.id));
  const lotIds = new Set(lots.map((l) => l.id));
  const supplierId = lots.find((l) => l.kind === "supplier")?.supplierId ?? null;
  const dates = datesOnOrder(po, plan, history);

  const covers = Object.keys(result.builds)
    .sort(compareText)
    .filter((id) => {
      const res = result.builds[id];
      const parts = res.views[headline(res).view].parts;
      return Object.values(parts).some((c) => c.coveringSource?.kind === "lot" && lotIds.has(c.coveringSource.lotId));
    });

  return {
    po,
    supplier: supplierId === null ? null : supplierName(plan, supplierId),
    lots: lots.map((l) => ({
      lot: l.id,
      part: l.partId,
      partner: partnerCity(plan, l.partnerId),
      qty: l.qtyOpen,
      date: l.date,
      firstPromised: l.firstPromised,
      status: l.status,
    })),
    datesOnOrder: dates,
    dateCount: dates.length,
    covers,
  };
}

function sinceReviewFacts(since: SinceReviewInput, plan: Plan, history: readonly LotDateEvent[]): SinceReviewFacts {
  const reviewDay = toDay(since.reviewDate);
  const brief = (h: Headline | null): BriefHeadlineFacts | null =>
    h === null ? null : { status: statusLabel(h.status), view: h.view, daysLate: h.daysLate, gatingPart: h.gatingPart };
  return {
    reviewDate: since.reviewDate,
    builds: since.diffs.map((d) => ({
      build: d.buildId,
      site: findBuild([plan], d.buildId)?.destSite ?? null,
      before: brief(d.before),
      after: brief(d.after),
    })),
    lotDateMoves: history
      .filter((e) => toDay(e.changedAt) > reviewDay)
      .map((e) => ({
        lot: e.lotId,
        po: e.po,
        from: e.oldDate,
        to: e.newDate,
        changedOn: e.changedAt,
        dateNumber: datesOnOrder(e.po, plan, history).indexOf(e.newDate) + 1,
      })),
    decisions: (since.decisions ?? []).map((d) => decisionFacts(d, plan)),
    changes: [...(since.changes ?? [])],
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The weekly review
// ---------------------------------------------------------------------------------------------------------------

/** What the review draft is written from: the template's input plus the two dates. */
export interface ReviewFactsInput extends ReviewDraftInput {
  /** The review's as-of date. */
  readonly asOf: IsoDate;
  /** The date the last review was approved. */
  readonly baselineDate: IsoDate;
}

/** One ask of the review, with names. */
export type AskFacts =
  | {
      ask: "confirm dates";
      supplier: string;
      po: string;
      /** The order's lots that hold up the builds, with their open quantity and date. */
      lots: { lot: string; qty: number; date: IsoDate }[];
      builds: string[];
    }
  | {
      ask: "ship";
      from: string;
      to: string;
      qty: number;
      part: string;
      arrivalDate: IsoDate;
      build: string;
    };

export interface ReviewFacts {
  kind: "review";
  today: IsoDate;
  lastReviewDate: IsoDate;
  /** Every build whose headline changed since the last review, in build id order. */
  changed: ChangedBuildFacts[];
  decisions: DecisionFacts[];
  asks: AskFacts[];
}

/** The facts for the weekly review draft: what changed, the decisions since the last review, and the asks. The
 * input is not changed. */
export function reviewFacts(input: ReviewFactsInput): ReviewFacts {
  const { plan } = input;
  return {
    kind: "review",
    today: input.asOf,
    lastReviewDate: input.baselineDate,
    changed: changedBuilds(input.diffs, [plan]),
    decisions: input.decisions.map((d) => decisionFacts(d, plan)),
    asks: input.asks.map((a) => askFacts(a, plan)),
  };
}

function askFacts(a: Ask, plan: Plan): AskFacts {
  if (a.kind === "confirm_dates") {
    return {
      ask: "confirm dates",
      supplier: supplierName(plan, a.supplierId),
      po: a.po,
      lots: a.lotIds.flatMap((id) => {
        const lot = plan.lots.find((l) => l.id === id);
        return lot === undefined ? [] : [{ lot: lot.id, qty: lot.qtyOpen, date: lot.date }];
      }),
      builds: [...a.buildIds],
    };
  }
  return {
    ask: "ship",
    from: partnerLabel(plan, a.fromPartnerId),
    to: partnerLabel(plan, a.toPartnerId),
    qty: a.qty,
    part: a.partId,
    arrivalDate: a.arrivalDate,
    build: a.buildId,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Pieces shared by several facts objects
// ---------------------------------------------------------------------------------------------------------------

// One entry per diff. `after` (and `before`, when given) add the gating part's covered date to each headline.
function changedBuilds(
  diffs: readonly BuildDiff[],
  plans: readonly Plan[],
  after?: CalculatedResult,
  before?: CalculatedResult,
): ChangedBuildFacts[] {
  return diffs.map((d) => {
    const build = findBuild(plans, d.buildId);
    const plan = plans.find((p) => p.builds.some((b) => b.id === d.buildId)) ?? plans[0];
    return {
      build: d.buildId,
      partner: build === undefined ? null : partnerLabel(plan, build.partnerId),
      site: build?.destSite ?? null,
      siteDate: build?.siteDate ?? null,
      before: d.before === null ? null : headlineFacts(d.before, before, d.buildId),
      after: d.after === null ? null : headlineFacts(d.after, after, d.buildId),
    };
  });
}

function headlineFacts(h: Headline, result: CalculatedResult | undefined, buildId: string): HeadlineFacts {
  const facts: HeadlineFacts = {
    status: statusLabel(h.status),
    view: h.view,
    daysLate: h.daysLate,
    earliestStart: h.earliestStart,
    gatingPart: h.gatingPart,
    projectedSiteDate: h.projectedSiteDate,
  };
  if (result !== undefined && Object.hasOwn(result.builds, buildId)) {
    const parts = result.builds[buildId].views[h.view].parts;
    facts.gatingCoveredDate =
      h.gatingPart !== "" && Object.hasOwn(parts, h.gatingPart) ? parts[h.gatingPart].coveredDate : null;
  }
  return facts;
}

// The gating part of each changed build that is not Clear after the change, grouped by partner, part and view.
function gatingParts(diffs: readonly BuildDiff[], plan: Plan, after: CalculatedResult): GatingPartFacts[] {
  const groups = new Map<string, { partnerId: string; partId: string; view: View; builds: Set<string> }>();
  for (const d of diffs) {
    if (d.after === null || d.after.status === "Clear" || d.after.gatingPart === "") continue;
    const build = plan.builds.find((b) => b.id === d.buildId);
    if (build === undefined) continue;
    const key = [build.partnerId, d.after.gatingPart, d.after.view].join("\u0000");
    let group = groups.get(key);
    if (group === undefined) {
      group = { partnerId: build.partnerId, partId: d.after.gatingPart, view: d.after.view, builds: new Set() };
      groups.set(key, group);
    }
    group.builds.add(d.buildId);
  }

  return [...groups.values()].map((g) => {
    const claims = claimOrder(plan, g.partnerId, g.partId);
    let last = -1;
    claims.forEach((c, i) => {
      if (g.builds.has(c.buildId)) last = i;
    });
    const through = claims.slice(0, last + 1);
    const events = supplyEvents(plan, after.asOf, g.partnerId, g.partId, g.view).events;
    return {
      part: g.partId,
      partner: partnerLabel(plan, g.partnerId),
      view: g.view,
      onHand: onHandIn(events),
      firstArrival: lotArrivals(events)[0] ?? null,
      holdsUp: claims.filter((c) => g.builds.has(c.buildId)).map((c) => c.buildId),
      claimOrder: through.map((c) => c.buildId),
      cumulativeNeed: through.reduce((sum, c) => sum + c.required, 0),
    };
  });
}

// Every build's board row, in build id order.
function boardRows(plan: Plan, result: CalculatedResult): BoardRowFacts[] {
  return Object.keys(result.builds)
    .sort(compareText)
    .map((id) => {
      const head = headline(result.builds[id]);
      const build = plan.builds.find((b) => b.id === id);
      return {
        build: id,
        partner: build === undefined ? "" : partnerCity(plan, build.partnerId),
        site: build?.destSite ?? "",
        status: statusLabel(head.status),
        view: head.view,
        daysLate: head.daysLate,
        earliestStart: head.earliestStart,
        gatingPart: head.gatingPart,
        projectedSiteDate: head.projectedSiteDate,
      };
    });
}

function decisionFacts(d: ReviewDecision, plan: Plan): DecisionFacts {
  const action: OptionAction = d.action;
  if (action.type === "transfer") {
    return {
      build: d.buildId,
      decision: "ship",
      qty: action.qty,
      part: action.partId,
      from: partnerLabel(plan, action.fromPartnerId),
      to: partnerLabel(plan, action.toPartnerId),
      arrivalDate: action.arrivalDate,
    };
  }
  return {
    build: d.buildId,
    decision: "first in line",
    part: action.partId,
    partner: partnerLabel(plan, action.partnerId),
    claimOrder: [...action.order],
  };
}

// The stock on hand in a supply event list: the stock event's quantity, or 0 when there is none.
function onHandIn(events: readonly SupplyEvent[]): number {
  return events.find((e) => e.source.kind === "stock")?.qty ?? 0;
}

// The lot arrivals in a supply event list, in arrival order.
function lotArrivals(events: readonly SupplyEvent[]): { lot: string; qty: number; date: IsoDate }[] {
  return events.flatMap((e) => (e.source.kind === "lot" ? [{ lot: e.source.lotId, qty: e.qty, date: e.date }] : []));
}

// Every date recorded for an order: each lot's first promised date, then the date moves in the order they were
// recorded, then the lots' current dates, without repeats.
function datesOnOrder(po: string, plan: Plan, history: readonly LotDateEvent[]): IsoDate[] {
  const lots = plan.lots.filter((l) => l.po === po).sort((a, b) => compareText(a.id, b.id));
  const dates = new Set<IsoDate>();
  for (const lot of lots) dates.add(lot.firstPromised);
  for (const e of history) {
    if (e.po !== po) continue;
    dates.add(e.oldDate);
    dates.add(e.newDate);
  }
  for (const lot of lots) dates.add(lot.date);
  return [...dates];
}

function openLots(plan: Plan): Lot[] {
  return plan.lots.filter((l) => l.status === "open" && l.qtyOpen > 0).sort((a, b) => compareText(a.id, b.id));
}

// The median of a list of numbers (the mean of the two middle values for an even count), or null when it is empty.
function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// The fastest lane's days from one partner to another, or null when there is no lane.
function laneDays(plan: Plan, from: string, to: string): number | null {
  const days = plan.lanes.filter((l) => l.from === from && l.to === to).map((l) => l.days);
  return days.length === 0 ? null : Math.min(...days);
}

function findBuild(plans: readonly Plan[], buildId: string): Build | undefined {
  for (const plan of plans) {
    const build = plan.builds.find((b) => b.id === buildId);
    if (build !== undefined) return build;
  }
  return undefined;
}

// "Lowmoor Systems (Venlo)", or the id when the plan doesn't have the partner.
function partnerLabel(plan: Plan, partnerId: string): string {
  const p = plan.partners.find((x) => x.id === partnerId);
  return p === undefined ? partnerId : `${p.name} (${p.city})`;
}

// "Venlo", or the id when the plan doesn't have the partner.
function partnerCity(plan: Plan, partnerId: string): string {
  return plan.partners.find((x) => x.id === partnerId)?.city ?? partnerId;
}

// "Prismline Optics", or the id when the plan doesn't have the supplier.
function supplierName(plan: Plan, supplierId: string): string {
  return plan.suppliers.find((x) => x.id === supplierId)?.name ?? supplierId;
}

// Ids and names match without regard to case or surrounding spaces.
function sameId(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

// Plain text order by UTF-16 code units, the same on every machine and in every locale.
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
