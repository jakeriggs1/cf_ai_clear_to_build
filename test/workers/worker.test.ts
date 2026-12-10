import { listDurableObjectIds } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

// Integration tests for the Worker in src/worker.ts (Requirements 1.4, 17.1, 19.1, 19.2 and 19.4).
//
// `exports.default.fetch` calls the Worker's fetch handler directly. It skips the static asset router, so in these
// tests every path reaches the Worker, including `/`. The static asset test fetches through TEST_ASSETS instead, a
// test-only assets binding set in vitest.config.ts that reaches the same asset worker the router uses.

const BASE = "https://ctb.test";
const ID = "3f2a9c1e-7b4d-4e2a-9c1f-0a1b2c3d4e5f";

// The Worker's own response bodies. The Plan_Agent never answers with these.
const BAD_REQUEST = "Bad request";
const FORBIDDEN = "Forbidden";
const NOT_FOUND = "Not found";

/** REQ_IP_LIMITER in wrangler.jsonc: 120 requests per 60 seconds. */
const REQ_LIMIT = 120;
const REQ_PERIOD_MS = 60_000;

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; " +
  "manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";
const PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=()";

type RefusalRecord = { evt: "req_refused"; code: string; status: number };

/**
 * A fresh client address, so each test has its own limiter bucket. 2001:db8::/32 is the documentation range. The
 * Worker sends requests without `CF-Connecting-IP` to one shared "unknown" bucket, so every request here sets it.
 */
function newIp(): string {
  const [a = 0, b = 0] = crypto.getRandomValues(new Uint16Array(2));
  return `2001:db8:${a.toString(16)}:${b.toString(16)}::1`;
}

function send(path: string, opts: { ip?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  return exports.default.fetch(`${BASE}${path}`, {
    headers: { "CF-Connecting-IP": opts.ip ?? newIp(), ...opts.headers },
  });
}

function sendUpgrade(path: string, opts: { ip?: string; origin?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (opts.origin !== undefined) headers.Origin = opts.origin;
  return send(path, { ip: opts.ip, headers });
}

function agentPath(id: string): string {
  return `/agents/plan-agent/${id}`;
}

function expectSafetyHeaders(res: Response, label: string): void {
  expect(res.headers.get("X-Content-Type-Options"), label).toBe("nosniff");
  expect(res.headers.get("Referrer-Policy"), label).toBe("no-referrer");
}

/** Checks a response that came from the Plan_Agent rather than from one of the Worker's refusals. */
async function expectReachedAgent(res: Response, label: string): Promise<void> {
  expect([400, 403, 429], label).not.toContain(res.status);
  // The stub agent's default onRequest answers 404 "Not implemented", so the body tells it apart from the Worker.
  expect(await res.text(), label).not.toBe(NOT_FOUND);
  expectSafetyHeaders(res, label);
}

function closeSocket(res: Response): void {
  const socket = res.webSocket;
  socket?.accept();
  socket?.close(1000, "done");
}

async function planAgentIds(): Promise<string[]> {
  return (await listDurableObjectIds(env.PlanAgent)).map((id) => id.toString());
}

function planAgentIdFor(visitorId: string): string {
  return env.PlanAgent.idFromName(visitorId).toString();
}

/** Runs `fn` with `console.log` captured and silenced, and returns the lines it wrote. */
async function captureLogs(fn: () => Promise<void>): Promise<string[]> {
  const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await fn();
    return spy.mock.calls.map((args) => args.map(String).join(" "));
  } finally {
    spy.mockRestore();
  }
}

/** The parsed `req_refused` lines. Comparing them whole shows they carry no URL, IP or id. */
function refusals(lines: string[]): unknown[] {
  return lines.filter((line) => line.includes('"req_refused"')).map((line) => JSON.parse(line) as unknown);
}

function refusal(code: string, status: number): RefusalRecord {
  return { evt: "req_refused", code, status };
}

/**
 * Miniflare's limiter counts in 60-second windows aligned to the clock. If less than 10 seconds of the current
 * window are left, this waits for the next one, so a count can't reset partway through a test.
 */
async function waitForFreshWindow(): Promise<void> {
  const left = REQ_PERIOD_MS - (Date.now() % REQ_PERIOD_MS);
  if (left < 10_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
}

describe("Visitor_Id check", () => {
  const BAD_IDS: ReadonlyArray<readonly [label: string, id: string]> = [
    ["uppercase", ID.toUpperCase()],
    ["version 1", "3f2a9c1e-7b4d-1e2a-9c1f-0a1b2c3d4e5f"],
    ["version 5", "3f2a9c1e-7b4d-5e2a-9c1f-0a1b2c3d4e5f"],
    ["variant 7", "3f2a9c1e-7b4d-4e2a-7c1f-0a1b2c3d4e5f"],
    ["variant c", "3f2a9c1e-7b4d-4e2a-cc1f-0a1b2c3d4e5f"],
    ["one character short", ID.slice(0, -1)],
    ["one character long", `${ID}0`],
    ["no dashes", ID.replaceAll("-", "")],
    ["non-hex character", "3f2a9c1e-7b4d-4e2a-9c1f-0a1b2c3d4e5g"],
    ["file extension", `${ID}.json`],
    ["encoded slash", `${ID}%2Fsub`],
    ["encoded leading space", `%20${ID}`],
    ["braces", `%7B${ID}%7D`],
    ["urn prefix", `urn:uuid:${ID}`],
    ["empty", ""],
  ];

  it("answers 400 with its own body for malformed ids and creates no Plan_Agent", async () => {
    const before = await planAgentIds();
    const ip = newIp();
    const lines = await captureLogs(async () => {
      for (const [label, id] of BAD_IDS) {
        const res = await send(agentPath(id), { ip });
        expect(res.status, label).toBe(400);
        expect(await res.text(), label).toBe(BAD_REQUEST);
        expectSafetyHeaders(res, label);
      }
      const upgrade = await sendUpgrade(agentPath(ID.toUpperCase()), { ip, origin: BASE });
      expect(upgrade.status).toBe(400);
      expect(upgrade.webSocket).toBeNull();
    });

    expect(await planAgentIds()).toEqual(before);
    expect(refusals(lines)).toEqual(Array.from({ length: BAD_IDS.length + 1 }, () => refusal("bad_id", 400)));
    expect(lines.join("\n")).not.toContain(ip);
  });
});

describe("Paths", () => {
  it("answers 404 with its own body for every other path and reaches no Durable Object", async () => {
    const id = crypto.randomUUID();
    const paths = [
      "/agents/budget/global",
      "/agents/budget-counter/global",
      "/agents/review-workflow/x",
      `${agentPath(id)}/sub/x/y`,
      `${agentPath(id)}/`,
      `${agentPath(id)}/callback`,
      `/agents/unknown-agent/${id}`,
      `/agents/PlanAgent/${id}`,
      "/agents",
      "/agents/",
      "/missing.txt",
    ];
    const ip = newIp();
    const lines = await captureLogs(async () => {
      for (const path of paths) {
        const res = await send(path, { ip });
        expect(res.status, path).toBe(404);
        expect(await res.text(), path).toBe(NOT_FOUND);
        expectSafetyHeaders(res, path);
      }
    });

    expect(await planAgentIds()).not.toContain(planAgentIdFor(id));
    const budgetIds = (await listDurableObjectIds(env.BUDGET)).map((budgetId) => budgetId.toString());
    expect(budgetIds).not.toContain(env.BUDGET.idFromName("global").toString());
    expect(refusals(lines)).toEqual(paths.map(() => refusal("not_found", 404)));
    expect(lines.join("\n")).not.toContain(ip);
  });

  it("passes a valid Visitor_Id to the Plan_Agent named by it", async () => {
    const id = crypto.randomUUID();
    expect(await planAgentIds()).not.toContain(planAgentIdFor(id));

    const lines = await captureLogs(async () => {
      await expectReachedAgent(await send(agentPath(id)), "valid id");
    });

    expect(await planAgentIds()).toContain(planAgentIdFor(id));
    expect(refusals(lines)).toEqual([]);
  });
});

describe("Origin check", () => {
  const FOREIGN_ORIGINS = [
    "https://evil.example",
    "http://ctb.test",
    "https://ctb.test:8443",
    "https://ctb.test.evil.example",
    "null",
  ];

  it("refuses a WebSocket upgrade or request from a foreign Origin, or Origin: null, with 403", async () => {
    const id = crypto.randomUUID();
    const ip = newIp();
    const lines = await captureLogs(async () => {
      for (const origin of FOREIGN_ORIGINS) {
        const res = await sendUpgrade(`${agentPath(id)}?_pk=x`, { ip, origin });
        expect(res.status, origin).toBe(403);
        expect(res.webSocket, origin).toBeNull();
        expect(await res.text(), origin).toBe(FORBIDDEN);
        expectSafetyHeaders(res, origin);
      }
      const plain = await send(agentPath(id), { ip, headers: { Origin: "https://evil.example" } });
      expect(plain.status).toBe(403);
      expect(await plain.text()).toBe(FORBIDDEN);
      expectSafetyHeaders(plain, "plain request");
    });

    expect(await planAgentIds()).not.toContain(planAgentIdFor(id));
    expect(refusals(lines)).toEqual(Array.from({ length: FOREIGN_ORIGINS.length + 1 }, () => refusal("bad_origin", 403)));
    expect(lines.join("\n")).not.toContain(ip);
  });

  it("upgrades a same-origin WebSocket and passes the 101 response through", async () => {
    const res = await sendUpgrade(`${agentPath(crypto.randomUUID())}?_pk=x`, { origin: BASE });
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeTruthy();
    closeSocket(res);
  });

  it("allows a WebSocket upgrade and a request with no Origin", async () => {
    const id = crypto.randomUUID();
    const upgrade = await sendUpgrade(`${agentPath(id)}?_pk=x`);
    expect(upgrade.status).toBe(101);
    expect(upgrade.webSocket).toBeTruthy();
    closeSocket(upgrade);

    await expectReachedAgent(await send(agentPath(id)), "no Origin");
  });
});

describe("Per-IP request limit", () => {
  it("answers 429 with Retry-After: 60 after 120 requests, and refusals by id, path or origin don't count", async () => {
    // Load the Agents SDK first, from another address, so the timed part below runs warm.
    await expectReachedAgent(await send(agentPath(crypto.randomUUID())), "warm-up");
    await waitForFreshWindow();

    // Use 119 of the address's 120 requests through the same binding the Worker uses.
    const ip = newIp();
    for (let i = 1; i < REQ_LIMIT; i++) {
      expect((await env.REQ_IP_LIMITER.limit({ key: ip })).success, `limiter call ${i}`).toBe(true);
    }

    const limitedId = crypto.randomUUID();
    const lines = await captureLogs(async () => {
      // Refused before the limiter, so none of these count.
      expect((await send(agentPath(ID.toUpperCase()), { ip })).status).toBe(400);
      expect((await send("/agents/budget/global", { ip })).status).toBe(404);
      expect((await sendUpgrade(agentPath(ID), { ip, origin: "https://evil.example" })).status).toBe(403);

      // Request 120 is allowed.
      await expectReachedAgent(await send(agentPath(crypto.randomUUID()), { ip }), "request 120");

      // Request 121 is refused, for plain requests and WebSocket upgrades alike.
      const limited = await send(agentPath(limitedId), { ip });
      expect(limited.status).toBe(429);
      expect(limited.headers.get("Retry-After")).toBe("60");
      expect(await limited.text()).toBe("Too many requests. Try again in 60 seconds.");
      expectSafetyHeaders(limited, "429");

      const limitedUpgrade = await sendUpgrade(`${agentPath(limitedId)}?_pk=x`, { ip, origin: BASE });
      expect(limitedUpgrade.status).toBe(429);
      expect(limitedUpgrade.webSocket).toBeNull();
      expect(limitedUpgrade.headers.get("Retry-After")).toBe("60");
      expectSafetyHeaders(limitedUpgrade, "429 upgrade");

      // Another address still has its own allowance.
      await expectReachedAgent(await send(agentPath(limitedId)), "other address");
    });

    expect(refusals(lines)).toEqual([
      refusal("bad_id", 400),
      refusal("not_found", 404),
      refusal("bad_origin", 403),
      refusal("rate_limited", 429),
      refusal("rate_limited", 429),
    ]);
    expect(lines.join("\n")).not.toContain(ip);
  });
});

describe("Static asset headers", () => {
  // The test-only binding from vitest.config.ts. The deployed Worker has no assets binding.
  const assets = (env as unknown as { TEST_ASSETS: Fetcher }).TEST_ASSETS;

  it("serves / and other static files with the headers from public/_headers", async () => {
    for (const path of ["/", "/styles.css"]) {
      const res = await assets.fetch(`${BASE}${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("Content-Security-Policy"), path).toBe(CSP);
      expect(res.headers.get("Permissions-Policy"), path).toBe(PERMISSIONS_POLICY);
      expectSafetyHeaders(res, path);
      await res.body?.cancel();
    }
    const index = await assets.fetch(`${BASE}/`);
    expect(index.headers.get("Content-Type")).toMatch(/^text\/html/);
    expect(await index.text()).toMatch(/^<!doctype html>/i);
  });
});
