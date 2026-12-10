import { describe, expect, it } from "vitest";

import type { CardRecord, ChatRecord, DecisionRecord } from "../../src/agent/store";
import {
  boardRows,
  buildDetail,
  initialClientState,
  memoryView,
  OPTIONS_NOTE,
  planViews,
  SOURCE_TEXT_CHARS,
  chatMessageView,
  sinceReviewView,
} from "../../src/agent/view";
import type { BaselineInput, DecisionDetails, PlanViewInput } from "../../src/agent/view";
import { calculate } from "../../src/engine/calculate";
import type { ChangeInput } from "../../src/engine/changes";
import type { Plan } from "../../src/engine/types";
import { startOfDayMs } from "../../src/shared/clock";
import type { ClientState } from "../../src/shared/protocol";
import { formatDateShort } from "../../src/text/format";
import { baselineResult, D0, d, email, emailResult, loaded, sample, ship } from "./support/demo";

// The views on the sample, loaded on Wed Dec 9 2026 (D0). Dates used below, written D+n:
//   D-12 Fri Nov 27, D-7 Wed Dec 2, D-3 Sun Dec 6, D+8 Thu Dec 17, D+13 Tue Dec 22, D+20 Tue Dec 29,
//   D+27 Tue Jan 5, D+33 Mon Jan 11, D+36 Thu Jan 14, D+38 Sat Jan 16, D+49 Wed Jan 27.

const label = (n: number): string => formatDateShort(d(n));

// The approved review of D-7 that Load sample stores.
const baseline: BaselineInput = {
  publishedAt: startOfDayMs(sample.baseline.publishedAt),
  summary: sample.baseline.summary,
  result: baselineResult,
};

// The sample email's change as the model writes it, stored on the applied card.
const splitInput: ChangeInput = {
  type: "lot_split",
  lot: { po: "PO-4471", part: "OPT-SR8", partner: "Lowmoor Systems (Venlo)", current_date: d(6) },
  splits: [
    { qty: 72, date: d(16) },
    { qty: 48, date: d(30) },
  ],
};

// 10:00 and 10:05 UTC on D0.
const AT_CARD = startOfDayMs(D0) + 10 * 3_600_000;
const AT_DECISION = AT_CARD + 5 * 60_000;

const appliedCard: CardRecord = {
  id: "card-1",
  createdAt: AT_CARD,
  // Longer than the state keeps.
  sourceText: sample.sampleEmail + "\n" + "x".repeat(SOURCE_TEXT_CHARS),
  changes: [splitInput],
  checks: [],
  status: "applied",
};

const shipDecision: DecisionRecord<DecisionDetails> = {
  id: "dec-1",
  createdAt: AT_DECISION,
  buildId: "VNL-2072",
  optionType: "transfer",
  details: { action: ship.action, optionId: ship.id },
};

function loadInput(selectedBuildId: string | null): PlanViewInput {
  return {
    plan: sample.plan,
    asOf: D0,
    d0: D0,
    history: sample.history,
    baseline,
    cards: [],
    decisions: [],
    selectedBuildId,
  };
}

function withRacks(plan: Plan, buildId: string, racks: number): Plan {
  return { ...plan, builds: plan.builds.map((b) => (b.id === buildId ? { ...b, racks } : b)) };
}

describe("board rows", () => {
  const rows = boardRows(sample.plan, loaded);
  const row = (id: string) => {
    const found = rows.find((r) => r.buildId === id);
    if (found === undefined) throw new Error(`No row for ${id}`);
    return found;
  };

  it("lists the 8 builds in plan order, 7 Clear and RNO-1044 At risk", () => {
    expect(rows.map((r) => r.buildId)).toEqual([
      "RNO-1041",
      "RNO-1042",
      "RNO-1043",
      "RNO-1044",
      "VNL-2071",
      "VNL-2072",
      "VNL-2073",
      "VNL-2074",
    ]);
    expect(rows.filter((r) => r.status === "Clear")).toHaveLength(7);
    expect(row("RNO-1044").statusLabel).toBe("At risk");
  });

  it("carries the board columns with their labels", () => {
    const r = row("VNL-2071");
    expect(r).toMatchObject({
      partnerName: "Lowmoor Systems",
      partnerCity: "Venlo",
      partnerLabel: "Lowmoor Systems (Venlo)",
      rackTypeId: "NET-S3",
      racks: 1,
      racksLabel: "1 x NET-S3 (Network spine)",
      destSite: "AMS-H1",
      label: "Network expansion",
      status: "Clear",
      statusLabel: "Clear",
      earliestStart: d(9),
      earliestStartLabel: label(9),
      daysLate: 0,
      daysLateLabel: "on time",
      siteDateLabel: label(19),
      projectedSiteDate: d(19),
      views: null,
    });
  });

  it("shows RNO-1044 on likely dates with both views labeled", () => {
    const r = row("RNO-1044");
    expect(r).toMatchObject({
      view: "likely",
      gatingPart: "PDU-3P",
      earliestStart: d(38),
      earliestStartLabel: "Sat Jan 16",
      daysLate: 5,
      daysLateLabel: "5 days late",
      projectedSiteDate: d(49),
      projectedSiteDateLabel: "Wed Jan 27",
    });
    expect(r.views?.promised).toMatchObject({
      viewLabel: "On promised dates",
      earliestStart: d(33),
      earliestStartLabel: "Mon Jan 11",
      daysLate: 0,
      daysLateLabel: "on time",
    });
    expect(r.views?.likely).toMatchObject({
      viewLabel: "On likely dates",
      earliestStart: d(38),
      daysLate: 5,
      gatingPart: "PDU-3P",
    });
  });

  it('shows "No supply" and the part id in place of the earliest start', () => {
    // 30 compute racks need far more than Venlo can get of several parts. VNL-2074 claims last, so only it loses out.
    const plan = withRacks(sample.plan, "VNL-2074", 30);
    const result = calculate(plan, D0);
    const r = boardRows(plan, result).find((x) => x.buildId === "VNL-2074");
    const promised = result.builds["VNL-2074"].views.promised;

    expect(promised.earliestStart).toBeNull();
    expect(r).toMatchObject({
      status: "Short",
      earliestStart: null,
      daysLate: null,
      daysLateLabel: "no supply",
      noSupplyPart: promised.gatingPart,
      earliestStartLabel: `No supply of ${promised.gatingPart}`,
      projectedSiteDateLabel: "No supply",
    });
  });
});

describe("build detail", () => {
  it("shows RNO-1044's parts, PO-4480 with its 3 dates and the Kestrand record behind the likely date", () => {
    const detail = buildDetail(sample.plan, loaded, sample.history, "RNO-1044");
    if (detail === null) throw new Error("No detail for RNO-1044");

    expect(detail.parts.map((p) => p.partId)).toEqual([
      "CBL-DAC",
      "FRM-48U",
      "OPT-SR8",
      "PDU-3P",
      "RAIL-1U",
      "SRV-C4",
      "SW-MGT",
      "SW-TOR",
    ]);
    expect(detail.needDate).toBe(d(31));

    const pdu = detail.parts.find((p) => p.partId === "PDU-3P");
    expect(pdu).toMatchObject({
      required: 6,
      needDate: d(31),
      onHand: 14,
      supplierName: "Kestrand Power",
      // PDU-3P is the latest part on promised dates too, but on time there.
      promised: { coveredDate: d(27), coveredBy: "PO-4480", late: false, gating: true },
      likely: { coveredDate: d(36), coveredDateLabel: "Thu Jan 14", coveredBy: "PO-4480", late: true, gating: true },
    });

    const lot = pdu?.lots.find((l) => l.lotId === "PO-4480");
    expect(lot).toMatchObject({
      qty: 12,
      date: d(27),
      dateLabel: "Tue Jan 5",
      likelyDate: d(36),
      pastDue: false,
      pastDueLabel: null,
      coversPromised: true,
      coversLikely: true,
    });
    expect(lot?.dateHistory).toEqual({
      count: 3,
      countLabel: "3 dates on this order",
      entries: [
        { date: d(13), dateLabel: label(13), changedOn: null, changedOnLabel: null },
        { date: d(20), dateLabel: label(20), changedOn: d(-12), changedOnLabel: label(-12) },
        { date: d(27), dateLabel: label(27), changedOn: d(-3), changedOnLabel: label(-3) },
      ],
    });

    // A lot with a single date has no history to show.
    const optics = detail.parts.find((p) => p.partId === "OPT-SR8");
    expect(optics?.lots.map((l) => [l.lotId, l.dateHistory])).toEqual([["PO-4475", null]]);

    expect(detail.likelyBasis).toMatchObject({
      partId: "PDU-3P",
      supplier: { name: "Kestrand Power", daysLate: [0, 0, 6, 9, 9, 10, 12, 16], median: 9, onTime: 2, likelyDelay: 9 },
      lot: { lotId: "PO-4480", date: d(27), likelyDate: d(36) },
    });
    expect(detail.likelyBasis?.text).toBe(
      "PDU-3P comes from Kestrand Power, whose last 8 received lots arrived a median of 9 days late. " +
        "PO-4480 is promised for Tue Jan 5, so its likely date is Thu Jan 14.",
    );
    expect(detail.optionsNote).toBe(OPTIONS_NOTE);
  });

  it("labels a past-due lot", () => {
    // On D+25, PO-4460 (SRV-C4, due D+24) is a day past due.
    const asOf = d(25);
    const detail = buildDetail(sample.plan, calculate(sample.plan, asOf), sample.history, "RNO-1044");
    const lot = detail?.parts.find((p) => p.partId === "SRV-C4")?.lots.find((l) => l.lotId === "PO-4460");
    expect(lot).toMatchObject({ pastDue: true, pastDueLabel: `Past due: counted as arriving ${label(25)}` });
  });

  it("gives the fix-options note only to builds that are not Short", () => {
    expect(buildDetail(sample.plan, loaded, sample.history, "VNL-2072")?.optionsNote).toBe(OPTIONS_NOTE);
    const short = buildDetail(email.plan, emailResult, [...sample.history, ...email.history], "VNL-2072");
    expect(short).toMatchObject({ status: "Short", optionsNote: null, likelyBasis: null });
  });

  it("returns null for a build that isn't in the plan", () => {
    expect(buildDetail(sample.plan, loaded, sample.history, "NOPE-1")).toBeNull();
  });
});

describe("fix options in the plan views", () => {
  it("lists VNL-2072's two options after the sample email, the Reno transfer first", () => {
    const views = planViews({
      ...loadInput("VNL-2072"),
      plan: email.plan,
      history: [...sample.history, ...email.history],
    });
    expect(views.selected?.buildId).toBe("VNL-2072");
    expect(views.options?.items.map((o) => [o.rank, o.type, o.title])).toEqual([
      [1, "transfer", `Ship 56 OPT-SR8 from Reno, arriving ${label(8)}`],
      [2, "first_in_line", "Put VNL-2072 first in line for OPT-SR8 in Venlo"],
    ]);
    const first = views.options?.items[0];
    expect(first?.effects[0]).toEqual({
      buildId: "VNL-2072",
      before: { status: "Short", statusLabel: "Short", daysLate: 6, daysLateLabel: "6 days late" },
      after: { status: "Clear", statusLabel: "Clear", daysLate: 0, daysLateLabel: "on time" },
    });
    // The panel shows the title above the summary, so the summary doesn't repeat it.
    expect(views.options?.items.map((o) => o.summary)).toEqual([
      "VNL-2072 goes from 6 days late to on time, VNL-2071 from 9 to 1. No Reno build gets later.",
      "VNL-2072 goes from 6 days late to on time. Nothing else changes.",
    ]);
  });

  it("has no options for a selected build that is not Short", () => {
    const views = planViews(loadInput("RNO-1044"));
    expect(views.selected?.buildId).toBe("RNO-1044");
    expect(views.options).toBeNull();
  });

  it("drops a selected build that is no longer in the plan", () => {
    const views = planViews(loadInput("GONE-1"));
    expect(views.selected).toBeNull();
    expect(views.options).toBeNull();
  });
});

describe("since-review panel", () => {
  it("shows RNO-1044 going from Clear to At risk and PO-4480's move to its third date after load", () => {
    const view = sinceReviewView({
      plan: sample.plan,
      result: loaded,
      baseline,
      history: sample.history,
      cards: [],
      decisions: [],
    });

    expect(view.reviewDate).toBe(d(-7));
    expect(view.reviewDateLabel).toBe("Wed Dec 2");
    expect(view.builds).toHaveLength(1);
    expect(view.builds[0]).toMatchObject({
      buildId: "RNO-1044",
      destSite: "LAX-H3",
      before: { status: "Clear", daysLate: 0 },
      after: { status: "AtRisk", statusLabel: "At risk", daysLate: 5, daysLateLabel: "5 days late on likely dates" },
      text: "RNO-1044 (LAX-H3) went from Clear to At risk: 5 days late on likely dates, held up by PDU-3P.",
    });

    // Only the D-3 move is after the review; the D-12 move was before it.
    expect(view.events).toEqual([
      {
        kind: "lot_date",
        lotId: "PO-4480",
        po: "PO-4480",
        partId: "PDU-3P",
        from: d(20),
        fromLabel: "Tue Dec 29",
        to: d(27),
        toLabel: "Tue Jan 5",
        changedOn: d(-3),
        changedOnLabel: "Sun Dec 6",
        dateNumber: 3,
        text: "PO-4480 (PDU-3P) moved from Tue Dec 29 to Tue Jan 5 on Sun Dec 6, its third date.",
      },
    ]);
  });

  it("adds the changes and decisions recorded since the review, oldest first", () => {
    const view = sinceReviewView({
      plan: email.plan,
      result: emailResult,
      baseline,
      history: [...sample.history, ...email.history],
      cards: [appliedCard],
      decisions: [shipDecision],
    });
    expect(view.events.map((e) => [e.kind, e.kind === "lot_date" ? e.lotId : e.text])).toEqual([
      ["lot_date", "PO-4480"],
      ["lot_date", "PO-4471.1"],
      ["lot_date", "PO-4471.2"],
      ["change", `Applied: PO-4471 (OPT-SR8) splits into 72 due ${label(16)} and 48 due ${label(30)}.`],
      ["decision", `Decided: Ship 56 OPT-SR8 from Reno to Venlo for VNL-2072, arriving ${label(8)}.`],
    ]);
    const split = view.events[1];
    expect(split.kind === "lot_date" && split.text).toBe(
      `PO-4471.1 (OPT-SR8) moved from ${label(6)} to ${label(16)} on ${label(0)}, the second date on PO-4471.`,
    );
  });
});

describe("memory panel", () => {
  it("shows the last review and every supplier's record after load", () => {
    const memory = memoryView({ plan: sample.plan, baseline, cards: [], decisions: [] });
    expect(memory.lastReview).toEqual({
      date: d(-7),
      dateLabel: "Wed Dec 2",
      summary: "All 8 builds were clear to build.",
    });
    expect(memory.suppliers.map((s) => [s.name, s.median, s.onTime, s.likelyApplies])).toEqual([
      ["Varnholm Compute", 0, 5, false],
      ["Marrow Bay Networks", 0, 5, false],
      ["Prismline Optics", 0, 7, false],
      ["Kestrand Power", 9, 2, true],
      ["Kettle Creek Cable & Rack", 0, 6, false],
    ]);
    expect(memory.suppliers[3].text).toBe(
      "Last 8 lots: 0, 0, 6, 9, 9, 10, 12, 16 days late. Median 9, 2 on time. Likely dates add 9 days.",
    );
    expect(memory.suppliers[0].text).toBe(
      "Last 8 lots: 0, 0, 1, 0, 2, 0, 0, 1 days late. Median 0, 5 on time. Likely dates equal promised dates.",
    );
    expect(memory.decisions).toEqual([]);
    expect(memory.changes).toEqual([]);
  });

  it("logs decisions and applied changes with their source text, cut to fit the state", () => {
    const discarded: CardRecord = { ...appliedCard, id: "card-0", status: "discarded" };
    const memory = memoryView({
      plan: email.plan,
      baseline,
      cards: [discarded, appliedCard],
      decisions: [shipDecision],
    });
    expect(memory.decisions).toEqual([
      {
        decisionId: "dec-1",
        at: AT_DECISION,
        atLabel: "Wed Dec 9",
        buildId: "VNL-2072",
        type: "transfer",
        typeLabel: "Transfer",
        text: `Ship 56 OPT-SR8 from Reno to Venlo for VNL-2072, arriving ${label(8)}.`,
      },
    ]);
    expect(memory.changes).toHaveLength(1);
    expect(memory.changes[0]).toMatchObject({
      cardId: "card-1",
      atLabel: "Wed Dec 9",
      lines: [`PO-4471 (OPT-SR8) splits into 72 due ${label(16)} and 48 due ${label(30)}.`],
      sourceTruncated: true,
    });
    expect(memory.changes[0].sourceText).toHaveLength(SOURCE_TEXT_CHARS);
    expect(memory.changes[0].sourceText.startsWith("Subject: PO-4471 delivery update")).toBe(true);
  });
});

describe("chat messages", () => {
  it("passes only the replaced and unverified-numbers flags to the client", () => {
    const record: ChatRecord = {
      id: "m1",
      createdAt: AT_CARD,
      role: "assistant",
      text: "VNL-2071 is 9 days late.",
      kind: "answer",
      meta: { unverifiedNumbers: ["12"], internal: "kept on the server" },
    };
    expect(chatMessageView(record)).toEqual({
      id: "m1",
      createdAt: AT_CARD,
      role: "assistant",
      text: "VNL-2071 is 9 days late.",
      kind: "answer",
      meta: { unverifiedNumbers: ["12"] },
    });
    expect(chatMessageView({ ...record, meta: {} })).not.toHaveProperty("meta");
  });
});

describe("the whole state", () => {
  it("has the header with the as-of date, the sample email and the chips", () => {
    const views = planViews(loadInput(null));
    expect(views.plan).toEqual({
      asOf: D0,
      asOfLabel: "Wed Dec 9",
      d0: D0,
      sampleEmail: sample.sampleEmail,
      chips: sample.chips,
    });
  });

  it("stays under 64 KB for the sample, with the largest panels filled", () => {
    // After load, with RNO-1044 (the build with the most detail) selected.
    const afterLoad: ClientState = { ...initialClientState(), ...planViews(loadInput("RNO-1044")) };
    // After the demo's email, a card and a decision, with VNL-2072 and its options selected.
    const afterDemo: ClientState = {
      ...initialClientState(),
      ...planViews({
        ...loadInput("VNL-2072"),
        plan: email.plan,
        history: [...sample.history, ...email.history],
        cards: [appliedCard],
        decisions: [shipDecision],
      }),
    };
    for (const state of [afterLoad, afterDemo]) {
      expect(JSON.stringify(state).length).toBeLessThan(64 * 1024);
    }
    expect(afterLoad.board).toHaveLength(8);
    expect(afterDemo.options?.items).toHaveLength(2);
  });
});
