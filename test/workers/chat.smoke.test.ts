import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";

import type { PlanAgent } from "../../src/agent/plan-agent";
import { getCard } from "../../src/agent/store";
import { createStubRunner } from "../../src/ai/stub";
import type { StubRunner, StubScript } from "../../src/ai/stub";
import { addDays } from "../../src/engine/dates";
import type { ChatMessage, ServerMessage } from "../../src/shared/protocol";
import { replacedNotice } from "../../src/text/templates";

// Quick checks of the chat pipeline in workerd, with the stub model (AI_STUB is "1"): the sample email becomes a
// pending change card, applying it makes the three Venlo builds Short and streams an explanation, a question gets a
// streamed answer, and selecting a Short build streams its options explanation once. chat.test.ts has the full tests.
//
// The calls go over Durable Object RPC, so there is no WebSocket connection and the per-IP turn key is "ip:none".
// Every message and every explanation takes a turn from both limiters (6 per visitor and 20 per IP a minute), so
// each test uses a fresh Visitor_Id and the file stays well under 20 turns in all.

type PlanStub = DurableObjectStub<PlanAgent>;

const QUESTION = "Why is the AMS-H1 spine rack late?";

async function loadedAgent(): Promise<{ stub: PlanStub; email: string; d0: string }> {
  const stub = await getAgentByName(env.PlanAgent, crypto.randomUUID());
  expect(await stub.loadSample({})).toEqual({ ok: true });
  const { email, d0 } = await runInDurableObject(stub, (agent: PlanAgent) => ({
    email: agent.state.plan?.sampleEmail ?? "",
    d0: agent.state.plan?.d0 ?? "",
  }));
  expect(email).toContain("PO-4471");
  return { stub, email, d0 };
}

/** Sends the sample email and returns the id of the change card it makes. */
async function sendEmail(stub: PlanStub, email: string): Promise<string> {
  expect(await stub.sendMessage({ text: email })).toEqual({ ok: true });
  const cardId = await runInDurableObject(stub, (agent: PlanAgent) => agent.state.pendingCard?.cardId ?? "");
  expect(cardId).not.toBe("");
  return cardId;
}

/** Gives the agent a fresh stub runner with `script`. stubCalls reads the calls it gets. */
function useScript(stub: PlanStub, script: StubScript = {}): Promise<void> {
  return runInDurableObject(stub, (agent: PlanAgent) => {
    agent.modelRunner = createStubRunner(script);
  });
}

function stubCalls(stub: PlanStub): Promise<{ kind: string | null; stream: boolean; user: string }[]> {
  return runInDurableObject(stub, (agent: PlanAgent) =>
    (agent.modelRunner as StubRunner).calls.map((c) => {
      const messages = c.inputs.messages as { role: string; content: string }[];
      return { kind: c.kind, stream: c.stream, user: messages.find((m) => m.role === "user")?.content ?? "" };
    }),
  );
}

/** Records every message the agent broadcasts from now on, parsed. State frames are left out. */
async function captureBroadcasts(stub: PlanStub): Promise<ServerMessage[]> {
  const frames: ServerMessage[] = [];
  await runInDurableObject(stub, (agent: PlanAgent) => {
    const original = agent.broadcast.bind(agent);
    agent.broadcast = (msg, without) => {
      if (typeof msg === "string") {
        const frame = JSON.parse(msg) as { type?: string };
        if (frame.type !== "cf_agent_state") frames.push(frame as ServerMessage);
      }
      original(msg, without);
    };
  });
  return frames;
}

function explanations(chat: readonly ChatMessage[]): ChatMessage[] {
  return chat.filter((m) => m.kind === "explanation");
}

describe("Chat pipeline smoke", () => {
  it("reads the sample email into a change card, applies it, and streams the explanation", async () => {
    const { stub, email, d0 } = await loadedAgent();
    await sendEmail(stub, email);

    const card = await runInDurableObject(stub, (agent: PlanAgent) => agent.state.pendingCard);
    expect(card).not.toBeNull();
    expect(card).toMatchObject({ applyEnabled: true, checks: [], manual: false });
    expect(card?.changes).toEqual([
      {
        type: "lot_split",
        lot: { po: "PO-4471", part: "OPT-SR8", partner: "VNL" },
        splits: [
          { qty: 72, date: addDays(d0, 16) },
          { qty: 48, date: addDays(d0, 30) },
        ],
      },
    ]);
    expect(card?.lines).toHaveLength(1);
    expect(card?.lines[0]).toMatch(/^PO-4471, OPT-SR8, Lowmoor Systems \(Venlo\): 120 due .+ becomes 72 due .+ and 48/);

    expect(await stub.applyCard({ cardId: card?.cardId ?? "" })).toEqual({ ok: true });

    await runInDurableObject(stub, (agent: PlanAgent) => {
      const { state } = agent;
      const short = state.board
        .filter((r) => r.status === "Short")
        .map((r) => [r.buildId, r.daysLate])
        .sort();
      expect(short).toEqual([
        ["VNL-2071", 9],
        ["VNL-2072", 6],
        ["VNL-2073", 2],
      ]);
      expect(state.board.find((r) => r.buildId === "RNO-1044")?.status).toBe("AtRisk");
      expect(state.pendingCard).toBeNull();
      expect(state.lastChange?.builds.map((b) => b.buildId).sort()).toEqual(["VNL-2071", "VNL-2072", "VNL-2073"]);
      expect(state.ai.available).toBe(true);
      expect(state.busy).toBeNull();
    });

    const chat = await stub.getChat();
    expect(chat.map((m) => [m.role, m.kind])).toEqual([
      ["user", "update"],
      ["assistant", "card"],
      ["assistant", "explanation"],
    ]);
    expect(chat[1].meta?.cardId).toBe(card?.cardId);
    // The stub writes the explanation from the change facts, so it passes the fact check and is kept.
    expect(chat[2].text).toMatch(/^Here is what the calculation shows\./);
    expect(chat[2].meta).toBeUndefined();

    // Both calls were charged to the visitor's ledger and settled, and to the global one.
    const usage = await stub.getUsage();
    expect(usage.calls).toBe(2);
    expect(usage.recent.map((r) => r.kind)).toEqual(["route", "explain-change"]);
    expect(usage.neurons).toBe(usage.recent.reduce((n, r) => n + r.neurons, 0));
    expect(usage.reserved).toBe(0);
    const global = await env.BUDGET.getByName("global").usage(usage.day);
    expect(global.committed).toBeGreaterThanOrEqual(usage.neurons);
  });

  it("answers a question with a streamed reply and keeps the pending card; explains options once", async () => {
    const { stub, email } = await loadedAgent();
    await useScript(stub);
    const cardId = await sendEmail(stub, email);
    const frames = await captureBroadcasts(stub);

    // A question while a card is pending: the card stays (Requirement 8.3), and the answer streams.
    expect(await stub.sendMessage({ text: QUESTION })).toEqual({ ok: true });
    const kept = await runInDurableObject(stub, (agent: PlanAgent, ctx) => ({
      shown: agent.state.pendingCard?.cardId ?? null,
      stored: getCard(ctx.storage.sql, cardId)?.status ?? null,
    }));
    expect(kept).toEqual({ shown: cardId, stored: "pending" });

    let chat = await stub.getChat();
    expect(chat.map((m) => [m.role, m.kind])).toEqual([
      ["user", "update"],
      ["assistant", "card"],
      ["user", "question"],
      ["assistant", "answer"],
    ]);
    const answer = chat[3];
    expect(answer.text).toMatch(/^Here is what the plan shows\./);
    expect(answer.meta).toBeUndefined();

    // The answer streamed: its pieces arrived as chat-delta messages that add up to the stored text, then chat-final.
    const forAnswer = frames.filter(
      (f) =>
        (f.type === "chat-delta" && f.messageId === answer.id) ||
        (f.type === "chat-final" && f.message.id === answer.id),
    );
    expect(forAnswer.length).toBeGreaterThanOrEqual(2);
    expect(forAnswer.at(-1)).toEqual({ type: "chat-final", message: answer });
    const deltas = forAnswer.slice(0, -1);
    expect(deltas.every((f) => f.type === "chat-delta")).toBe(true);
    expect(deltas.map((f) => (f.type === "chat-delta" ? f.delta : "")).join("")).toBe(answer.text);

    // The model only read facts: the answer call was streamed, and its prompt held the looked-up AMS-H1 builds.
    const answerCalls = (await stubCalls(stub)).filter((c) => c.kind === "answer");
    expect(answerCalls).toHaveLength(1);
    expect(answerCalls[0].stream).toBe(true);
    expect(answerCalls[0].user).toMatch(/^FACTS:\n\{"kind":"answer"/);
    expect(answerCalls[0].user).toContain('"builds":[{"build":"VNL-2071"');

    // Applying the card streams the change explanation.
    expect(await stub.applyCard({ cardId })).toEqual({ ok: true });
    chat = await stub.getChat();
    expect(chat.at(-1)).toMatchObject({ role: "assistant", kind: "explanation" });
    expect(chat.at(-1)?.text).toMatch(/^Here is what the calculation shows\./);

    // Selecting VNL-2072, now Short, returns at once and streams the options explanation in the background.
    expect(await stub.selectBuild({ buildId: "VNL-2072" })).toEqual({ ok: true });
    await runInDurableObject(stub, (agent: PlanAgent) => agent.whenIdle());
    chat = await stub.getChat();
    expect(explanations(chat)).toHaveLength(2);
    expect(chat.at(-1)).toMatchObject({ role: "assistant", kind: "explanation" });
    expect(chat.at(-1)?.text).toMatch(/^Here is what the calculation shows\./);
    expect(chat.at(-1)?.text).toContain("- Option 1 ships 56 OPT-SR8 from Basalt Integration (Reno)");
    expect(chat.at(-1)?.text).toContain("- Option 2 puts VNL-2072 first in line for OPT-SR8");
    expect(chat.at(-1)?.meta).toBeUndefined();

    // Selecting it again, or after clearing the selection, spends no second call on the same option set.
    expect(await stub.selectBuild({ buildId: "VNL-2072" })).toEqual({ ok: true });
    expect(await stub.selectBuild({ buildId: null })).toEqual({ ok: true });
    expect(await stub.selectBuild({ buildId: "VNL-2072" })).toEqual({ ok: true });
    await runInDurableObject(stub, (agent: PlanAgent) => agent.whenIdle());
    expect(explanations(await stub.getChat())).toHaveLength(2);
    expect((await stubCalls(stub)).map((c) => c.kind)).toEqual([
      "route",
      "route",
      "answer",
      "explain-change",
      "explain-options",
    ]);
  });

  it("replaces an explanation that fails the fact check, and marks an answer that does", async () => {
    const { stub, email } = await loadedAgent();
    await useScript(stub, {
      "explain-change": [{ response: "VNL-2071 is now 977 days late." }],
      answer: [{ response: "VNL-2071 needs 977 more optics." }],
    });
    const cardId = await sendEmail(stub, email);
    const frames = await captureBroadcasts(stub);

    expect(await stub.applyCard({ cardId })).toEqual({ ok: true });
    let chat = await stub.getChat();
    const replaced = chat.at(-1);
    expect(replaced).toMatchObject({ role: "assistant", kind: "explanation", meta: { replaced: true } });
    // The template text, written by code from the calculated result.
    expect(replaced?.text).toMatch(/^VNL-2071 \(AMS-H1\) is now Short, 9 days late: OPT-SR8 is covered on /);
    expect(replaced?.text).not.toContain("977");
    expect(frames).toContainEqual({ type: "chat-replaced", message: replaced, notice: replacedNotice() });

    // An answer that fails keeps its text and names the numbers that don't match (Requirement 10.6).
    expect(await stub.sendMessage({ text: "Which builds depend on Kestrand Power?" })).toEqual({ ok: true });
    chat = await stub.getChat();
    expect(chat.at(-1)).toEqual(
      expect.objectContaining({
        role: "assistant",
        kind: "answer",
        text: "VNL-2071 needs 977 more optics.",
        meta: { unverifiedNumbers: ["977"] },
      }),
    );
  });
});
