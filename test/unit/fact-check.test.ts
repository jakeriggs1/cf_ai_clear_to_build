import { describe, expect, it } from "vitest";
import { checkText, factsFrom, knownIds, type Facts } from "../../src/ai/fact-check";
import { changeFacts, fixFacts, optionsFacts, reviewFacts } from "../../src/ai/facts";
import { applyChanges, applyOption } from "../../src/engine/apply";
import { calculate } from "../../src/engine/calculate";
import { diff } from "../../src/engine/diff";
import type { IsoDate } from "../../src/engine/types";
import {
  changeExplanation,
  changeLine,
  fixExplanation,
  optionsExplanation,
  reviewDraft,
} from "../../src/text/templates";
import {
  D0,
  d,
  email,
  emailResult,
  fixedPlan,
  fixedResult,
  jump,
  loaded,
  options,
  resolve,
  reviewInput,
  sample,
  ship,
  split,
} from "./support/demo";

// The ids of every plan on the demo path: the split adds PO-4471.1 and PO-4471.2, and the transfer adds TR-1.
const ids = [...new Set([...knownIds(sample.plan), ...knownIds(email.plan), ...knownIds(fixedPlan)])];

// Facts with only the given numbers and dates (and the as-of date), for the reading tests.
function only(numbers: number[], dates: IsoDate[] = [], asOf: IsoDate = D0): Facts {
  return { numbers: new Set(numbers), dates: new Set([asOf, ...dates]), ids, asOf };
}

describe("the template texts pass against their own facts", () => {
  const sampleChange = changeFacts({
    changes: [split],
    planBefore: sample.plan,
    plan: email.plan,
    before: loaded,
    after: emailResult,
  });
  const changeChecked = factsFrom(sampleChange, ids, D0);

  it("passes the sample email's change card line", () => {
    const line = changeLine(split, sample.plan);
    expect(line).toContain("120 due Tue Dec 15 becomes 72 due Fri Dec 25 and 48 due Fri Jan 8");
    expect(checkText(line, changeChecked)).toEqual({ ok: true });
  });

  it("passes the sample email's change explanation", () => {
    const text = changeExplanation(diff(loaded, emailResult), email.plan, emailResult);
    expect(text).toContain("9 days late: OPT-SR8 is covered on Fri Dec 25, so the earliest start is Sun Dec 27");
    expect(checkText(text, changeChecked)).toEqual({ ok: true });
  });

  it("passes the second sample message's change explanation", () => {
    const change = resolve(fixedPlan, { type: "lot_date", lot: { po: "PO-4480" }, new_date: d(34) });
    const after = applyChanges(fixedPlan, [change], D0).plan;
    const afterResult = calculate(after, D0);
    const facts = factsFrom(
      changeFacts({ changes: [change], planBefore: fixedPlan, plan: after, before: fixedResult, after: afterResult }),
      ids,
      D0,
    );
    expect(checkText(changeLine(change, fixedPlan), facts)).toEqual({ ok: true });
    expect(checkText(changeExplanation(diff(fixedResult, afterResult), after, afterResult), facts)).toEqual({
      ok: true,
    });
  });

  it("passes VNL-2072's options explanation, with its numbered lines", () => {
    const text = optionsExplanation(options, email.plan);
    expect(text.split("\n").map((line) => line.slice(0, 3))).toEqual(["1. ", "2. "]);
    expect(checkText(text, factsFrom(optionsFacts(options, email.plan), ids, D0))).toEqual({ ok: true });
  });

  it("passes the fix explanation of the Reno transfer and of first in line", () => {
    const shipDiffs = diff(emailResult, fixedResult);
    const shipText = fixExplanation(ship, shipDiffs, fixedPlan, fixedResult);
    expect(shipText).toContain("Still late: RNO-1044 (LAX-H3), 5 days late on likely dates");
    expect(checkText(shipText, factsFrom(fixFacts(ship, shipDiffs, fixedPlan, fixedResult), ids, D0))).toEqual({
      ok: true,
    });

    const jumpedPlan = applyOption(email.plan, jump.action);
    const jumped = calculate(jumpedPlan, D0);
    const jumpDiffs = diff(emailResult, jumped);
    const jumpText = fixExplanation(jump, jumpDiffs, jumpedPlan, jumped);
    expect(checkText(jumpText, factsFrom(fixFacts(jump, jumpDiffs, jumpedPlan, jumped), ids, D0))).toEqual({
      ok: true,
    });
  });

  it("passes the demo review draft", () => {
    const text = reviewDraft(reviewInput);
    expect(text).toContain(
      "- Basalt Integration: please ship 56 OPT-SR8 to Lowmoor Systems (Venlo) to arrive Thu Dec 17.",
    );
    const facts = reviewFacts({ ...reviewInput, asOf: D0, baselineDate: sample.baseline.publishedAt });
    expect(checkText(text, factsFrom(facts, ids, D0))).toEqual({ ok: true });
  });

  it("fails an explanation with one invented number or date, naming it", () => {
    const text = changeExplanation(diff(loaded, emailResult), email.plan, emailResult);
    expect(checkText(text.replace("9 days late", "10 days late"), changeChecked)).toEqual({
      ok: false,
      unmatched: ["10"],
    });
    expect(checkText(text.replace("Fri Dec 25", "Sat Dec 26"), changeChecked)).toEqual({
      ok: false,
      unmatched: ["Sat Dec 26"],
    });
  });
});

describe("invented values", () => {
  const facts = factsFrom(optionsFacts(options, email.plan), ids, D0);

  it("names an invented quantity", () => {
    expect(checkText("Reno ships 56 optics, arriving Thu Dec 17.", facts)).toEqual({ ok: true });
    expect(checkText("Reno ships 60 optics, arriving Thu Dec 17.", facts)).toEqual({ ok: false, unmatched: ["60"] });
  });

  it("names an invented date as it is written", () => {
    expect(checkText("The optics arrive on December 18.", facts)).toEqual({ ok: false, unmatched: ["December 18"] });
  });

  it("names a date written with the wrong weekday", () => {
    // Dec 17 2026 is a Thursday.
    expect(checkText("The optics arrive on Fri Dec 17.", facts)).toEqual({ ok: false, unmatched: ["Fri Dec 17"] });
  });

  it("lists each unmatched value once, in text order", () => {
    expect(checkText("Ship 60 on Dec 30, then 60 more on Dec 30 and 61 after.", facts)).toEqual({
      ok: false,
      unmatched: ["60", "Dec 30", "61"],
    });
  });

  it("reads commas as thousands and keeps fractions", () => {
    expect(checkText("1,200 optics, 2.5 days.", only([1200, 2.5]))).toEqual({ ok: true });
    expect(checkText("1,300 optics.", only([1200]))).toEqual({ ok: false, unmatched: ["1,300"] });
    expect(checkText("72, 48 and 120.", only([72, 48, 120]))).toEqual({ ok: true });
  });

  it("names the number of a PO that is not in the plan", () => {
    expect(checkText("PO-9999 is late.", only([]))).toEqual({ ok: false, unmatched: ["9999"] });
  });
});

describe("ids and letter-joined tokens", () => {
  it("never fail, whatever their case", () => {
    const text =
      "OPT-SR8 on PO-4471 and PO-4471.1 holds up VNL-2071 for AMS-H1, and RNO-1044 waits on PDU-3P from Kestrand " +
      "Power in Reno. The 400G optics, 48U frames, 1U rails, 3m cables and opt-sr8 on po-4480 are fine; so is TR-1.";
    expect(checkText(text, only([]))).toEqual({ ok: true });
  });

  it("keeps a number joined to a word by a hyphen", () => {
    expect(checkText("A 3-day delay.", only([]))).toEqual({ ok: false, unmatched: ["3"] });
  });

  it("lists only plan ids with a letter in knownIds", () => {
    const planIds = knownIds(sample.plan);
    for (const id of ["VNL-2071", "AMS-H1", "OPT-SR8", "PO-4471", "PO-4386", "Lowmoor Systems", "Venlo", "KESTRAND"]) {
      expect(planIds).toContain(id);
    }
    expect(planIds.every((id) => /[A-Za-z]/.test(id))).toBe(true);
    expect(planIds).toEqual([...planIds].sort());
  });
});

describe("date forms", () => {
  const forms = [
    "Dec 17",
    "December 17",
    "17 Dec",
    "Thu Dec 17",
    "Thursday, December 17",
    "2026-12-17",
    "12/17",
    "Dec 17th",
    "17th of December",
    "December 17, 2026",
    "dec. 17",
  ];

  it.each(forms)("reads %s as 2026-12-17", (form) => {
    const text = `The optics arrive on ${form}, 8 days out.`;
    expect(checkText(text, only([8], ["2026-12-17"]))).toEqual({ ok: true });
    expect(checkText(text, only([8], ["2026-12-18"]))).toEqual({ ok: false, unmatched: [form] });
  });

  it("puts a date without a year nearest the as-of date, across the year boundary", () => {
    expect(checkText("Due Jan 2.", only([], ["2027-01-02"], "2026-12-30"))).toEqual({ ok: true });
    expect(checkText("Due Jan 2.", only([], ["2026-01-02"], "2026-12-30"))).toEqual({
      ok: false,
      unmatched: ["Jan 2"],
    });
    expect(checkText("Received Dec 30.", only([], ["2026-12-30"], "2027-01-02"))).toEqual({ ok: true });
  });

  it("names a date that doesn't exist", () => {
    expect(checkText("Due Feb 30.", only([]))).toEqual({ ok: false, unmatched: ["Feb 30"] });
  });

  it("uses a written year as it is", () => {
    expect(checkText("Due December 17, 2025.", only([], ["2026-12-17"]))).toEqual({
      ok: false,
      unmatched: ["December 17, 2025"],
    });
  });
});

describe("always-allowed numbers", () => {
  it("allows 0 and 1", () => {
    expect(checkText("VNL-2071 is 1 day late; VNL-2072 is 0 days late.", only([]))).toEqual({ ok: true });
  });

  it("allows list markers at the start of a line, but not the same number mid-sentence", () => {
    expect(checkText("1. Ship from Reno.\n2. Put VNL-2072 first in line.\n 3) Wait.", only([]))).toEqual({ ok: true });
    expect(checkText("Option 2 is slower.", only([]))).toEqual({ ok: false, unmatched: ["2"] });
  });

  it("allows 00:00 in a reset time", () => {
    expect(checkText("The limit resets at 00:00 UTC.", only([]))).toEqual({ ok: true });
  });
});

describe("factsFrom", () => {
  it("keeps numbers, ISO dates, and the numbers and dates inside strings, but not the digits of ids", () => {
    const facts = factsFrom(
      { qty: 5, nested: [{ date: "2026-12-25" }, "72 due Fri Jan 8 on PO-4471 for OPT-SR8"], skip: [null, true] },
      ["PO-4471", "OPT-SR8"],
      D0,
    );
    expect([...facts.numbers].sort((a, b) => a - b)).toEqual([5, 72]);
    expect([...facts.dates].sort()).toEqual([D0, "2026-12-25", "2027-01-08"]);
    expect(facts.ids).toEqual(["PO-4471", "OPT-SR8"]);
    expect(facts.asOf).toBe(D0);
  });

  it("throws on an as-of date that isn't a real date", () => {
    expect(() => factsFrom({}, [], "2026-02-30")).toThrow();
  });
});
