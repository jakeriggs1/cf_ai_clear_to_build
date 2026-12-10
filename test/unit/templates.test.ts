import { describe, expect, it } from "vitest";
import { applyChanges, applyOption } from "../../src/engine/apply";
import { reviewAsks, type TransferDecision } from "../../src/engine/asks";
import { calculate } from "../../src/engine/calculate";
import type { ChangeInput, ResolvedChange } from "../../src/engine/changes";
import { addDays } from "../../src/engine/dates";
import { diff, type BuildDiff, type Headline } from "../../src/engine/diff";
import { fixOptions } from "../../src/engine/options";
import type { IsoDate, Plan } from "../../src/engine/types";
import { validateChanges } from "../../src/engine/validate";
import { buildSample } from "../../src/sample/sample";
import {
  changeExplanation,
  changeLine,
  fixExplanation,
  modelUnavailableNotice,
  noFixMessage,
  optionsExplanation,
  otherReply,
  rateLimitNotice,
  replacedNotice,
  reviewDraft,
} from "../../src/text/templates";

// The template text on the sample, loaded on Wed Dec 9 2026 (D0). The dates the demo reaches, written D+n:
//   D+5 Mon Dec 14, D+6 Tue Dec 15, D+8 Thu Dec 17, D+10 Sat Dec 19, D+12 Mon Dec 21, D+14 Wed Dec 23,
//   D+16 Fri Dec 25, D+18 Sun Dec 27, D+20 Tue Dec 29, D+27 Tue Jan 5, D+30 Fri Jan 8, D+34 Tue Jan 12,
//   D+36 Thu Jan 14.
//
// The demo runs the same path as the app (and demo.pinned.test.ts): check the sample email's split with
// validateChanges, apply it on D0, calculate VNL-2072's fix options, apply the first, and compare with the D-7
// baseline for the review.

const D0 = "2026-12-09";
const d = (n: number): IsoDate => addDays(D0, n);

const sample = buildSample(D0);
const loaded = calculate(sample.plan, D0);
const baselineResult = calculate(sample.baseline.plan, sample.baseline.asOf);

function resolve(plan: Plan, change: ChangeInput): ResolvedChange {
  const validation = validateChanges(plan, D0, [change]);
  const resolved = validation.resolved[0];
  if (!validation.ok || resolved === null) {
    throw new Error(`The change failed its checks: ${JSON.stringify(validation.checks)}`);
  }
  return resolved;
}

// The change the model should write from the sample email.
const split = resolve(sample.plan, {
  type: "lot_split",
  lot: { po: "PO-4471", part: "OPT-SR8", partner: "Lowmoor Systems (Venlo)", current_date: d(6) },
  splits: [
    { qty: 72, date: d(16) },
    { qty: 48, date: d(30) },
  ],
});
const email = applyChanges(sample.plan, [split], D0);
const emailResult = calculate(email.plan, D0);
const options = fixOptions(email.plan, D0, "VNL-2072");
const [ship, jump] = options.options;
const fixedPlan = applyOption(email.plan, ship.action);
const fixedResult = calculate(fixedPlan, D0);

describe("changeLine", () => {
  it("writes the sample email's split the way the card shows it", () => {
    expect(changeLine(split, sample.plan)).toBe(
      "PO-4471, OPT-SR8, Lowmoor Systems (Venlo): 120 due Tue Dec 15 becomes 72 due Fri Dec 25 and 48 due Fri Jan 8.",
    );
  });

  it("writes the second sample message's date change", () => {
    const change = resolve(sample.plan, { type: "lot_date", lot: { po: "PO-4480" }, new_date: d(34) });
    expect(changeLine(change, sample.plan)).toBe(
      "PO-4480, PDU-3P, Basalt Integration (Reno): 12 due Tue Jan 5 moves to Tue Jan 12.",
    );
  });

  it("lists a split into three deliveries with commas and a final and", () => {
    const change: ResolvedChange = {
      type: "lot_split",
      lotId: "PO-4488",
      splits: [
        { qty: 32, date: d(20) },
        { qty: 32, date: d(27) },
        { qty: 32, date: d(34) },
      ],
    };
    expect(changeLine(change, sample.plan)).toBe(
      "PO-4488, OPT-SR8, Lowmoor Systems (Venlo): 96 due Tue Jan 5 becomes 32 due Tue Dec 29, 32 due Tue Jan 5 and " +
        "32 due Tue Jan 12.",
    );
  });

  it("writes one shape for each other change type", () => {
    const line = (change: ResolvedChange): string => changeLine(change, sample.plan);
    expect(line({ type: "lot_qty", lotId: "PO-4471", newQty: 100 })).toBe(
      "PO-4471, OPT-SR8, Lowmoor Systems (Venlo): 120 due Tue Dec 15 becomes 100 due Tue Dec 15.",
    );
    expect(line({ type: "lot_received", lotId: "PO-4471", qty: 120, receivedDate: d(5) })).toBe(
      "PO-4471, OPT-SR8, Lowmoor Systems (Venlo): all 120 received on Mon Dec 14.",
    );
    expect(line({ type: "lot_received", lotId: "PO-4471", qty: 72, receivedDate: d(5) })).toBe(
      "PO-4471, OPT-SR8, Lowmoor Systems (Venlo): 72 of 120 received on Mon Dec 14, 48 still due Tue Dec 15.",
    );
    expect(
      line({
        type: "new_lot",
        po: "PO-4490",
        partId: "OPT-SR8",
        partnerId: "VNL",
        supplierId: "PRISMLINE",
        qty: 1200,
        date: d(30),
      }),
    ).toBe("PO-4490, OPT-SR8, Lowmoor Systems (Venlo): new delivery of 1,200 due Fri Jan 8 from Prismline Optics.");
    expect(line({ type: "build_start", buildId: "VNL-2072", newDate: d(14) })).toBe(
      "VNL-2072 (FRA-H2): planned start moves from Mon Dec 21 to Wed Dec 23.",
    );
    expect(line({ type: "build_racks", buildId: "VNL-2072", racks: 6 })).toBe(
      "VNL-2072 (FRA-H2): rack count changes from 4 to 6.",
    );
  });

  it("names a lot or build the plan no longer has by its id", () => {
    expect(changeLine({ type: "lot_date", lotId: "PO-9999", newDate: d(14) }, sample.plan)).toBe(
      "PO-9999: date moves to Wed Dec 23.",
    );
    expect(changeLine({ type: "build_racks", buildId: "VNL-9999", racks: 2 }, sample.plan)).toBe(
      "VNL-9999: rack count changes to 2.",
    );
  });
});

describe("changeExplanation", () => {
  it("explains the sample email: three Venlo builds Short, each covered on D+16 and starting D+18", () => {
    // The example sentence in the design says "covered on Sat Dec 26, so the earliest start is Mon Dec 28". With D0
    // on Wed Dec 9, D+16 is Fri Dec 25 and D+18 is Sun Dec 27.
    expect(changeExplanation(diff(loaded, emailResult), email.plan, emailResult)).toBe(
      [
        "VNL-2071 (AMS-H1) is now Short, 9 days late: OPT-SR8 is covered on Fri Dec 25, so the earliest start is " +
          "Sun Dec 27.",
        "VNL-2072 (FRA-H2) is now Short, 6 days late: OPT-SR8 is covered on Fri Dec 25, so the earliest start is " +
          "Sun Dec 27.",
        "VNL-2073 (AMS-H1) is now Short, 2 days late: OPT-SR8 is covered on Fri Dec 25, so the earliest start is " +
          "Sun Dec 27.",
      ].join("\n"),
    );
  });

  it("explains the second sample message: RNO-1044 goes from At risk to Short on promised dates", () => {
    const change = resolve(fixedPlan, { type: "lot_date", lot: { po: "PO-4480" }, new_date: d(34) });
    const after = applyChanges(fixedPlan, [change], D0).plan;
    const afterResult = calculate(after, D0);
    // PO-4480's 12 PDUs now land D+34. Plus 2 kit days is D+36, against a planned D+33.
    expect(changeExplanation(diff(fixedResult, afterResult), after, afterResult)).toBe(
      "RNO-1044 (LAX-H3) is now Short, 3 days late: PDU-3P is covered on Tue Jan 12, so the earliest start is " +
        "Thu Jan 14.",
    );
  });

  it("says no build changed when the diff is empty", () => {
    expect(changeExplanation([], sample.plan, loaded)).toBe("No build changed.");
  });

  it("says a build with no supply has no supply of its gating part", () => {
    const before: Headline = {
      status: "Clear",
      view: "promised",
      daysLate: 0,
      gatingPart: "OPT-SR8",
      earliestStart: d(9),
      projectedSiteDate: d(19),
    };
    const noSupply: BuildDiff = {
      buildId: "VNL-2071",
      before,
      after: { ...before, status: "Short", daysLate: null, earliestStart: null, projectedSiteDate: null },
      changed: ["status", "daysLate"],
    };
    expect(changeExplanation([noSupply], sample.plan, loaded)).toBe(
      "VNL-2071 (AMS-H1) is now Short, with no supply of OPT-SR8.",
    );
    expect(reviewDraft({ plan: sample.plan, diffs: [noSupply], decisions: [], asks: [] }).split("\n")[1]).toBe(
      "- VNL-2071 (AMS-H1) went from Clear to Short: no supply of OPT-SR8.",
    );
  });
});

describe("optionsExplanation", () => {
  it("explains VNL-2072's two options, best first", () => {
    expect(optionsExplanation(options, email.plan)).toBe(
      [
        "1. Ship 56 OPT-SR8 from Reno, arriving Thu Dec 17: VNL-2072 goes from 6 days late to on time, VNL-2071 " +
          "from 9 to 1. No Reno build gets later.",
        "2. Put VNL-2072 first in line for OPT-SR8 in Venlo: VNL-2072 goes from 6 days late to on time. Nothing " +
          "else changes.",
      ].join("\n"),
    );
  });

  it("gives the no-fix message with the engine's reason when there are no options", () => {
    const none = fixOptions(email.plan, D0, "VNL-2074");
    expect(none.options).toEqual([]);
    expect(optionsExplanation(none, email.plan)).toBe("No fix found: VNL-2074 is not short.");
  });
});

describe("fixExplanation", () => {
  it("explains the Reno transfer and lists the builds still late", () => {
    expect(fixExplanation(ship, diff(emailResult, fixedResult), fixedPlan, fixedResult)).toBe(
      [
        "The fix ships 56 OPT-SR8 from Reno to Venlo, arriving Thu Dec 17, for VNL-2072.",
        "VNL-2071 (AMS-H1) is still Short, 1 day late (before: 9 days late): OPT-SR8 is covered on Thu Dec 17, so " +
          "the earliest start is Sat Dec 19.",
        "VNL-2072 (FRA-H2) is now Clear.",
        "Still late: RNO-1044 (LAX-H3), 5 days late on likely dates; VNL-2071 (AMS-H1), 1 day late; VNL-2073 " +
          "(AMS-H1), 2 days late.",
      ].join("\n"),
    );
  });

  it("explains first in line", () => {
    const jumpedPlan = applyOption(email.plan, jump.action);
    const jumped = calculate(jumpedPlan, D0);
    expect(fixExplanation(jump, diff(emailResult, jumped), jumpedPlan, jumped)).toBe(
      [
        "The fix puts VNL-2072 first in line for OPT-SR8 in Venlo.",
        "VNL-2072 (FRA-H2) is now Clear.",
        "Still late: RNO-1044 (LAX-H3), 5 days late on likely dates; VNL-2071 (AMS-H1), 9 days late; VNL-2073 " +
          "(AMS-H1), 2 days late.",
      ].join("\n"),
    );
  });
});

describe("reviewDraft", () => {
  it("writes the demo review: three changed builds, the transfer, and three asks", () => {
    if (ship.action.type !== "transfer") throw new Error("VNL-2072's first option is not a transfer");
    const decision: TransferDecision = {
      decisionId: "dec-1",
      at: D0,
      buildId: "VNL-2072",
      partId: ship.action.partId,
      fromPartnerId: ship.action.fromPartnerId,
      toPartnerId: ship.action.toPartnerId,
      qty: ship.action.qty,
      arrivalDate: ship.action.arrivalDate,
    };
    const asks = reviewAsks({
      plan: fixedPlan,
      result: fixedResult,
      baselineDate: sample.baseline.publishedAt,
      history: [...sample.history, ...email.history],
      transfers: [decision],
    });
    const draft = reviewDraft({
      plan: fixedPlan,
      diffs: diff(baselineResult, fixedResult),
      decisions: [{ buildId: "VNL-2072", action: ship.action }],
      asks,
    });
    expect(draft).toBe(
      [
        "What changed since last week",
        "- RNO-1044 (LAX-H3) went from Clear to At risk: 5 days late on likely dates, held up by PDU-3P.",
        "- VNL-2071 (AMS-H1) went from Clear to Short: 1 day late, held up by OPT-SR8.",
        "- VNL-2073 (AMS-H1) went from Clear to Short: 2 days late, held up by OPT-SR8.",
        "- Decided to ship 56 OPT-SR8 from Reno to Venlo for VNL-2072, arriving Thu Dec 17.",
        "",
        "Asks",
        "- Prismline Optics: please confirm the dates for PO-4471.",
        "- Kestrand Power: please confirm the dates for PO-4480.",
        "- Basalt Integration: please ship 56 OPT-SR8 to Lowmoor Systems (Venlo) to arrive Thu Dec 17.",
      ].join("\n"),
    );
  });

  it("writes a first-in-line decision", () => {
    const draft = reviewDraft({
      plan: email.plan,
      diffs: [],
      decisions: [{ buildId: "VNL-2072", action: jump.action }],
      asks: [],
    });
    expect(draft.split("\n")[1]).toBe("- Decided to put VNL-2072 first in line for OPT-SR8 in Venlo.");
  });

  it("says so when nothing changed and there are no asks", () => {
    expect(reviewDraft({ plan: sample.plan, diffs: [], decisions: [], asks: [] })).toBe(
      ["What changed since last week", "- Nothing changed since last week.", "", "Asks", "- No asks this week."].join(
        "\n",
      ),
    );
  });
});

describe("notices", () => {
  it("says why written explanations are unavailable and that the numbers are still calculated", () => {
    const tail = "Every number on this page is still calculated.";
    expect(modelUnavailableNotice("budget")).toBe(
      `Written explanations are unavailable right now (daily limit reached, resets at 00:00 UTC). ${tail}`,
    );
    expect(modelUnavailableNotice("quota", "2026-12-10")).toBe(
      "Written explanations are unavailable right now (daily AI allowance used up, resets at 00:00 UTC on " +
        `Thu Dec 10). ${tail}`,
    );
    expect(modelUnavailableNotice("error")).toBe(
      `Written explanations are unavailable right now (the model call failed). ${tail}`,
    );
    expect(modelUnavailableNotice("rate")).toBe(
      `Written explanations are unavailable right now (too many requests this minute). ${tail}`,
    );
  });

  it("says when to try again after a rate limit", () => {
    expect(rateLimitNotice(60)).toBe("Too many requests. Try again in 60 seconds.");
    expect(rateLimitNotice(1)).toBe("Too many requests. Try again in 1 second.");
    expect(rateLimitNotice(0.2)).toBe("Too many requests. Try again in 1 second.");
    expect(rateLimitNotice(Number.NaN)).toBe("Too many requests. Try again in 60 seconds.");
  });

  it("writes the no-fix message from a reason sentence, keeping an id at the start", () => {
    expect(noFixMessage("No other partner has 56 OPT-SR8 on hand.")).toBe(
      "No fix found: no other partner has 56 OPT-SR8 on hand.",
    );
    expect(noFixMessage("no other partner has 56 OPT-SR8 on hand")).toBe(
      "No fix found: no other partner has 56 OPT-SR8 on hand.",
    );
    expect(noFixMessage("VNL-2072 is not short.")).toBe("No fix found: VNL-2072 is not short.");
    expect(noFixMessage("")).toBe("No fix found.");
  });

  it("writes the replaced notice and the reply to other messages", () => {
    expect(replacedNotice()).toBe(
      "The written explanation used numbers that are not in the plan, so it was replaced with the calculated summary.",
    );
    expect(otherReply()).toBe(
      "I can read a supplier or partner update you paste here, show what I understood, and recalculate the builds " +
        "once you apply it. You can also ask about a build, a supplier, or what changed since the last review.",
    );
  });
});
