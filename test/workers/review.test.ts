import { introspectWorkflow, runInDurableObject } from "cloudflare:test";
import type { WorkflowInstanceIntrospector, WorkflowIntrospector } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it } from "vitest";

import { SAMPLE_REVIEW_ID } from "../../src/agent/plan-agent";
import type { PlanAgent } from "../../src/agent/plan-agent";
import { TEMPLATE_DRAFT_NOTE } from "../../src/agent/review";
import {
  getMeta,
  getReview,
  latestPublished,
  listCallRecords,
  listReviews,
  loadPlan,
  setMeta,
} from "../../src/agent/store";
import { fill, REVIEW_RETRY } from "../../src/ai/prompts";
import { createStubRunner } from "../../src/ai/stub";
import type { StubReply, StubRunner } from "../../src/ai/stub";
import { calculate } from "../../src/engine/calculate";
import { addDays } from "../../src/engine/dates";
import type { IsoDate } from "../../src/engine/dates";
import type { CalculatedResult } from "../../src/engine/types";
import { todayUtc } from "../../src/shared/clock";
import type { Ack, ClientState, ReviewView } from "../../src/shared/protocol";
import { formatDateShort } from "../../src/text/format";
import { instanceIdFor, REVIEW_WORKFLOW_BINDING } from "../../src/workflow/review-types";
import { ReviewWorkflow } from "../../src/workflow/review-workflow";

// Integration tests for the weekly review (Requirements 10.3, 10.4, 13.2 to 13.5, 13.10 to 13.17, 14.3, 2.8 and
// 23.4), run in workerd with the stub model (AI_STUB is "1"). review.smoke.test.ts covers one run from Run weekly
// review to the publish; these cover the step reports, the draft retry and the template, the approved baseline with
// the demo's asks, rejection, the approval timeout, step failures, one review at a time, the idle scheduled run, and
// Reset during a review.
//
// How the tests reach the agent and the workflow:
// - Each test has its own Visitor_Id. Load sample and every read of the state and SQLite storage go over Durable
//   Object RPC (`getAgentByName` and `runInDurableObject`).
// - The callables that take a model turn (sendMessage, runReview and the explanations they start) go over a WebSocket
//   through the Worker, as the browser sends them, with a fresh CF-Connecting-IP from 2001:db8::/32 (the
//   documentation range), so each test has its own per-IP bucket. The demo state takes 4 turns of the 6 a minute.
// - The draft steps use the scripted stub set on `ReviewWorkflow.modelRunner`; the agent's chat explanations use its
//   own default stub, so the review stub's `calls` hold only the review drafts.
// - The Workflows test helpers come from `cloudflare:test`: `introspectWorkflow` (created before the review starts),
//   `modifyAll` with `mockStepError`, `disableRetryDelays`, `forceEventTimeout` and `mockEvent`, and on the instance
//   `waitForStepResult`, `waitForStatus` and `getOutput`. The local engine keeps an instance "running" while it waits
//   for an event, so the tests wait for the save-draft step's result instead of a "waiting" status.

type PlanStub = DurableObjectStub<PlanAgent>;
type Modify = Parameters<WorkflowIntrospector["modifyAll"]>[0];
type StepPair = [string, string];

const BASE = "https://ctb.test";
const OK: Ack = { ok: true };
const DAY_MS = 86_400_000;

const TRANSFER_ID = "transfer:RNO>VNL:OPT-SR8:56";

const STEP_IDS = ["snapshot", "recalculate", "compare", "draft-1", "draft-2", "save-draft", "approval", "publish"];

/** The review's steps with these statuses, in order. */
function steps(...statuses: string[]): StepPair[] {
  expect(statuses).toHaveLength(STEP_IDS.length);
  return STEP_IDS.map((id, i) => [id, statuses[i]]);
}

// The step lists the panel shows at each ending, when the first draft passed.
const WAITING = steps("done", "done", "done", "done", "skipped", "done", "waiting", "queued");
const REJECTED = steps("done", "done", "done", "done", "skipped", "done", "done", "skipped");
const EXPIRED = steps("done", "done", "done", "done", "skipped", "done", "failed", "skipped");

// A model draft with two numbers that are in no facts object, and a good one that uses only ids from the plan.
const BAD_DRAFT = [
  "What changed since last week",
  "- RNO-1044 is now 773 days late.",
  "",
  "Asks",
  "- Kestrand Power: please confirm 9,137 dates for PO-4480.",
].join("\n");
const BAD_DRAFT_UNMATCHED = ["773", "9,137"];
const OTHER_BAD_DRAFT = [
  "What changed since last week",
  "- VNL-2071 is now 418 days late.",
  "",
  "Asks",
  "- No asks this week.",
].join("\n");
const GOOD_DRAFT = [
  "What changed since last week",
  "- RNO-1044 (LAX-H3) went from Clear to At risk, held up by PDU-3P.",
  "",
  "Asks",
  "- Kestrand Power: please confirm the dates for PO-4480.",
].join("\n");

/** reviewDraft(...) for the sample as loaded: RNO-1044 At risk on likely dates, and PO-4480's new date to confirm. */
const SAMPLE_TEMPLATE = [
  "What changed since last week",
  "- RNO-1044 (LAX-H3) went from Clear to At risk: 5 days late on likely dates, held up by PDU-3P.",
  "",
  "Asks",
  "- Kestrand Power: please confirm the dates for PO-4480.",
].join("\n");

// ---------------------------------------------------------------------------------------------------------------
// Tabs, visitors and the workflow
// ---------------------------------------------------------------------------------------------------------------

function newIp(): string {
  const [a = 0, b = 0, c = 0] = crypto.getRandomValues(new Uint16Array(3));
  return `2001:db8:${a.toString(16)}:${b.toString(16)}::${c.toString(16)}`;
}

/** Polls `read` until it gives a value, for at most `timeoutMs`. */
async function until<T>(
  read: () => T | undefined | Promise<T | undefined>,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type Frame = { readonly type?: unknown; readonly id?: unknown; readonly success?: unknown; readonly result?: unknown };

const sockets: WebSocket[] = [];
const introspectors: WorkflowIntrospector[] = [];

afterEach(async () => {
  ReviewWorkflow.modelRunner = null;
  for (const ws of sockets.splice(0)) {
    try {
      ws.close(1000, "done");
    } catch {
      // Already closed.
    }
  }
  // Disposing aborts the instances a test left waiting for approval.
  for (const introspector of introspectors.splice(0)) await introspector.dispose();
});

/** Starts watching the review instances created from now on, with `modify` applied to each. */
async function watchReviews(modify?: Modify): Promise<WorkflowIntrospector> {
  const introspector = await introspectWorkflow(env.REVIEW_WORKFLOW);
  introspectors.push(introspector);
  if (modify !== undefined) await introspector.modifyAll(modify);
  return introspector;
}

/** The one review instance created since `introspector` started. Fails the test when there is more than one. */
async function onlyInstance(introspector: WorkflowIntrospector): Promise<WorkflowInstanceIntrospector> {
  const instances = await until(async () => {
    const all = await introspector.get();
    return all.length > 0 ? all : undefined;
  }, "the review's workflow instance");
  expect(instances).toHaveLength(1);
  return instances[0];
}

type Call = (method: string, arg?: unknown) => Promise<Ack>;

/** Opens a tab to the visitor's Plan_Agent through the Worker, on its own IP, and returns its callable caller. */
async function openTab(visitorId: string): Promise<Call> {
  const res = await exports.default.fetch(`${BASE}/agents/plan-agent/${visitorId}?_pk=${crypto.randomUUID()}`, {
    headers: { Upgrade: "websocket", Origin: BASE, "CF-Connecting-IP": newIp() },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (ws === null) throw new Error("The upgrade response has no WebSocket");
  sockets.push(ws);
  const frames: Frame[] = [];
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") frames.push(JSON.parse(event.data) as Frame);
  });
  ws.accept();
  await until(() => frames.find((f) => f.type === "cf_agent_state"), "the state sent on connect");

  return async (method, arg) => {
    const rpcId = crypto.randomUUID();
    ws.send(JSON.stringify({ type: "rpc", id: rpcId, method, args: arg === undefined ? [] : [arg] }));
    const answer = await until(() => frames.find((f) => f.type === "rpc" && f.id === rpcId), `the answer to ${method}`);
    expect(answer.success, `${method} threw`).toBe(true);
    return answer.result as Ack;
  };
}

interface Visitor {
  readonly id: string;
  readonly stub: PlanStub;
  /** Calls a callable over the visitor's tab with one argument, the way AgentClient's `call` does. */
  readonly call: Call;
  /** The load day plus `n` days. */
  d(n: number): IsoDate;
}

/** A fresh visitor with the sample loaded and one tab open. */
async function newVisitor(): Promise<Visitor> {
  const id = crypto.randomUUID();
  const stub = await getAgentByName(env.PlanAgent, id);
  expect(await stub.loadSample({})).toEqual(OK);
  const call = await openTab(id);
  const d0 = (await readState(stub)).plan?.d0 ?? "";
  return { id, stub, call, d: (n) => addDays(d0, n) };
}

function readState(stub: PlanStub): Promise<ClientState> {
  return runInDurableObject(stub, (agent: PlanAgent) => JSON.parse(JSON.stringify(agent.state)) as ClientState);
}

/** Waits for the explanations still streaming in the background. */
function idle(stub: PlanStub): Promise<void> {
  return runInDurableObject(stub, (agent: PlanAgent) => agent.whenIdle());
}

/** Polls the review panel until `done` holds. */
function reviewWhen(stub: PlanStub, done: (r: ReviewView) => boolean, label: string): Promise<ReviewView> {
  return until(async () => {
    const { review } = await readState(stub);
    return review !== null && done(review) ? review : undefined;
  }, `the review panel: ${label}`);
}

function stepStatuses(review: ReviewView): StepPair[] {
  return review.steps.map((s) => [s.id, s.status]);
}

/** The stored reviews (oldest first), the baseline and the model call records. */
function stored(stub: PlanStub) {
  return runInDurableObject(stub, (_agent: PlanAgent, ctx) => {
    const sql = ctx.storage.sql;
    return { reviews: listReviews(sql, 20), baseline: latestPublished(sql), calls: listCallRecords(sql, 20) };
  });
}

/** Run weekly review over the tab, then waits until the draft is saved and the panel waits for approval. */
async function runToApproval(
  v: Visitor,
  introspector: WorkflowIntrospector,
): Promise<{ reviewId: string; instance: WorkflowInstanceIntrospector; review: ReviewView }> {
  expect(await v.call("runReview")).toEqual(OK);
  const instance = await onlyInstance(introspector);
  expect(await instance.waitForStepResult({ name: "save-draft" })).toBe(true);
  const review = await reviewWhen(v.stub, (r) => r.status === "waiting", "waiting for approval");
  return { reviewId: review.reviewId, instance, review };
}

function reviewDraftCalls(runner: StubRunner) {
  return runner.calls.filter((c) => c.kind === "review-draft");
}

type Msg = { role: string; content: string };

function messagesOf(call: { inputs: Record<string, unknown> }): Msg[] {
  return call.inputs.messages as Msg[];
}

// ---------------------------------------------------------------------------------------------------------------
// The demo state of IDEA.md: the sample email applied, then the Reno transfer for VNL-2072
// ---------------------------------------------------------------------------------------------------------------

async function applyDemo(v: Visitor): Promise<void> {
  const email = (await readState(v.stub)).plan?.sampleEmail ?? "";
  expect(await v.call("sendMessage", { text: email })).toEqual(OK);
  await idle(v.stub);
  const cardId = (await readState(v.stub)).pendingCard?.cardId ?? "";
  expect(await v.call("applyCard", { cardId })).toEqual(OK);
  await idle(v.stub);
  expect(await v.call("applyOption", { buildId: "VNL-2072", optionId: TRANSFER_ID })).toEqual(OK);
  await idle(v.stub);

  const board = (await readState(v.stub)).board;
  const row = (id: string) => board.find((r) => r.buildId === id);
  expect([row("VNL-2071")?.status, row("VNL-2071")?.daysLate]).toEqual(["Short", 1]);
  expect(row("VNL-2072")?.status).toBe("Clear");
  expect([row("VNL-2073")?.status, row("VNL-2073")?.daysLate]).toEqual(["Short", 2]);
  expect(row("RNO-1044")?.status).toBe("AtRisk");
}

/** reviewDraft(...) for the demo state, as pinned in test/unit/templates.test.ts with the dates from the load day. */
function demoTemplate(v: Visitor): string {
  const arrival = formatDateShort(v.d(8));
  return [
    "What changed since last week",
    "- RNO-1044 (LAX-H3) went from Clear to At risk: 5 days late on likely dates, held up by PDU-3P.",
    "- VNL-2071 (AMS-H1) went from Clear to Short: 1 day late, held up by OPT-SR8.",
    "- VNL-2073 (AMS-H1) went from Clear to Short: 2 days late, held up by OPT-SR8.",
    `- Decided to ship 56 OPT-SR8 from Reno to Venlo for VNL-2072, arriving ${arrival}.`,
    "",
    "Asks",
    "- Prismline Optics: please confirm the dates for PO-4471.",
    "- Kestrand Power: please confirm the dates for PO-4480.",
    `- Basalt Integration: please ship 56 OPT-SR8 to Lowmoor Systems (Venlo) to arrive ${arrival}.`,
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Steps and progress
// ---------------------------------------------------------------------------------------------------------------

describe("Review steps and progress (Requirements 13.4 and 13.5)", () => {
  it("reports each step in order, and the panel moves each step forward until the draft waits", async () => {
    ReviewWorkflow.modelRunner = createStubRunner();
    const introspector = await watchReviews();
    const v = await newVisitor();

    // Every workflow callback the agent handles, with the panel's steps after it. The first entry is the panel
    // before the first callback.
    const seen: { type: string; progress: unknown; steps: StepPair[] }[] = [];
    await runInDurableObject(v.stub, (agent: PlanAgent) => {
      const panel = (): StepPair[] => (agent.state.review === null ? [] : stepStatuses(agent.state.review));
      const original = agent.onWorkflowCallback.bind(agent);
      agent.onWorkflowCallback = async (callback) => {
        if (seen.length === 0) seen.push({ type: "before", progress: null, steps: panel() });
        await original(callback);
        const progress = callback.type === "progress" ? callback.progress : null;
        seen.push({ type: callback.type, progress, steps: panel() });
      };
    });

    const { review } = await runToApproval(v, introspector);
    const approvalWaiting = JSON.stringify({ step: "approval", status: "waiting" });
    await until(
      () => (seen.some((s) => JSON.stringify(s.progress) === approvalWaiting) ? true : undefined),
      "the approval's waiting report",
    );

    // The workflow's reports, in step order. The second draft is skipped because the first one passed.
    expect(seen.slice(1).map((s) => [s.type, s.progress])).toEqual(
      [
        ["snapshot", "running"],
        ["snapshot", "complete"],
        ["recalculate", "running"],
        ["recalculate", "complete"],
        ["compare", "running"],
        ["compare", "complete"],
        ["draft-1", "running"],
        ["draft-1", "complete"],
        ["draft-2", "skipped"],
        ["save-draft", "running"],
        ["save-draft", "complete"],
        ["approval", "waiting"],
      ].map(([step, status]) => ["progress", { step, status }]),
    );

    // Each step's statuses on the panel, without repeats: queued, then running, then done.
    const history = (id: string): string[] => {
      const out: string[] = [];
      for (const s of seen) {
        const status = s.steps.find(([stepId]) => stepId === id)?.[1];
        if (status !== undefined && out.at(-1) !== status) out.push(status);
      }
      return out;
    };
    for (const id of ["snapshot", "recalculate", "compare", "draft-1", "save-draft"]) {
      expect(history(id), id).toEqual(["queued", "running", "done"]);
    }
    expect(history("draft-2")).toEqual(["queued", "skipped"]);
    expect(history("approval")).toEqual(["queued", "waiting"]);
    expect(history("publish")).toEqual(["queued"]);

    expect(stepStatuses(review)).toEqual(WAITING);
    expect(review.steps.find((s) => s.id === "approval")?.statusLabel).toBe("waiting for approval");
    expect(review.statusLabel).toBe("Waiting for approval");
    expect(review).toMatchObject({ canApprove: true, canRunAgain: false });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------------------------------------------

describe("The draft (Requirements 10.3, 10.4 and 13.10)", () => {
  it("retries a draft with numbers not in the facts, naming them, and keeps the model's second draft", async () => {
    const runner = createStubRunner({ "review-draft": [{ response: BAD_DRAFT }, { response: GOOD_DRAFT }] });
    ReviewWorkflow.modelRunner = runner;
    const introspector = await watchReviews();
    const v = await newVisitor();

    const { instance, review } = await runToApproval(v, introspector);
    expect(await instance.waitForStepResult({ name: "draft-1" })).toEqual({
      ok: false,
      text: BAD_DRAFT,
      unmatched: BAD_DRAFT_UNMATCHED,
      usedTemplate: false,
      reason: "unmatched",
    });
    expect(await instance.waitForStepResult({ name: "draft-2" })).toEqual({
      ok: true,
      text: GOOD_DRAFT,
      unmatched: [],
      usedTemplate: false,
      reason: null,
    });

    // The saved draft is the model's second one, and both draft steps ran.
    expect(review.draft).toBe(GOOD_DRAFT);
    expect(review.usedTemplate).toBe(false);
    expect(review.draftNote).toBeUndefined();
    expect(stepStatuses(review)).toEqual(steps("done", "done", "done", "done", "done", "done", "waiting", "queued"));

    // The second call repeats the first call's messages, then the failed draft and the numbers it got wrong.
    const calls = reviewDraftCalls(runner);
    expect(calls).toHaveLength(2);
    const [first, second] = calls.map(messagesOf);
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(4);
    expect(second.slice(0, 2)).toEqual(first);
    expect(second[2]).toEqual({ role: "assistant", content: BAD_DRAFT });
    expect(second[3]).toEqual({ role: "user", content: fill(REVIEW_RETRY, { unmatched: "773, 9,137" }) });
    expect(second[3].content).toContain("773, 9,137");

    // Both calls were charged and recorded, with no text.
    const { calls: records } = await stored(v.stub);
    expect(records.filter((c) => c.kind === "review-draft")).toHaveLength(2);
  });

  // The label, the two replies, the template's reason, and how many messages the second call has.
  const bothFail: [string, StubReply[], string, number][] = [
    [
      "two drafts with numbers not in the facts",
      [{ response: BAD_DRAFT }, { response: OTHER_BAD_DRAFT }],
      "unmatched",
      4,
    ],
    ["two model errors", [{ throw: "The model failed in the test" }, { throw: "The model failed again" }], "error", 2],
  ];

  it.each(bothFail)(
    "after %s, saves the template draft for the demo state and says so",
    async (_label, replies, reason, secondMessages) => {
      const runner = createStubRunner({ "review-draft": replies });
      ReviewWorkflow.modelRunner = runner;
      const introspector = await watchReviews();
      const v = await newVisitor();
      await applyDemo(v);

      const { instance, review } = await runToApproval(v, introspector);
      const template = demoTemplate(v);
      expect(await instance.waitForStepResult({ name: "draft-2" })).toEqual({
        ok: true,
        text: template,
        unmatched: [],
        usedTemplate: true,
        reason,
      });
      expect(review.draft).toBe(template);
      expect(review).toMatchObject({ usedTemplate: true, draftNote: TEMPLATE_DRAFT_NOTE, canApprove: true });
      expect(stepStatuses(review)).toEqual(steps("done", "done", "done", "done", "done", "done", "waiting", "queued"));

      // Two model calls, no third. A retry after an error carries no failed draft.
      const calls = reviewDraftCalls(runner);
      expect(calls).toHaveLength(2);
      expect(messagesOf(calls[1])).toHaveLength(secondMessages);
    },
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Endings
// ---------------------------------------------------------------------------------------------------------------

describe("Approve, reject and the timeout (Requirements 13.12, 13.13, 13.15 to 13.17)", () => {
  it("Approve publishes the edited text as the new baseline, with the demo's three asks", async () => {
    ReviewWorkflow.modelRunner = createStubRunner();
    const introspector = await watchReviews();
    const v = await newVisitor();
    await applyDemo(v);

    const { reviewId, instance, review } = await runToApproval(v, introspector);
    expect(review.usedTemplate).toBe(false);
    const finalText = `Reviewed with the Venlo team.\n${review.draft ?? ""}`;
    expect(await v.call("approveReview", { reviewId, finalText })).toEqual(OK);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "published" });

    const published = await reviewWhen(v.stub, (r) => r.status === "published", "published");
    expect(published).toMatchObject({ reviewId, finalText, canApprove: false, canRunAgain: true });
    expect(published.publishedAt).toBeGreaterThan(0);

    // The review is the baseline, stored with the final text and the result it was published with.
    const { baseline, current } = await runInDurableObject(v.stub, (_agent: PlanAgent, ctx) => {
      const sql = ctx.storage.sql;
      const plan = loadPlan(sql);
      return { baseline: latestPublished(sql), current: plan === null ? null : calculate(plan, todayUtc()) };
    });
    expect(baseline).toMatchObject({ id: reviewId, status: "published", finalText, usedTemplate: false });
    expect(baseline?.publishedAt).toBe(published.publishedAt);
    expect(current).not.toBeNull();
    expect(baseline?.result).toEqual(current);
    expect(baseline?.diff?.map((d) => d.buildId)).toEqual(["RNO-1044", "VNL-2071", "VNL-2073"]);

    // The asks: Prismline to confirm PO-4471, Kestrand to confirm PO-4480, Basalt to ship the 56 optics.
    expect(baseline?.asks).toMatchObject([
      { kind: "confirm_dates", supplierId: "PRISMLINE", po: "PO-4471" },
      { kind: "confirm_dates", supplierId: "KESTRAND", po: "PO-4480" },
      {
        kind: "ship",
        fromPartnerId: "RNO",
        toPartnerId: "VNL",
        partId: "OPT-SR8",
        qty: 56,
        arrivalDate: v.d(8),
        buildId: "VNL-2072",
      },
    ]);
    expect(baseline?.asks).toHaveLength(3);

    // Nothing has changed since the new baseline.
    const after = await readState(v.stub);
    expect(after.sinceReview).toMatchObject({ reviewDate: todayUtc(published.publishedAt), builds: [], events: [] });
    expect(after.memory.lastReview?.summary).toBe(finalText);
  });

  it("Reject keeps the old baseline, and the workflow records the rejection in its own step", async () => {
    ReviewWorkflow.modelRunner = createStubRunner();
    const introspector = await watchReviews();
    const v = await newVisitor();
    const before = await stored(v.stub);
    expect(before.baseline?.id).toBe(SAMPLE_REVIEW_ID);

    const { reviewId, instance } = await runToApproval(v, introspector);
    expect(await v.call("rejectReview", { reviewId })).toEqual(OK);
    // The panel shows the rejection at once, before the workflow has finished.
    const rejected = await reviewWhen(v.stub, (r) => r.status === "rejected", "rejected");
    expect(rejected).toMatchObject({ reviewId, statusLabel: "Rejected", canApprove: false, canRunAgain: true });

    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "rejected" });
    // The record-rejection step ran. The agent had already stored the rejection, so the step changed nothing.
    expect(await instance.waitForStepResult({ name: "record-rejection" })).toBe(false);

    const panel = await reviewWhen(v.stub, (r) => r.status === "rejected", "rejected after the workflow ended");
    expect(stepStatuses(panel)).toEqual(REJECTED);
    expect(panel.publishedAt).toBeUndefined();
    const late = await v.call("approveReview", { reviewId, finalText: "Too late" });
    expect(late).toMatchObject({ ok: false, code: "STALE" });

    const after = await stored(v.stub);
    expect(after.reviews.find((r) => r.id === reviewId)).toMatchObject({ status: "rejected", publishedAt: null });
    expect(after.baseline).toEqual(before.baseline);
    expect((await readState(v.stub)).sinceReview?.builds.map((b) => b.buildId)).toEqual(["RNO-1044"]);
  });

  it("with no decision before the approval times out, the review expires and nothing is published", async () => {
    ReviewWorkflow.modelRunner = createStubRunner();
    const introspector = await watchReviews(async (m) => {
      await m.forceEventTimeout({ name: "wait-for-approval" });
    });
    const v = await newVisitor();
    const before = await stored(v.stub);

    expect(await v.call("runReview")).toEqual(OK);
    const instance = await onlyInstance(introspector);
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "expired" });
    expect(await instance.waitForStepResult({ name: "record-expiry" })).toBe(true);

    const expired = await reviewWhen(v.stub, (r) => r.status === "expired", "expired");
    expect(stepStatuses(expired)).toEqual(EXPIRED);
    expect(expired).toMatchObject({
      statusLabel: "Expired",
      text: "The review expired without approval. Nothing was published.",
      canApprove: false,
      canRunAgain: true,
    });
    expect(expired.publishedAt).toBeUndefined();
    const { reviewId } = expired;
    const late = await v.call("approveReview", { reviewId, finalText: "Too late" });
    expect(late).toMatchObject({ ok: false, code: "STALE" });

    const after = await stored(v.stub);
    expect(after.reviews.find((r) => r.id === reviewId)).toMatchObject({ status: "expired", publishedAt: null });
    expect(after.baseline).toEqual(before.baseline);
  });
});

describe("A step that fails (Requirement 13.14)", () => {
  /** Run weekly review again after a failure: a new review starts and reaches the approval. */
  async function runsAgain(v: Visitor, failedId: string): Promise<void> {
    const introspector = await watchReviews();
    const { reviewId } = await runToApproval(v, introspector);
    expect(reviewId).not.toBe(failedId);
    const { reviews } = await stored(v.stub);
    expect(reviews.map((r) => [r.id, r.status])).toEqual([
      [SAMPLE_REVIEW_ID, "published"],
      [failedId, "failed"],
      [reviewId, "waiting"],
    ]);
  }

  it("a snapshot that fails after its retries ends the review as failed at that step", async () => {
    const runner = createStubRunner();
    ReviewWorkflow.modelRunner = runner;
    const introspector = await watchReviews(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "snapshot" }, new Error("The snapshot failed in the test"));
    });
    const v = await newVisitor();

    expect(await v.call("runReview")).toEqual(OK);
    const instance = await onlyInstance(introspector);
    await instance.waitForStatus("errored");

    const failed = await reviewWhen(v.stub, (r) => r.status === "failed", "failed");
    expect(stepStatuses(failed)).toEqual(
      steps("failed", "skipped", "skipped", "skipped", "skipped", "skipped", "skipped", "skipped"),
    );
    expect(failed).toMatchObject({
      statusLabel: "Failed",
      failedStep: "snapshot",
      text: 'The review stopped at "Snapshot the plan". Nothing was published.',
      canApprove: false,
      canRunAgain: true,
    });
    expect(failed.draft).toBeUndefined();
    expect(reviewDraftCalls(runner)).toEqual([]);
    expect((await stored(v.stub)).baseline?.id).toBe(SAMPLE_REVIEW_ID);

    // The first introspector's error mock would fail the next run too, so it is disposed first.
    await introspector.dispose();
    await runsAgain(v, failed.reviewId);
  });

  it("a publish that fails after Approve ends the review as failed, with nothing published", async () => {
    ReviewWorkflow.modelRunner = createStubRunner();
    const introspector = await watchReviews(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "publish" }, new Error("The publish failed in the test"));
    });
    const v = await newVisitor();

    const { reviewId, instance } = await runToApproval(v, introspector);
    expect(await v.call("approveReview", { reviewId, finalText: "Approved, but the publish fails." })).toEqual(OK);
    await instance.waitForStatus("errored");

    const failed = await reviewWhen(v.stub, (r) => r.status === "failed", "failed");
    expect(stepStatuses(failed)).toEqual(steps("done", "done", "done", "done", "skipped", "done", "done", "failed"));
    expect(failed).toMatchObject({ reviewId, failedStep: "publish", canApprove: false, canRunAgain: true });
    expect(failed.publishedAt).toBeUndefined();

    const after = await stored(v.stub);
    expect(after.reviews.find((r) => r.id === reviewId)).toMatchObject({ status: "failed", publishedAt: null });
    expect(after.baseline?.id).toBe(SAMPLE_REVIEW_ID);
    expect((await readState(v.stub)).sinceReview?.builds.map((b) => b.buildId)).toEqual(["RNO-1044"]);

    await introspector.dispose();
    await runsAgain(v, reviewId);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// One review at a time, the idle scheduled run, and Reset
// ---------------------------------------------------------------------------------------------------------------

describe("One review at a time (Requirements 13.2 and 13.3)", () => {
  it("two Run weekly review calls at once, a later one, and a scheduled run all leave the one review", async () => {
    ReviewWorkflow.modelRunner = createStubRunner();
    const introspector = await watchReviews();
    const v = await newVisitor();
    const secondTab = await openTab(v.id);

    expect(await Promise.all([v.call("runReview"), secondTab("runReview")])).toEqual([OK, OK]);
    const instance = await onlyInstance(introspector);
    expect(await instance.waitForStepResult({ name: "save-draft" })).toBe(true);
    const { reviewId } = await reviewWhen(v.stub, (r) => r.status === "waiting", "waiting for approval");

    const newReviews = async (): Promise<string[]> =>
      (await stored(v.stub)).reviews.filter((r) => r.id !== SAMPLE_REVIEW_ID).map((r) => r.id);
    expect(await newReviews()).toEqual([reviewId]);

    // While it waits for approval, Run weekly review shows the same review.
    expect(await secondTab("runReview")).toEqual(OK);
    expect((await readState(v.stub)).review?.reviewId).toBe(reviewId);

    // So does the weekly schedule's run.
    expect(await v.call("setSchedule", { on: true })).toEqual(OK);
    await runInDurableObject(v.stub, async (agent: PlanAgent) => {
      await agent.scheduledReview();
      await agent.whenIdle();
    });
    expect((await readState(v.stub)).review).toMatchObject({ reviewId, status: "waiting", scheduled: false });
    expect(await newReviews()).toEqual([reviewId]);
    expect(await introspector.get()).toHaveLength(1);
  });
});

describe("A scheduled run after 7 idle days (Requirement 14.3)", () => {
  it("writes the template draft and makes no model call", async () => {
    const runner = createStubRunner();
    ReviewWorkflow.modelRunner = runner;
    const introspector = await watchReviews();
    const stub = await getAgentByName(env.PlanAgent, crypto.randomUUID());
    expect(await stub.loadSample({})).toEqual(OK);
    expect(await stub.setSchedule({ on: true })).toEqual(OK);

    const lastActivityAt = await runInDurableObject(stub, async (agent: PlanAgent, ctx) => {
      await agent.whenIdle();
      const at = Date.now() - 8 * DAY_MS;
      setMeta(ctx.storage.sql, { lastActivityAt: at });
      return at;
    });
    await runInDurableObject(stub, async (agent: PlanAgent) => {
      await agent.scheduledReview();
      await agent.whenIdle();
    });

    const instance = await onlyInstance(introspector);
    const snapshot = (await instance.waitForStepResult({ name: "snapshot" })) as { activeWithin7Days: boolean };
    expect(snapshot.activeWithin7Days).toBe(false);
    expect(await instance.waitForStepResult({ name: "draft-1" })).toEqual({
      ok: true,
      text: SAMPLE_TEMPLATE,
      unmatched: [],
      usedTemplate: true,
      reason: "idle",
    });
    expect(await instance.waitForStepResult({ name: "save-draft" })).toBe(true);

    const review = await reviewWhen(stub, (r) => r.status === "waiting", "waiting for approval");
    expect(review).toMatchObject({
      scheduled: true,
      draft: SAMPLE_TEMPLATE,
      usedTemplate: true,
      draftNote: TEMPLATE_DRAFT_NOTE,
    });
    expect(stepStatuses(review)).toEqual(WAITING);

    // No model call: none reached the stub, none was recorded, and the run was not visitor activity.
    expect(runner.calls).toEqual([]);
    const { calls } = await stored(stub);
    expect(calls).toEqual([]);
    const meta = await runInDurableObject(stub, (_agent: PlanAgent, ctx) => getMeta(ctx.storage.sql));
    expect(meta.lastActivityAt).toBe(lastActivityAt);
  });
});

describe("Reset during a review (Requirement 2.8)", () => {
  it("Reset while the draft waits stops the workflow and deletes the review; late calls change nothing", async () => {
    ReviewWorkflow.modelRunner = createStubRunner();
    const introspector = await watchReviews();
    const v = await newVisitor();
    const { reviewId, instance } = await runToApproval(v, introspector);
    const result = (await instance.waitForStepResult({ name: "recalculate" })) as CalculatedResult;
    const instanceId = instanceIdFor(reviewId);

    expect(await v.call("reset")).toEqual(OK);
    await instance.waitForStatus("terminated");

    const state = await readState(v.stub);
    expect(state.review).toBeNull();
    expect(state.plan).toBeNull();
    expect(state.sinceReview).toBeNull();
    expect(await stored(v.stub)).toMatchObject({ reviews: [], baseline: null });

    // Every call the workflow makes into the agent, made late, finds no review and changes nothing.
    await runInDurableObject(v.stub, async (agent: PlanAgent) => {
      expect(await agent.reviewSnapshot(reviewId)).toBeNull();
      const draft = { text: GOOD_DRAFT, usedTemplate: false, result, diffs: [], asks: [] };
      expect(await agent.saveReviewDraft(reviewId, draft)).toBe(false);
      expect(await agent.publishReview(reviewId, "Approved after the reset.")).toBe("inactive");
      expect(await agent.markReview(reviewId, "expired")).toBe(false);
      await agent.onWorkflowProgress(REVIEW_WORKFLOW_BINDING, instanceId, { step: "publish", status: "complete" });
      await agent.onWorkflowError(REVIEW_WORKFLOW_BINDING, instanceId, "A late error");
      await agent.onWorkflowComplete(REVIEW_WORKFLOW_BINDING, instanceId, { status: "published" });
    });
    expect((await readState(v.stub)).review).toBeNull();
    expect(await stored(v.stub)).toMatchObject({ reviews: [], baseline: null });
  });

  it("when the workflow can't be stopped, the review is discarded and a later approval publishes nothing", async () => {
    ReviewWorkflow.modelRunner = createStubRunner();
    const introspector = await watchReviews();
    const v = await newVisitor();
    const { reviewId, instance } = await runToApproval(v, introspector);
    expect(await v.call("setSchedule", { on: true })).toEqual(OK);

    // Terminate fails, as under `wrangler dev`. Reset stops the review, then cancels the weekly schedule, then
    // deletes the plan data; the review's status is read when the schedule is cancelled, between the first two.
    const statusAtCancel: (string | null)[] = [];
    await runInDurableObject(v.stub, (agent: PlanAgent, ctx) => {
      agent.terminateWorkflow = async () => {
        throw new Error("Terminate is not supported here");
      };
      const cancel = agent.cancelSchedule.bind(agent);
      agent.cancelSchedule = async (id) => {
        statusAtCancel.push(getReview(ctx.storage.sql, reviewId)?.status ?? null);
        return cancel(id);
      };
    });
    expect(await v.call("reset")).toEqual(OK);
    expect(statusAtCancel).toEqual(["discarded"]);

    // The workflow still waits. Approving it now runs the publish step, which finds no active review.
    await instance.modify(async (m) => {
      await m.mockEvent({
        type: "approval",
        payload: { approved: true, metadata: { finalText: "Approved after the reset." } },
      });
    });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ status: "inactive" });
    expect(await instance.waitForStepResult({ name: "publish" })).toBe("inactive");

    expect((await readState(v.stub)).review).toBeNull();
    expect(await stored(v.stub)).toMatchObject({ reviews: [], baseline: null });
  });
});
