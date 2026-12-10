import { introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, describe, expect, it } from "vitest";

import type { PlanAgent } from "../../src/agent/plan-agent";
import { latestPublished, listCallRecords } from "../../src/agent/store";
import { createStubRunner } from "../../src/ai/stub";
import type { ClientState, ReviewView } from "../../src/shared/protocol";
import { REVIEW_ASKS_LABEL, REVIEW_CHANGED_LABEL } from "../../src/text/templates";
import { ReviewWorkflow } from "../../src/workflow/review-workflow";

// A quick check that the Review_Workflow runs in workerd with the stub model (AI_STUB is "1"): Load sample, Run weekly
// review, the steps up to the wait for approval, Approve with an edited text, and the publish that makes the review
// the new baseline. review.test.ts has the full tests: the draft retries, rejection, the timeout, failures and the
// scheduled run.
//
// The callables go through the Worker over a WebSocket, as the browser makes them, with a fresh Visitor_Id and a
// fresh CF-Connecting-IP from 2001:db8::/32 (the documentation range), so the turn limiters' buckets are this test's
// own. The state and storage are read with runInDurableObject.

const BASE = "https://ctb.test";

type Frame = { readonly type?: unknown; readonly id?: unknown; readonly result?: unknown };

function newIp(): string {
  const [a = 0, b = 0] = crypto.getRandomValues(new Uint16Array(2));
  return `2001:db8:${a.toString(16)}:${b.toString(16)}::2`;
}

const sockets: WebSocket[] = [];

afterEach(() => {
  ReviewWorkflow.modelRunner = null;
  for (const ws of sockets.splice(0)) {
    try {
      ws.close(1000, "done");
    } catch {
      // Already closed.
    }
  }
});

/** Opens a WebSocket to the visitor's Plan_Agent through the Worker and returns a function that calls a callable. */
async function openTab(visitorId: string): Promise<(method: string, args?: unknown) => Promise<unknown>> {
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

  return async (method, args) => {
    const id = crypto.randomUUID();
    ws.send(JSON.stringify({ type: "rpc", id, method, args: args === undefined ? [] : [args] }));
    const deadline = Date.now() + 10_000;
    for (;;) {
      const answer = frames.find((f) => f.type === "rpc" && f.id === id);
      if (answer !== undefined) return answer.result;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for the answer to ${method}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
}

function readState(stub: DurableObjectStub<PlanAgent>): Promise<ClientState> {
  return runInDurableObject(stub, (agent: PlanAgent) => JSON.parse(JSON.stringify(agent.state)) as ClientState);
}

/** Polls the review panel until `done` holds, for at most 15 seconds. */
async function reviewWhen(stub: DurableObjectStub<PlanAgent>, done: (r: ReviewView) => boolean): Promise<ReviewView> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const { review } = await readState(stub);
    if (review !== null && done(review)) return review;
    if (Date.now() > deadline) throw new Error(`The review panel never got there: ${JSON.stringify(review)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function stepStatuses(review: ReviewView): [string, string][] {
  return review.steps.map((s) => [s.id, s.status]);
}

describe("Review workflow smoke", () => {
  it("drafts the review, waits for approval, and publishes the approved text as the new baseline", async () => {
    const introspector = await introspectWorkflow(env.REVIEW_WORKFLOW);
    try {
      const runner = createStubRunner();
      ReviewWorkflow.modelRunner = runner;
      const visitorId = crypto.randomUUID();
      const stub = await getAgentByName(env.PlanAgent, visitorId);
      const call = await openTab(visitorId);

      expect(await call("loadSample", {})).toEqual({ ok: true });
      const loaded = await readState(stub);
      expect(loaded.review).toBeNull();
      expect(loaded.sinceReview?.builds.map((b) => b.buildId)).toEqual(["RNO-1044"]);

      expect(await call("runReview")).toEqual({ ok: true });
      // The local engine is fast, so the review may already be waiting for approval here.
      const started = (await readState(stub)).review;
      expect(started).toMatchObject({ scheduled: false, canRunAgain: false });
      expect(["running", "waiting"]).toContain(started?.status);
      expect(started?.steps.map((s) => s.id)).toEqual([
        "snapshot",
        "recalculate",
        "compare",
        "draft-1",
        "draft-2",
        "save-draft",
        "approval",
        "publish",
      ]);
      const reviewId = started?.reviewId ?? "";

      const instances = await introspector.get();
      expect(instances).toHaveLength(1);
      const [instance] = instances;
      // The local engine keeps an instance "running" while it waits for an event (it never reports "waiting"), so
      // the test waits for the save-draft step instead.
      expect(await instance.waitForStepResult({ name: "save-draft" })).toBe(true);

      // Every step up to the approval is done; the second draft was not needed.
      const waiting = await reviewWhen(stub, (r) => r.status === "waiting");
      expect(waiting.reviewId).toBe(reviewId);
      expect(stepStatuses(waiting)).toEqual([
        ["snapshot", "done"],
        ["recalculate", "done"],
        ["compare", "done"],
        ["draft-1", "done"],
        ["draft-2", "skipped"],
        ["save-draft", "done"],
        ["approval", "waiting"],
        ["publish", "queued"],
      ]);
      expect(waiting.steps.find((s) => s.id === "approval")?.statusLabel).toBe("waiting for approval");
      expect(waiting).toMatchObject({ canApprove: true, canRunAgain: false, usedTemplate: false });
      expect(waiting.draft).toContain(REVIEW_CHANGED_LABEL);
      expect(waiting.draft).toContain(REVIEW_ASKS_LABEL);
      expect(waiting.draft).toContain("RNO-1044");

      // The draft came from the model (the stub, through the test seam), charged and recorded with no text.
      expect(runner.calls.filter((c) => c.kind === "review-draft")).toHaveLength(1);
      const calls = await runInDurableObject(stub, (_agent: PlanAgent, ctx) => listCallRecords(ctx.storage.sql, 10));
      expect(calls.map((c) => c.kind)).toEqual(["review-draft"]);
      expect(calls[0].neurons).toBeGreaterThan(0);

      // The snapshot step's result stays small (the design's bound is 50 KB).
      const snapshot = await instance.waitForStepResult({ name: "snapshot" });
      expect(JSON.stringify(snapshot).length).toBeLessThan(50_000);

      // A second Run weekly review shows the same review and starts no other instance (Requirements 13.2, 13.3).
      expect(await call("runReview")).toEqual({ ok: true });
      expect((await readState(stub)).review?.reviewId).toBe(reviewId);
      expect(await introspector.get()).toHaveLength(1);

      // A blank final text is refused; the edited draft is approved.
      expect(await call("approveReview", { reviewId, finalText: "   " })).toMatchObject({ ok: false, code: "BAD_INPUT" });
      const finalText = `${waiting.draft ?? ""}\n- Edited by the planner.`;
      expect(await call("approveReview", { reviewId, finalText })).toEqual({ ok: true });
      expect(await call("rejectReview", { reviewId })).toMatchObject({ ok: false, code: "STALE" });

      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "published" });
      const published = await reviewWhen(stub, (r) => r.status === "published");
      expect(stepStatuses(published)).toEqual([
        ["snapshot", "done"],
        ["recalculate", "done"],
        ["compare", "done"],
        ["draft-1", "done"],
        ["draft-2", "skipped"],
        ["save-draft", "done"],
        ["approval", "done"],
        ["publish", "done"],
      ]);
      expect(published).toMatchObject({ finalText, canApprove: false, canRunAgain: true });

      // The approved review is the new baseline: stored with its text, result and comparison, and nothing has
      // changed since it (Requirements 13.12 and 13.16).
      const baseline = await runInDurableObject(stub, (_agent: PlanAgent, ctx) => latestPublished(ctx.storage.sql));
      expect(baseline).toMatchObject({ id: reviewId, status: "published", finalText, usedTemplate: false });
      expect(baseline?.result?.builds["RNO-1044"]?.status).toBe("AtRisk");
      expect(baseline?.diff?.map((d) => d.buildId)).toEqual(["RNO-1044"]);
      expect(baseline?.asks?.map((a) => (a.kind === "confirm_dates" ? a.po : a.kind))).toEqual(["PO-4480"]);
      const after = await readState(stub);
      expect(after.memory.lastReview?.summary).toBe(finalText);
      expect(after.sinceReview?.builds).toEqual([]);
    } finally {
      await introspector.dispose();
    }
  });
});
