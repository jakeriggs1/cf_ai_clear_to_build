import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import type { Schedule } from "agents";
import { describe, expect, it } from "vitest";

import { IDLE_DAYS, SCHEDULE_DAYS } from "../../src/agent/plan-agent";
import type { PlanAgent } from "../../src/agent/plan-agent";
import { getMeta, setMeta } from "../../src/agent/store";
import type { Meta } from "../../src/agent/store";
import { todayUtc } from "../../src/shared/clock";
import type { ScheduleView } from "../../src/shared/protocol";

// A quick check that the Agents SDK's scheduling works in workerd for the Plan_Agent (Requirement 14):
// - the first visitor activity schedules one idle check, IDLE_DAYS out;
// - setSchedule keeps one 7-day interval however often it is turned on, and cancels it when turned off or on Reset,
//   which keeps the idle check;
// - idleCheck with activity less than IDLE_DAYS ago replaces the pending check with one due IDLE_DAYS after it.
// The calls go over Durable Object RPC. Task 9.10 adds the full tests, including the cleanup that destroys the agent.

const DAY_MS = 86_400_000;

type PlanStub = DurableObjectStub<PlanAgent>;

interface Scheduled {
  readonly list: Schedule<unknown>[];
  readonly meta: Meta;
  readonly view: ScheduleView;
}

/** The agent's schedules, its meta row and its schedule view, once its background work is done. */
function scheduled(stub: PlanStub): Promise<Scheduled> {
  return runInDurableObject(stub, async (agent: PlanAgent, ctx) => {
    await agent.whenIdle();
    const list = await agent.listSchedules();
    return JSON.parse(JSON.stringify({ list, meta: getMeta(ctx.storage.sql), view: agent.state.schedule })) as Scheduled;
  });
}

function byCallback(list: readonly Schedule<unknown>[], callback: string): Schedule<unknown>[] {
  return list.filter((s) => s.callback === callback);
}

describe("Schedule smoke", () => {
  it("schedules one idle check on the first activity, IDLE_DAYS after it", async () => {
    const stub: PlanStub = await getAgentByName(env.PlanAgent, crypto.randomUUID());
    const before = Date.now();
    await stub.getUsage();
    await stub.getChat();
    const { list, meta } = await scheduled(stub);

    const idle = byCallback(list, "idleCheck");
    expect(idle).toHaveLength(1);
    expect(idle[0]).toMatchObject({ type: "scheduled", id: meta.idleScheduleId });
    expect(idle[0].time * 1000).toBeGreaterThanOrEqual(before + IDLE_DAYS * DAY_MS);
    expect(idle[0].time * 1000).toBeLessThanOrEqual(Date.now() + IDLE_DAYS * DAY_MS + 1000);
    expect(byCallback(list, "scheduledReview")).toHaveLength(0);
  });

  it("keeps one weekly interval when turned on twice, and cancels it when turned off and on Reset", async () => {
    const stub: PlanStub = await getAgentByName(env.PlanAgent, crypto.randomUUID());
    expect(await stub.setSchedule({ on: true })).toMatchObject({ ok: false, code: "NO_PLAN" });
    expect(await stub.loadSample({})).toEqual({ ok: true });
    expect((await scheduled(stub)).view).toEqual({ on: false, nextRun: null, nextRunLabel: null });

    expect(await stub.setSchedule({ on: true })).toEqual({ ok: true });
    expect(await stub.setSchedule({ on: true })).toEqual({ ok: true });
    let now = await scheduled(stub);
    const weekly = byCallback(now.list, "scheduledReview");
    expect(weekly).toHaveLength(1);
    expect(weekly[0]).toMatchObject({ type: "interval", intervalSeconds: SCHEDULE_DAYS * 86_400, id: now.meta.scheduleId });
    expect(now.view).toMatchObject({ on: true, nextRun: todayUtc(weekly[0].time * 1000) });

    expect(await stub.setSchedule({ on: false })).toEqual({ ok: true });
    now = await scheduled(stub);
    expect(byCallback(now.list, "scheduledReview")).toHaveLength(0);
    expect(now.meta.scheduleId).toBeNull();
    expect(now.view).toEqual({ on: false, nextRun: null, nextRunLabel: null });

    expect(await stub.setSchedule({ on: true })).toEqual({ ok: true });
    expect(await stub.reset()).toEqual({ ok: true });
    now = await scheduled(stub);
    expect(byCallback(now.list, "scheduledReview")).toHaveLength(0);
    expect(now.view.on).toBe(false);
    expect(byCallback(now.list, "idleCheck")).toHaveLength(1);
    expect(now.meta.idleScheduleId).toBe(byCallback(now.list, "idleCheck")[0].id);
  });

  it("reschedules the idle check for IDLE_DAYS after activity that is more recent", async () => {
    const stub: PlanStub = await getAgentByName(env.PlanAgent, crypto.randomUUID());
    await stub.getUsage();
    const result = await runInDurableObject(stub, async (agent: PlanAgent, ctx) => {
      await agent.whenIdle();
      const sql = ctx.storage.sql;
      const pending = getMeta(sql).idleScheduleId;
      const lastActivityAt = Date.now() - 10 * DAY_MS;
      setMeta(sql, { lastActivityAt });
      await agent.idleCheck();
      const list = await agent.listSchedules();
      return JSON.parse(JSON.stringify({ pending, lastActivityAt, meta: getMeta(sql), list })) as {
        pending: string | null;
        lastActivityAt: number;
        meta: Meta;
        list: Schedule<unknown>[];
      };
    });

    const idle = byCallback(result.list, "idleCheck");
    expect(idle).toHaveLength(1);
    expect(result.pending).not.toBeNull();
    expect(idle[0].id).not.toBe(result.pending);
    expect(idle[0].id).toBe(result.meta.idleScheduleId);
    expect(idle[0].time).toBe(Math.ceil((result.lastActivityAt + IDLE_DAYS * DAY_MS) / 1000));
  });
});
