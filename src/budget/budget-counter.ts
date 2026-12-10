import { DurableObject } from "cloudflare:workers";

/**
 * The global daily Neuron budget, kept in one Durable Object named "global".
 *
 * This is a placeholder so the Wrangler config and the tests can load. Task 8.1 adds the reserve and settle RPC
 * methods over the pure ledger in `ledger.ts`.
 */
export class BudgetCounter extends DurableObject<Env> {}
