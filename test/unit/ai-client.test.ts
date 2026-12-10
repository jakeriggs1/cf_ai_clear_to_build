// The AI_Client with the stub runner and a fake ledger: max_tokens on every call kind, the budget, the timeouts, the
// error mapping, stream parsing, usage and JSON mode. The last block checks the stub's default answers on the demo.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MODEL_ID,
  JSON_MODE_NOT_MET,
  runJson,
  runStream,
  runText,
} from "../../src/ai/client";
import type { AiCallOptions, Ledger } from "../../src/ai/client";
import { checkText, factsFrom, knownIds } from "../../src/ai/fact-check";
import { answerFacts, changeFacts, optionsFacts, reviewFacts } from "../../src/ai/facts";
import type { AnswerLookup, SinceReviewInput } from "../../src/ai/facts";
import {
  ANSWER_SYSTEM,
  answerMessages,
  EXPLAIN_KIND_LINES,
  EXPLAIN_SYSTEM,
  explainMessages,
  fill,
  MODEL_PARAMS,
  REVIEW_SYSTEM,
  reviewMessages,
  ROUTE_SYSTEM,
  routeMessages,
} from "../../src/ai/prompts";
import type { CallKind, Msg } from "../../src/ai/prompts";
import { parseRouteOutput, routeOutputJsonSchema } from "../../src/ai/schemas";
import { createStubRunner } from "../../src/ai/stub";
import type { StubScript } from "../../src/ai/stub";
import { estimateInputTokens, neuronsFor } from "../../src/budget/ledger";
import { diff } from "../../src/engine/diff";
import { validateChanges } from "../../src/engine/validate";
import { buildLogRecord } from "../../src/shared/log";
import { REVIEW_ASKS_LABEL, REVIEW_CHANGED_LABEL } from "../../src/text/templates";
import {
  D0,
  baselineResult,
  d,
  email,
  emailResult,
  fixedPlan,
  fixedResult,
  loaded,
  options as fixOptionsForVnl2072,
  reviewInput,
  sample,
  split,
} from "./support/demo";

const TOMORROW = "2026-12-10";

interface FakeLedger extends Ledger {
  reserved: number[];
  settled: [string, number][];
}

function fakeLedger(refuse = false): FakeLedger {
  let n = 0;
  const ledger: FakeLedger = {
    reserved: [],
    settled: [],
    async reserve(estimate) {
      ledger.reserved.push(estimate);
      if (refuse) return { ok: false, reason: "budget", resetsAt: TOMORROW };
      n += 1;
      return { ok: true, id: `r${n}` };
    },
    async settle(id, neurons) {
      ledger.settled.push([id, neurons]);
    },
  };
  return ledger;
}

function options(kind: CallKind, ledger: Ledger, extra: Partial<AiCallOptions> = {}): AiCallOptions {
  return { kind, ledger, today: D0, ...extra };
}

// Messages with the system prompt of each call kind, which is how the stub knows the kind.
const SYSTEM: Record<CallKind, string> = {
  route: ROUTE_SYSTEM,
  answer: ANSWER_SYSTEM,
  "explain-change": fill(EXPLAIN_SYSTEM, { kindLine: EXPLAIN_KIND_LINES.change }),
  "explain-options": fill(EXPLAIN_SYSTEM, { kindLine: EXPLAIN_KIND_LINES.options }),
  "explain-fix": fill(EXPLAIN_SYSTEM, { kindLine: EXPLAIN_KIND_LINES.fix }),
  "review-draft": fill(REVIEW_SYSTEM, { changedLabel: REVIEW_CHANGED_LABEL, asksLabel: REVIEW_ASKS_LABEL }),
};

function messages(kind: CallKind, user = 'FACTS:\n{"build":"VNL-2071","status":"Short","daysLate":9}'): Msg[] {
  return [
    { role: "system", content: SYSTEM[kind] },
    { role: "user", content: user },
  ];
}

const parse = parseRouteOutput;
const schema = routeOutputJsonSchema;

function charsOf(msgs: readonly Msg[]): number {
  return msgs.reduce((n, m) => n + m.content.length, 0);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("every call", () => {
  it("sets max_tokens and temperature from MODEL_PARAMS for its kind, and the model id", async () => {
    const stub = createStubRunner();
    const ledger = fakeLedger();
    const kinds = Object.keys(MODEL_PARAMS) as CallKind[];
    for (const kind of kinds) {
      const opts = options(kind, ledger);
      if (kind === "route") await runJson(stub, opts, messages(kind, "<<<\nhello\n>>>"), schema, parse);
      else if (kind === "review-draft") await runText(stub, opts, messages(kind));
      else await runStream(stub, opts, messages(kind), () => undefined);
    }
    expect(stub.calls.map((c) => c.kind)).toEqual(kinds);
    for (const call of stub.calls) {
      const kind = call.kind as CallKind;
      expect(call.inputs.max_tokens).toBe(MODEL_PARAMS[kind].max_tokens);
      expect(call.inputs.temperature).toBe(MODEL_PARAMS[kind].temperature);
      expect(call.model).toBe(DEFAULT_MODEL_ID);
      expect(call.stream).toBe(kind !== "route" && kind !== "review-draft");
    }
    // Every reservation was settled once.
    expect(ledger.settled.map(([id]) => id)).toEqual(kinds.map((_k, i) => `r${i + 1}`));
  });

  it("uses opts.model when given", async () => {
    const stub = createStubRunner();
    await runText(stub, options("review-draft", fakeLedger(), { model: "@cf/test/model" }), messages("review-draft"));
    expect(stub.calls[0].model).toBe("@cf/test/model");
  });

  it("makes no model call when the budget refuses the reservation", async () => {
    const stub = createStubRunner();
    const ledger = fakeLedger(true);
    const msgs = messages("answer");
    const deltas: string[] = [];
    const result = await runStream(stub, options("answer", ledger), msgs, (t) => deltas.push(t));
    expect(result).toEqual({ ok: false, reason: "budget", resetsAt: TOMORROW });
    expect(stub.calls).toHaveLength(0);
    expect(deltas).toEqual([]);
    expect(ledger.settled).toEqual([]);
    expect(ledger.reserved).toEqual([neuronsFor(estimateInputTokens(charsOf(msgs)), MODEL_PARAMS.answer.max_tokens)]);
  });
});

describe("JSON mode", () => {
  it("sends response_format with the schema, reads an object response and turns usage into Neurons", async () => {
    const stub = createStubRunner({
      route: [{ response: { kind: "other" }, usage: { prompt_tokens: 1500, completion_tokens: 180 } }],
    });
    const ledger = fakeLedger();
    const logs: Record<string, unknown>[] = [];
    const msgs = messages("route");
    const result = await runJson(stub, options("route", ledger, { log: (evt, f) => logs.push({ evt, ...f }) }), msgs, schema, parse);

    expect(stub.calls[0].inputs.response_format).toEqual({ type: "json_schema", json_schema: schema });
    expect(stub.calls[0].inputs).not.toHaveProperty("stream");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.kind).toBe("other");
    // 1,500 x 26,668 / 1e6 + 180 x 204,805 / 1e6 = 76.87, rounded up.
    expect(result.usage).toMatchObject({ kind: "route", promptTokens: 1500, completionTokens: 180, neurons: 77 });
    expect(result.usage.estimated).toBe(false);
    expect(ledger.settled).toEqual([["r1", 77]]);
    // The worst-case reservation counts the schema's characters as input.
    const chars = charsOf(msgs) + JSON.stringify(schema).length;
    expect(ledger.reserved).toEqual([neuronsFor(estimateInputTokens(chars), MODEL_PARAMS.route.max_tokens)]);

    // One log line with the log helper's field names, none of them dropped by its allowlist.
    expect(logs).toHaveLength(1);
    const { evt, ...fields } = logs[0];
    expect(fields).toMatchObject({ kind: "route", in: 1500, out: 180, neurons: 77, status: "ok" });
    expect(Object.keys(buildLogRecord(String(evt), fields)).sort()).toEqual(Object.keys(logs[0]).sort());
  });

  it("parses a string response", async () => {
    const stub = createStubRunner({ route: [{ response: '{"kind":"question","lookup":{"builds":["VNL-2071"]}}' }] });
    const result = await runJson(stub, options("route", fakeLedger()), messages("route"), schema, parse);
    expect(result.ok && result.value).toMatchObject({ kind: "question", lookup: { builds: ["VNL-2071"] } });
  });

  it("settles with the estimate when the model reports no usage", async () => {
    const stub = createStubRunner({ route: [{ response: { kind: "other" }, usage: null }] });
    const ledger = fakeLedger();
    const result = await runJson(stub, options("route", ledger), messages("route"), schema, parse);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.usage.estimated).toBe(true);
    expect(result.usage.neurons).toBe(ledger.reserved[0]);
    expect(ledger.settled).toEqual([["r1", ledger.reserved[0]]]);
  });

  it("returns reason invalid with the errors and the raw text when the answer fails parse", async () => {
    const stub = createStubRunner({ route: [{ response: "not json" }, { response: { kind: "maybe" } }] });
    const ledger = fakeLedger();
    const first = await runJson(stub, options("route", ledger), messages("route"), schema, parse);
    expect(first).toMatchObject({ ok: false, reason: "invalid", raw: "not json" });
    expect(first.ok === false && first.reason === "invalid" && first.errors[0]).toMatch(/not valid JSON/);

    const second = await runJson(stub, options("route", ledger), messages("route"), schema, parse);
    expect(second).toMatchObject({ ok: false, reason: "invalid", raw: '{"kind":"maybe"}' });
    expect(second.ok === false && second.reason === "invalid" && second.errors.join(" ")).toMatch(/^kind/);
    // The model ran both times, so both are settled with their usage.
    expect(ledger.settled).toHaveLength(2);
  });

  it("reports the JSON Mode error as an invalid answer, so the caller can retry", async () => {
    const stub = createStubRunner({ route: [{ throw: "json" }] });
    const result = await runJson(stub, options("route", fakeLedger()), messages("route"), schema, parse);
    expect(result).toMatchObject({ ok: false, reason: "invalid", errors: [JSON_MODE_NOT_MET], raw: "" });
  });

  it("times out a call that hangs after 25 s and settles with the estimate", async () => {
    vi.useFakeTimers();
    const stub = createStubRunner({ route: [{ hang: true }] });
    const ledger = fakeLedger();
    let settled = false;
    const pending = runJson(stub, options("route", ledger), messages("route"), schema, parse).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(24_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, reason: "timeout", usage: { estimated: true, ms: 25_000 } });
    expect(ledger.settled).toEqual([["r1", ledger.reserved[0]]]);
  });
});

describe("errors", () => {
  it.each([
    ["the documented code 3036", "quota"],
    ["code 4006 with the same text", "4006: you have used up your daily free allocation of 10,000 neurons."],
  ])("maps the daily allocation error (%s) to quota, resetting tomorrow, and settles 0", async (_name, error) => {
    const stub = createStubRunner({ answer: [{ throw: error }] });
    const ledger = fakeLedger();
    const logs: Record<string, unknown>[] = [];
    const result = await runStream(stub, options("answer", ledger, { log: (evt, f) => logs.push({ evt, ...f }) }), messages("answer"), () => undefined);
    expect(result).toMatchObject({ ok: false, reason: "quota", resetsAt: TOMORROW });
    expect(ledger.settled).toEqual([["r1", 0]]);
    // Only a short code is logged, never the error message.
    expect(JSON.stringify(logs)).not.toMatch(/allocation/);
  });

  it("maps out of capacity and other errors to error", async () => {
    const stub = createStubRunner({ "explain-fix": [{ throw: "capacity" }, { throw: "something broke" }] });
    const ledger = fakeLedger();
    const capacity = await runStream(stub, options("explain-fix", ledger), messages("explain-fix"), () => undefined);
    const other = await runStream(stub, options("explain-fix", ledger), messages("explain-fix"), () => undefined);
    expect(capacity).toMatchObject({ ok: false, reason: "error" });
    expect(other).toMatchObject({ ok: false, reason: "error", usage: { estimated: true } });
    // Out of capacity is refused before the model runs; the unknown error may have been charged.
    expect(ledger.settled).toEqual([
      ["r1", 0],
      ["r2", ledger.reserved[1]],
    ]);
  });
});

describe("streams", () => {
  it("drops a repeated raw line, keeps a repeated word in another event, and reads the usage event", async () => {
    const usage = '{"prompt_tokens":1000,"completion_tokens":100,"total_tokens":1100}';
    const stub = createStubRunner({
      answer: [
        {
          sse: [
            'data: {"response":"It is","p":"abc"}\n\n',
            'data: {"response":" very","p":"a"}\n\n',
            'data: {"response":" very","p":"a"}\n\n',
            'data: {"response":" very","p":"abcd"}\n\n',
            'data: {"response":" la',
            `te.","p":"ab"}\n\ndata: {"response":"","usage":${usage}}\n\n`,
            "data: [DONE]\n\n",
            'data: {"response":" after done","p":"a"}\n\n',
          ],
        },
      ],
    });
    const ledger = fakeLedger();
    const deltas: string[] = [];
    const result = await runStream(stub, options("answer", ledger), messages("answer"), (t) => deltas.push(t));
    expect(deltas).toEqual(["It is", " very", " very", " late."]);
    expect(result).toMatchObject({ ok: true, value: "It is very very late." });
    // 1,000 x 26,668 / 1e6 + 100 x 204,805 / 1e6 = 47.15, rounded up.
    expect(result.usage).toMatchObject({ promptTokens: 1000, completionTokens: 100, neurons: 48, estimated: false });
    expect(ledger.settled).toEqual([["r1", 48]]);
  });

  it("keeps a piece that is only digits, which Workers AI sends as a number in response", async () => {
    // As seen live on 2026-12-10: "1" came as "response":1, with the string in choices[0].delta.content.
    const stub = createStubRunner({
      answer: [
        {
          sse: [
            'data: {"choices":[{"index":0,"delta":{"content":"It is "}}],"response":"It is ","p":"a"}\n\n',
            'data: {"choices":[{"index":0,"delta":{"content":"1"}}],"response":1,"p":"ab"}\n\n',
            'data: {"choices":[{"index":0,"delta":{"content":" day late, build VNL-"}}],"response":" day late, build VNL-","p":"abc"}\n\n',
            'data: {"choices":[{"index":0,"delta":{"content":"007"}}],"response":7,"p":"abcd"}\n\n',
            'data: {"response":2071,"p":"abcde"}\n\n',
            'data: {"choices":[{"index":0,"delta":{}}],"p":"abcdef"}\n\n',
            'data: {"response":".","p":"abcdefg"}\n\n',
            "data: [DONE]\n\n",
          ],
        },
      ],
    });
    const deltas: string[] = [];
    const result = await runStream(stub, options("answer", fakeLedger()), messages("answer"), (t) => deltas.push(t));
    expect(deltas).toEqual(["It is ", "1", " day late, build VNL-", "007", "2071", "."]);
    expect(result).toMatchObject({ ok: true, value: "It is 1 day late, build VNL-0072071." });
  });

  it("times out at 10 s when no token arrives", async () => {
    vi.useFakeTimers();
    const stub = createStubRunner({ answer: [{ sse: [], end: "stall" }] });
    let settled = false;
    const pending = runStream(stub, options("answer", fakeLedger()), messages("answer"), () => undefined).finally(
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ ok: false, reason: "timeout", usage: { ms: 10_000 } });
  });

  it("times out at 45 s in total once tokens have started", async () => {
    vi.useFakeTimers();
    const stub = createStubRunner({ answer: [{ sse: ['data: {"response":"Hi","p":"a"}\n\n'], end: "stall" }] });
    const deltas: string[] = [];
    let settled = false;
    const pending = runStream(stub, options("answer", fakeLedger()), messages("answer"), (t) => deltas.push(t)).finally(
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(44_999);
    expect(settled).toBe(false);
    expect(deltas).toEqual(["Hi"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ ok: false, reason: "timeout" });
  });
});

describe("the stub's default answers on the demo", () => {
  async function route(text: string) {
    const result = await runJson(
      createStubRunner(),
      options("route", fakeLedger()),
      routeMessages(sample.plan, D0, text),
      schema,
      parse,
    );
    if (!result.ok) throw new Error(`The route call failed: ${result.reason}`);
    return result.value;
  }

  it("reads the sample email as the PO-4471 split, which passes the plan checks", async () => {
    const value = await route(sample.sampleEmail);
    expect(value.kind).toBe("update");
    expect(value.changes).toEqual([
      {
        type: "lot_split",
        lot: { po: "PO-4471", part: "OPT-SR8", partner: "VNL" },
        splits: [
          { qty: 72, date: d(16) },
          { qty: 48, date: d(30) },
        ],
      },
    ]);
    expect(validateChanges(sample.plan, D0, value.changes).ok).toBe(true);
  });

  it("reads the second sample message as PO-4480's new date", async () => {
    const value = await route(sample.secondSampleMessage);
    expect(value.changes).toEqual([{ type: "lot_date", lot: { po: "PO-4480" }, new_date: d(34) }]);
  });

  it("reads a chip question with the catalog ids it names", async () => {
    expect(await route("Which builds depend on Kestrand Power?")).toMatchObject({
      kind: "question",
      lookup: { suppliers: ["KESTRAND"] },
    });
    expect((await route("Why is the AMS-H1 spine rack late?")).lookup.builds).toEqual(["VNL-2071", "VNL-2073"]);
    expect((await route("Hello there")).kind).toBe("other");
  });

  it("streams an explanation that passes the Fact_Checker, despite its repeated first event", async () => {
    const facts = changeFacts({
      changes: [split],
      planBefore: sample.plan,
      plan: email.plan,
      before: loaded,
      after: emailResult,
    });
    const deltas: string[] = [];
    const result = await runStream(
      createStubRunner(),
      options("explain-change", fakeLedger()),
      explainMessages("change", facts),
      (t) => deltas.push(t),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(deltas.join("")).toBe(result.value);
    expect(result.value).toMatch(/VNL-2072 is Short/);
    expect(checkText(result.value, factsFrom(facts, knownIds(email.plan), D0))).toEqual({ ok: true });
  });

  // The chips, asked after the Reno transfer is applied (demo step 5), with what the route call looks up for each.
  async function answer(lookup: Partial<AnswerLookup>, since: SinceReviewInput | null, question: string) {
    const facts = answerFacts({
      plan: fixedPlan,
      result: fixedResult,
      history: [...sample.history, ...email.history],
      lookup: { builds: [], suppliers: [], parts: [], pos: [], ...lookup },
      sinceReview: since,
    });
    const result = await runStream(
      createStubRunner(),
      options("answer", fakeLedger()),
      answerMessages(facts, [], question),
      () => undefined,
    );
    if (!result.ok) throw new Error(`The answer call failed: ${result.reason}`);
    expect(checkText(result.value, factsFrom(facts, knownIds(fixedPlan), D0))).toEqual({ ok: true });
    return result.value;
  }
  const sinceBaseline: SinceReviewInput = { reviewDate: sample.baseline.publishedAt, diffs: diff(baselineResult, fixedResult) };

  it("answers a chip question from what it looked up, in text that passes the Fact_Checker", async () => {
    const spine = await answer({ builds: ["VNL-2071", "VNL-2073"] }, sinceBaseline, "Why is the AMS-H1 spine rack late?");
    expect(spine.split("\n")).toEqual([
      "Here is what the plan shows.",
      "- VNL-2071 is Short, 1 day late, held up by OPT-SR8.",
      "- VNL-2073 is Short, 2 days late, held up by OPT-SR8.",
    ]);
    const kestrand = await answer({ suppliers: ["KESTRAND"] }, sinceBaseline, "Which builds depend on Kestrand Power?");
    expect(kestrand).toMatch(/^- Builds that use parts from Kestrand Power: RNO-1041, .* and VNL-2074\.$/m);
    expect(kestrand).toMatch(/^- Held up by Kestrand Power's parts: RNO-1044\.$/m);
  });

  it("answers a question that looks nothing up with what changed since the last review", async () => {
    const changed = await answer({}, sinceBaseline, "What changed since last week's review?");
    expect(changed).toMatch(/^- RNO-1044 went from Clear to At risk\.$/m);
    expect(changed).toMatch(/^- VNL-2071 went from Clear to Short\.$/m);
    const nothing = await answer({}, { reviewDate: D0, diffs: [] }, "What changed since last week's review?");
    expect(nothing).toBe("Here is what the plan shows.\n- Nothing has changed since the last review.");
  });

  it("explains each fix option in rank order, in text that passes the Fact_Checker", async () => {
    const facts = optionsFacts(fixOptionsForVnl2072, email.plan);
    const result = await runStream(
      createStubRunner(),
      options("explain-options", fakeLedger()),
      explainMessages("options", facts),
      () => undefined,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.split("\n")).toEqual([
      "Here is what the calculation shows.",
      "- Option 1 ships 56 OPT-SR8 from Basalt Integration (Reno) to Lowmoor Systems (Venlo): VNL-2072 would be " +
        "Clear; VNL-2071 would be Short, 1 day late.",
      "- Option 2 puts VNL-2072 first in line for OPT-SR8 at Lowmoor Systems (Venlo): VNL-2072 would be Clear.",
    ]);
    expect(checkText(result.value, factsFrom(facts, knownIds(email.plan), D0))).toEqual({ ok: true });
  });

  it("drafts a review with both labels that passes the Fact_Checker", async () => {
    const facts = reviewFacts({ ...reviewInput, asOf: D0, baselineDate: sample.baseline.publishedAt });
    const result = await runText(createStubRunner(), options("review-draft", fakeLedger()), reviewMessages(facts));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const lines = result.value.split("\n");
    expect(lines).toContain(REVIEW_CHANGED_LABEL);
    expect(lines).toContain(REVIEW_ASKS_LABEL);
    expect(result.value).toMatch(/Ask .*PO-4471/);
    // The Reno transfer is among the changes, as in demo step 6.
    expect(lines.indexOf(REVIEW_ASKS_LABEL)).toBeGreaterThan(
      lines.indexOf("- Decision: ship 56 OPT-SR8 from Basalt Integration (Reno) to Lowmoor Systems (Venlo) for VNL-2072."),
    );
    expect(lines).toContain(
      "- Decision: ship 56 OPT-SR8 from Basalt Integration (Reno) to Lowmoor Systems (Venlo) for VNL-2072.",
    );
    expect(checkText(result.value, factsFrom(facts, knownIds(fixedPlan), D0))).toEqual({ ok: true });
  });
});

describe("the stub script", () => {
  it("does not change the caller's script", async () => {
    const script: StubScript = { route: [{ response: { kind: "other" } }] };
    await runJson(createStubRunner(script), options("route", fakeLedger()), messages("route"), schema, parse);
    expect(script.route).toHaveLength(1);
  });
});
