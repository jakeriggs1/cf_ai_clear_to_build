import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import type { PlanAgent } from "../agent/plan-agent";

/**
 * The weekly review, run as a Workflow that the Plan_Agent starts.
 *
 * This is a placeholder so the Wrangler config and the tests can load. Task 10 adds the steps: snapshot,
 * recalculate, compare, the two drafts, save, the wait for approval and publish.
 */
export class ReviewWorkflow extends AgentWorkflow<PlanAgent> {
  override async run(_event: AgentWorkflowEvent<unknown>, _step: AgentWorkflowStep): Promise<void> {}
}
