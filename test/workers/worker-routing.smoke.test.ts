import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// A quick check that the Worker routes a valid Visitor_Id to the Plan_Agent and keeps the other Durable Object
// bindings out of reach. Task 8.4 adds the full Worker integration tests.

const ID = "3f2a9c1e-7b4d-4e2a-9c1f-0a1b2c3d4e5f";
const BASE = "https://ctb.test";

describe("Worker routing smoke check", () => {
  it("passes a valid Visitor_Id to the Plan_Agent", async () => {
    const res = await exports.default.fetch(`${BASE}/agents/plan-agent/${ID}`);
    // The Worker's own 404 body is "Not found". Anything else came from the agent.
    expect(await res.text()).not.toBe("Not found");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  });

  it("upgrades a same-origin WebSocket to the Plan_Agent", async () => {
    const res = await exports.default.fetch(`${BASE}/agents/plan-agent/${ID}?_pk=x`, {
      headers: { Upgrade: "websocket", Origin: BASE },
    });
    expect(res.status).toBe(101);
    const socket = res.webSocket;
    expect(socket).toBeTruthy();
    socket?.accept();
    socket?.close(1000, "done");
  });

  it("answers 404 for the BudgetCounter binding and for subpaths", async () => {
    for (const path of ["/agents/budget/global", "/agents/budget-counter/global", `/agents/plan-agent/${ID}/sub/x/y`]) {
      const res = await exports.default.fetch(`${BASE}${path}`);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).toBe("Not found");
    }
  });
});
