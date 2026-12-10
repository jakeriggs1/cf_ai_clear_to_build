import { describe, expect, it } from "vitest";
import { factsFrom, knownIds } from "../../src/ai/fact-check";
import {
  answerFacts,
  changeFacts,
  fixFacts,
  optionsFacts,
  reviewFacts,
  type AnswerFactsInput,
} from "../../src/ai/facts";
import { diff } from "../../src/engine/diff";
import {
  D0,
  baselineResult,
  d,
  email,
  emailResult,
  fixedPlan,
  fixedResult,
  loaded,
  options,
  reviewInput,
  sample,
  ship,
  split,
} from "./support/demo";

// The facts objects on the demo path (see support/demo.ts). D+n is written d(n); D0 is Wed Dec 9 2026.

const change = changeFacts({
  changes: [split],
  planBefore: sample.plan,
  plan: email.plan,
  before: loaded,
  after: emailResult,
});
const opts = optionsFacts(options, email.plan);
const fix = fixFacts(ship, diff(emailResult, fixedResult), fixedPlan, fixedResult);
const review = reviewFacts({ ...reviewInput, asOf: D0, baselineDate: sample.baseline.publishedAt });

// Right after load, with the D-7 review as the baseline: the state the suggestion chips are asked in.
const afterLoad: Omit<AnswerFactsInput, "lookup"> = {
  plan: sample.plan,
  result: loaded,
  history: sample.history,
  sinceReview: { reviewDate: sample.baseline.publishedAt, diffs: diff(baselineResult, loaded) },
};
const noLookup = { builds: [], suppliers: [], parts: [], pos: [] };

// "Why is the AMS-H1 spine rack late?", asked after the sample email is applied.
const whyLate = answerFacts({
  plan: email.plan,
  result: emailResult,
  history: [...sample.history, ...email.history],
  lookup: { ...noLookup, builds: ["VNL-2071"] },
  sinceReview: { reviewDate: sample.baseline.publishedAt, diffs: diff(baselineResult, emailResult) },
});
// "Which builds depend on Kestrand Power?"
const kestrand = answerFacts({ ...afterLoad, lookup: { ...noLookup, suppliers: ["KESTRAND"] } });
// "What changed since last week's review?", with PO-4480 looked up as well.
const sinceReview = answerFacts({ ...afterLoad, lookup: { ...noLookup, pos: ["PO-4480"] } });

const ids = knownIds(fixedPlan);

describe("changeFacts", () => {
  it("has the card line of the sample email's split", () => {
    expect(change.kind).toBe("change");
    expect(change.today).toBe(D0);
    expect(change.changes).toEqual([
      "PO-4471, OPT-SR8, Lowmoor Systems (Venlo): 120 due Tue Dec 15 becomes 72 due Fri Dec 25 and 48 due Fri Jan 8.",
    ]);
  });

  it("has Venlo's 40 optics on hand, the 72 arriving D+16 and the 112 its three earliest builds need", () => {
    expect(change.gatingParts).toEqual([
      {
        part: "OPT-SR8",
        partner: "Lowmoor Systems (Venlo)",
        view: "promised",
        onHand: 40,
        firstArrival: { lot: "PO-4471.1", qty: 72, date: d(16) },
        holdsUp: ["VNL-2071", "VNL-2072", "VNL-2073"],
        claimOrder: ["VNL-2071", "VNL-2072", "VNL-2073"],
        cumulativeNeed: 112,
      },
    ]);
    const facts = factsFrom(change, knownIds(email.plan), D0);
    for (const n of [40, 72, 112]) expect(facts.numbers.has(n)).toBe(true);
    expect(facts.dates.has(d(16))).toBe(true);
  });

  it("has each changed build before and after, with the gating part's covered date", () => {
    expect(change.builds.map((b) => b.build)).toEqual(["VNL-2071", "VNL-2072", "VNL-2073"]);
    expect(change.builds[0]).toMatchObject({
      partner: "Lowmoor Systems (Venlo)",
      site: "AMS-H1",
      siteDate: d(19),
      before: { status: "Clear", daysLate: 0, earliestStart: d(9) },
      after: {
        status: "Short",
        view: "promised",
        daysLate: 9,
        earliestStart: d(18),
        gatingPart: "OPT-SR8",
        gatingCoveredDate: d(16),
        projectedSiteDate: d(28),
      },
    });
    expect(change.builds.map((b) => b.after?.daysLate)).toEqual([9, 6, 2]);
  });
});

describe("optionsFacts", () => {
  it("has VNL-2072's two options in rank order, with 56 optics arriving D+8 first", () => {
    expect(opts).toMatchObject({ kind: "options", build: "VNL-2072", site: "FRA-H2", part: "OPT-SR8" });
    expect(opts.options[0]).toEqual({
      rank: 1,
      selectedBuildOnTime: true,
      buildsMadeLater: 0,
      effects: [
        { build: "VNL-2072", beforeStatus: "Short", afterStatus: "Clear", beforeDaysLate: 6, afterDaysLate: 0 },
        { build: "VNL-2071", beforeStatus: "Short", afterStatus: "Short", beforeDaysLate: 9, afterDaysLate: 1 },
      ],
      type: "transfer",
      qty: 56,
      part: "OPT-SR8",
      from: "Basalt Integration (Reno)",
      to: "Lowmoor Systems (Venlo)",
      laneDays: 8,
      arrivalDate: d(8),
    });
    expect(opts.options[1]).toMatchObject({ rank: 2, type: "first in line", claimOrder: ["VNL-2072"] });
    expect(opts.options[1].effects.map((e) => e.build)).toEqual(["VNL-2072"]);
    expect(opts.noFixReason).toBeUndefined();

    const facts = factsFrom(opts, knownIds(email.plan), D0);
    expect(facts.numbers.has(56)).toBe(true);
    expect(facts.dates.has(d(8))).toBe(true);
  });

  it("gives the engine's reason when there is no option", () => {
    const noFix = { ...options, buildId: "VNL-2074", options: [], noFixReason: "VNL-2074 is not short." };
    const none = optionsFacts(noFix, email.plan);
    expect(none).toMatchObject({ build: "VNL-2074", options: [], noFixReason: "VNL-2074 is not short." });
  });
});

describe("fixFacts", () => {
  it("has the Reno transfer and the builds still late", () => {
    expect(fix.fix).toEqual({
      build: "VNL-2072",
      decision: "ship",
      qty: 56,
      part: "OPT-SR8",
      from: "Basalt Integration (Reno)",
      to: "Lowmoor Systems (Venlo)",
      arrivalDate: d(8),
    });
    expect(fix.builds.map((b) => [b.build, b.before?.daysLate, b.after?.status])).toEqual([
      ["VNL-2071", 9, "Short"],
      ["VNL-2072", 6, "Clear"],
    ]);
    expect(fix.stillLate.map((b) => [b.build, b.status, b.view, b.daysLate])).toEqual([
      ["RNO-1044", "At risk", "likely", 5],
      ["VNL-2071", "Short", "promised", 1],
      ["VNL-2073", "Short", "promised", 2],
    ]);
  });
});

describe("reviewFacts", () => {
  it("has the changes, the transfer decision and the three asks, with names", () => {
    expect(review).toMatchObject({ kind: "review", today: D0, lastReviewDate: d(-7) });
    expect(review.changed.map((b) => [b.build, b.before?.status, b.after?.status])).toEqual([
      ["RNO-1044", "Clear", "At risk"],
      ["VNL-2071", "Clear", "Short"],
      ["VNL-2073", "Clear", "Short"],
    ]);
    expect(review.decisions).toEqual([fix.fix]);
    expect(review.asks.map((a) => (a.ask === "ship" ? [a.ask, a.from, a.qty] : [a.ask, a.supplier, a.po]))).toEqual([
      ["confirm dates", "Prismline Optics", "PO-4471"],
      ["confirm dates", "Kestrand Power", "PO-4480"],
      ["ship", "Basalt Integration (Reno)", 56],
    ]);
  });
});

describe("answerFacts", () => {
  it("has every build's headline on the board", () => {
    expect(kestrand.board.map((r) => [r.build, r.status])).toEqual([
      ["RNO-1041", "Clear"],
      ["RNO-1042", "Clear"],
      ["RNO-1043", "Clear"],
      ["RNO-1044", "At risk"],
      ["VNL-2071", "Clear"],
      ["VNL-2072", "Clear"],
      ["VNL-2073", "Clear"],
      ["VNL-2074", "Clear"],
    ]);
    expect(kestrand.board[3]).toEqual({
      build: "RNO-1044",
      partner: "Reno",
      site: "LAX-H3",
      status: "At risk",
      view: "likely",
      daysLate: 5,
      earliestStart: d(38),
      gatingPart: "PDU-3P",
      projectedSiteDate: d(49),
    });
  });

  it("explains a looked-up build: what holds it up and the supply of its gating part", () => {
    expect(whyLate.builds).toHaveLength(1);
    const [build] = whyLate.builds ?? [];
    expect(build).toMatchObject({ build: "VNL-2071", status: "Short", view: "promised", needDate: d(7), kitDays: 2 });
    expect(build.heldUpBy).toContainEqual({
      part: "OPT-SR8",
      required: 64,
      coveredDate: d(16),
      coveredBy: "PO-4471.1",
    });
    expect(build.gatingSupply).toEqual({
      part: "OPT-SR8",
      onHand: 40,
      arrivals: [
        { lot: "PO-4471.1", qty: 72, date: d(16) },
        { lot: "PO-4488", qty: 96, date: d(27) },
        { lot: "PO-4471.2", qty: 48, date: d(30) },
      ],
      claims: [{ build: "VNL-2071", required: 64, cumulative: 64 }],
    });
  });

  it("has a looked-up supplier's record and the builds that depend on it", () => {
    expect(kestrand.suppliers).toEqual([
      {
        supplier: "KESTRAND",
        name: "Kestrand Power",
        record: { daysLate: [0, 0, 6, 9, 9, 10, 12, 16], median: 9, onTime: 2, likelyDelay: 9 },
        parts: ["PDU-3P"],
        openLots: [{ lot: "PO-4480", part: "PDU-3P", partner: "Reno", qty: 12, date: d(27) }],
        buildsUsingParts: sample.plan.builds.map((b) => b.id).sort(),
        buildsHeldUp: ["RNO-1044"],
      },
    ]);
    const byName = answerFacts({ ...afterLoad, lookup: { ...noLookup, suppliers: ["kestrand power"] } });
    expect(byName.suppliers?.map((s) => s.supplier)).toEqual(["KESTRAND"]);
  });

  it("has what changed since the review, with PO-4480's move to its third date", () => {
    expect(sinceReview.sinceReview).toEqual({
      reviewDate: d(-7),
      builds: [
        expect.objectContaining({
          build: "RNO-1044",
          before: expect.objectContaining({ status: "Clear" }),
          after: expect.objectContaining({ status: "At risk", daysLate: 5 }),
        }),
      ],
      lotDateMoves: [{ lot: "PO-4480", po: "PO-4480", from: d(20), to: d(27), changedOn: d(-3), dateNumber: 3 }],
      decisions: [],
      changes: [],
    });
    expect(sinceReview.orders).toEqual([
      {
        po: "PO-4480",
        supplier: "Kestrand Power",
        lots: [
          {
            lot: "PO-4480",
            part: "PDU-3P",
            partner: "Reno",
            qty: 12,
            date: d(27),
            firstPromised: d(13),
            status: "open",
          },
        ],
        datesOnOrder: [d(13), d(20), d(27)],
        dateCount: 3,
        covers: ["RNO-1044"],
      },
    ]);
  });

  it("lists unknown lookup ids under not_in_plan and leaves out empty sections", () => {
    const facts = answerFacts({
      ...afterLoad,
      lookup: { ...noLookup, builds: ["VNL-9999", "VNL-2071"] },
      notInPlan: ["ACME"],
    });
    expect(facts.not_in_plan).toEqual(["ACME", "VNL-9999"]);
    expect(facts.builds?.map((b) => b.build)).toEqual(["VNL-2071"]);
    expect(facts).not.toHaveProperty("suppliers");
    expect(facts).not.toHaveProperty("parts");
    expect(facts).not.toHaveProperty("orders");
    expect(kestrand).not.toHaveProperty("not_in_plan");
  });

  it("says there is no review yet", () => {
    expect(answerFacts({ ...afterLoad, sinceReview: null, lookup: noLookup }).sinceReview).toBeNull();
  });
});

describe("every facts object", () => {
  const all = { change, opts, fix, review, whyLate, kestrand, sinceReview };

  it.each(Object.entries(all))("%s is plain JSON and under 4 KB", (_, facts) => {
    const json = JSON.stringify(facts);
    expect(JSON.parse(json)).toStrictEqual(facts);
    expect(json.length).toBeLessThan(4096);
  });

  it("gives the Fact_Checker every number and date it holds", () => {
    const facts = factsFrom(fix, ids, D0);
    for (const n of [56, 9, 6, 1, 5, 2]) expect(facts.numbers.has(n)).toBe(true);
    for (const date of [d(8), d(10), d(18)]) expect(facts.dates.has(date)).toBe(true);
  });
});
