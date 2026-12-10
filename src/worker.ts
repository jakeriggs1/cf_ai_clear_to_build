// The Worker runs only for /agents/* (see `run_worker_first` in wrangler.jsonc). Static files are served without it.
//
// This is a placeholder that answers 404 to everything. Task 8.2 adds the Visitor_Id check, the Origin check, the
// per-IP rate limit and the route to the Plan_Agent.

export { PlanAgent } from "./agent/plan-agent";
export { ReviewWorkflow } from "./workflow/review-workflow";
export { BudgetCounter } from "./budget/budget-counter";

export default {
  async fetch(): Promise<Response> {
    return new Response("Not found", {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    });
  },
} satisfies ExportedHandler<Env>;
