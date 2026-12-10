// The Worker entry point (Requirements 1.3, 1.4, 17.1, 19.2, 19.3 and 19.4).
//
// Static files never run this code: `run_worker_first: ["/agents/*"]` in wrangler.jsonc sends only /agents/* here,
// and every other path is served from ./public with the headers in public/_headers. A path that matches no static
// file also falls through to this handler, which answers it with 404.
//
// The one route is the visitor's Plan_Agent, at the URL the Agents SDK builds for it:
//
//   /agents/plan-agent/{visitorId}            WebSocket upgrade from AgentClient (with a `?_pk=...` query) or HTTP
//
// `plan-agent` is the `PlanAgent` binding name in kebab case, which is how `routeAgentRequest` names it. The SDK can
// also route deeper paths into the same Durable Object (`/sub/{class}/{name}` for sub-agents and `/callback` for
// MCP sign-in). The App uses neither, so those paths get 404 here and never reach a Durable Object.
//
// Checks, in order. Each refusal writes one log line with only the reason and the status, never the URL, the IP
// or the id:
//   1. Any other path, including other Durable Object bindings such as `/agents/budget/global`: 404.
//   2. A Visitor_Id that is not a lowercase v4 UUID: 400. No Durable Object is touched.
//   3. An `Origin` header that is not this request's own origin: 403. Browsers always send `Origin` on a WebSocket
//      upgrade, so this blocks cross-site WebSocket hijacking. A request with no `Origin` (Node clients such as the
//      smoke script and the tests) is allowed.
//   4. The per-IP request limit, keyed by `CF-Connecting-IP`: 429 with `Retry-After: 60`.
//   5. `routeAgentRequest` passes the request to the Plan_Agent named by the Visitor_Id.
// Every response except a WebSocket upgrade (status 101) gets `nosniff` and `Referrer-Policy: no-referrer`.

import { routeAgentRequest } from "agents";
import { log, logError } from "./shared/log";
import { isVisitorId } from "./shared/visitor-id";

export { PlanAgent } from "./agent/plan-agent";
export { ReviewWorkflow } from "./workflow/review-workflow";
export { BudgetCounter } from "./budget/budget-counter";

/** The path segments before the Visitor_Id. `plan-agent` is the `PlanAgent` binding in kebab case. */
const AGENT_PREFIX = "agents";
const PLAN_AGENT_SEGMENT = "plan-agent";

/** Seconds a client is told to wait after the per-IP limit refuses a request. Matches the limiter's 60 s period. */
const RETRY_AFTER_SEC = 60;

/** The rate-limit key when `CF-Connecting-IP` is missing (local tools and tests). */
const UNKNOWN_IP_KEY = "unknown";

type RefusalCode = "bad_id" | "bad_origin" | "rate_limited" | "not_found";

type PathMatch = { kind: "plan-agent"; visitorId: string } | { kind: "bad-id" } | { kind: "other" };

/**
 * Reads the path the same way `routeAgentRequest` does: the raw pathname split on "/", with no decoding, so the
 * name checked here is exactly the name the SDK gives the Durable Object.
 */
function matchPath(pathname: string): PathMatch {
  const parts = pathname.split("/");
  // "/agents/plan-agent/{id}" splits into ["", "agents", "plan-agent", "{id}"]. Subpaths, a trailing slash and empty
  // segments all give a different shape.
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== AGENT_PREFIX || parts[2] !== PLAN_AGENT_SEGMENT) {
    return { kind: "other" };
  }
  const id = parts[3] ?? "";
  return isVisitorId(id) ? { kind: "plan-agent", visitorId: id } : { kind: "bad-id" };
}

function textResponse(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", ...headers },
  });
}

function refuse(code: RefusalCode, status: number, body: string, headers?: Record<string, string>): Response {
  log("req_refused", { code, status });
  return textResponse(status, body, headers);
}

/**
 * Adds the two safety headers. A WebSocket upgrade is returned as it is: its headers belong to the handshake, and
 * a 101 response can't be rebuilt with `new Response`. Responses from a Durable Object can have immutable headers,
 * so the others are copied into a new Response first.
 */
function withSecurityHeaders(response: Response): Response {
  if (response.status === 101 || response.webSocket) return response;
  const out = new Response(response.body, response);
  out.headers.set("X-Content-Type-Options", "nosniff");
  out.headers.set("Referrer-Policy", "no-referrer");
  return out;
}

async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  const match = matchPath(url.pathname);
  if (match.kind === "other") return refuse("not_found", 404, "Not found");
  if (match.kind === "bad-id") return refuse("bad_id", 400, "Bad request");

  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== url.origin) return refuse("bad_origin", 403, "Forbidden");

  // The IP is used only as the limiter key. It is never logged or stored.
  const ip = request.headers.get("CF-Connecting-IP") ?? UNKNOWN_IP_KEY;
  const { success } = await env.REQ_IP_LIMITER.limit({ key: ip });
  if (!success) {
    return refuse("rate_limited", 429, `Too many requests. Try again in ${RETRY_AFTER_SEC} seconds.`, {
      "Retry-After": String(RETRY_AFTER_SEC),
    });
  }

  // matchPath has already limited the path to the PlanAgent binding, so the SDK can only route to the Plan_Agent
  // named by this Visitor_Id.
  const routed = await routeAgentRequest(request, env);
  return routed ?? refuse("not_found", 404, "Not found");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return withSecurityHeaders(await handle(request, env));
    } catch (error) {
      // Only the error's type is logged. Its message could carry the URL or other request data.
      logError("worker_error", { code: error instanceof Error ? error.name : "unknown", status: 500 });
      return withSecurityHeaders(textResponse(500, "Internal error"));
    }
  },
} satisfies ExportedHandler<Env>;
