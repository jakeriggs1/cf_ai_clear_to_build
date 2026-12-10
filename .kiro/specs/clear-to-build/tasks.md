# Implementation Plan: Clear to Build

## Overview

The App is built in TypeScript in this order:

1. The pure Planning_Engine and its tests.
2. The text and AI layer.
3. The Worker and the BudgetCounter.
4. The Plan_Agent and the Review_Workflow.
5. The Board_UI.
6. The Smoke_Script.
7. Deployment, docs and publishing.

Each test task sits next to the code it tests.

These rules hold after every task (Requirements 23.9 and 25.4):

- Run `npm test` and `npm run typecheck`, then commit with a message that says what the step did.
- Run commands hidden or in the background, and use `C:\Users\riggsy\Tools\MinGit\cmd\git.exe` for git.
- Use no names from Jake's current or past employers anywhere.

## Tasks

- [x] 1. Set up git and the project skeleton
  - [x] 1.1 Install MinGit and start the repository
    - Download the latest 64-bit MinGit zip from the git-for-windows releases page into `C:\Users\riggsy\Tools\MinGit`
      and call git by full path.
    - Check whether this MinGit build includes Git Credential Manager, and note the answer for task 16.3.
    - `git init` in the workspace, set `user.name` to `Jake Riggs` and `user.email` to
      `367138490+jakeriggs1@users.noreply.github.com` for this repository only, and use `main` as the branch name.
    - Write `.gitignore`. It excludes:
      - `node_modules/`, `.wrangler/` and `public/app.js`;
      - `.dev.vars` and `.env*`;
      - everything in `.kiro/` except `.kiro/specs/`.
    - Commit `IDEA.md`, `research/IDEATION.md` and `.kiro/specs/clear-to-build/`.
    - _Requirements: 19.7, 25.2, 25.3_
  - [x] 1.2 Create the project skeleton and tooling
    - Write `package.json`:
      - runtime dependencies: `agents` and `zod` 4.5 or later;
      - dev dependencies: `wrangler`, `typescript`, `vitest` 4.1 or later, `@cloudflare/vitest-plugin` 1.9.1 or
        later, `fast-check`, `esbuild` and `playwright-core`;
      - scripts: `build:client`, `dev`, `test`, `typecheck`, `deploy`, `smoke` and `screenshot`.
    - Write two strict `tsconfig` files, one for the server and one for the client.
    - Write `wrangler.jsonc` exactly as in the design: AI binding, `PlanAgent` and `BUDGET` Durable Objects with a
      `new_sqlite_classes` migration, the `REVIEW_WORKFLOW` workflow, three `ratelimits`, `vars`, static assets with
      `run_worker_first: ["/agents/*"]`, and `observability` enabled.
    - Write `vitest.config.ts` with a Node `unit` project and a `workers` project that uses `cloudflareTest()`. Set
      `AI_STUB = "1"` only in the workers project.
    - Write `scripts/build-client.mjs` (esbuild, `keepNames`), a stub `src/worker.ts`, and `public/index.html` with
      `styles.css`.
    - Write `public/_headers` with the CSP, `nosniff`, `Referrer-Policy` and `Permissions-Policy` from the design.
    - Run `npm install`, `npm run typecheck`, `npm run build:client` and `npm test` with one placeholder test in each
      project.
    - _Requirements: 19.1, 19.2, 21.6, 22.1, 22.2, 22.4, 22.5, 23.8_
  - [x] 1.3 Write the structured log helper
    - In `src/shared/log.ts`, `log(evt, fields)` writes one JSON line with only the allowlisted keys and cuts `v` to 8
      characters.
    - _Requirements: 22.6_
  - [x] 1.4 Write property test for the log helper
    - **Property 27: Log records contain only allowed fields**
    - **Validates: Requirements 22.6**

- [x] 2. Build the Planning_Engine core
  - [x] 2.1 Write the date helpers
    - In `src/engine/dates.ts`: `toDay`, `toIso`, `addDays`, `daysBetween` and `weekday`. They use UTC day numbers
      only, with no clock, and `toDay` throws on an invalid date.
    - _Requirements: 3.14_
  - [x] 2.2 Write property test for the date helpers
    - **Property 7: Date helpers round trip and agree on weekdays**
    - **Validates: Requirements 3.14, 5.5**
  - [x] 2.3 Write the engine types and likely dates
    - In `src/engine/types.ts`, define the `Plan`, `Lot`, `Receipt`, `CalculatedResult`, `BuildResult`, `BuildView`
      and `PartCoverage` types from the design.
    - In `src/engine/likely.ts`:
      - `likelyDelay` uses the last 8 receipts, returns 0 below 4 receipts, and returns the median rounded up, never
        below 0;
      - `daysLateAtReceipt`.
    - _Requirements: 4.2, 4.3, 4.7_
  - [x] 2.4 Write property test for likely dates
    - **Property 8: Likely dates follow the supplier record**
    - **Validates: Requirements 4.2, 4.3, 4.7**
  - [x] 2.5 Write `calculate(plan, asOf)`
    - In `src/engine/calculate.ts`, build the supply events per partner and part:
      - stock on hand on the as-of date;
      - open lots at `max(asOf, date)`, with past-due lots flagged;
      - promised dates in the promised view and likely dates in the likely view, while transfer lots keep their own
        date.
    - Sort the builds by claim order: first-in-line rank, need date, priority, then id.
    - Walk the cumulative requirement to find each covered date, the covering source and any no-supply part.
    - Derive the earliest start, days late, projected site date and gating part (lowest id on ties).
    - Set the status from the two views.
    - The engine imports nothing outside `src/engine/` and never mutates its input.
    - _Requirements: 3.1, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 3.10, 3.11, 3.12, 3.13, 4.1, 4.4, 4.5, 4.6_
  - [x] 2.6 Write property test for determinism and purity
    - **Property 1: The engine is deterministic and pure**
    - **Validates: Requirements 3.1, 3.2**
  - [x] 2.7 Write property test against a reference model
    - Write a day-by-day reference model in the test file and compare it with the engine on generated plans.
    - **Property 2: The engine matches a reference model**
    - **Validates: Requirements 3.3, 3.4, 3.5, 3.7, 3.8, 3.9**
  - [x] 2.8 Write property test for the derived build fields
    - **Property 3: The derived build fields follow their formulas**
    - **Validates: Requirements 3.10, 3.11**
  - [x] 2.9 Write property test for partner isolation
    - **Property 4: Partners are isolated**
    - **Validates: Requirements 3.6**
  - [x] 2.10 Write property test for past-due lots
    - **Property 5: Past-due lots arrive on the as-of date**
    - **Validates: Requirements 3.12**
  - [x] 2.11 Write property test for supply allocation
    - **Property 6: Allocations never exceed supply**
    - **Validates: Requirements 3.13**
  - [x] 2.12 Write property test for status
    - **Property 9: Status follows the two views**
    - **Validates: Requirements 4.1, 4.4, 4.5, 4.6**
  - [x] 2.13 Write engine example tests
    - Cover a build on time, a late lot, a split lot, no supply, kit days, claim-order ties, the gating-part
      tie-break, an existing first-in-line rank and a past-due lot, each with a small hand-checked plan.
    - _Requirements: 3.8, 3.9, 3.11, 3.12, 23.1_

- [x] 3. Build the sample dataset
  - [x] 3.1 Check the invented names
    - Run a web search for each invented supplier, partner and site name in `IDEA.md`:
      - suppliers: Halvorsen Compute, Marrow Bay Networks, Prismline Optics, Voltridge Power and Kettle Creek Cable &
        Rack;
      - partners: Basalt Integration and Lowmoor Systems;
      - sites: LAX3, ORD2, FRA2 and AMS1, as data center or warehouse names.
    - Replace any name that matches a real company or facility in the same field with a new invented one.
    - Record the result in `research/IDEATION.md`. If a name changes, update `IDEA.md`, the requirements and the
      design.
    - _Requirements: 2.10, 25.5, 25.6_
  - [x] 3.2 Write the Sample_Seeder
    - In `src/sample/sample.ts`, `buildSample(d0)` returns the full plan from `IDEA.md`, with every date set as
      D0 plus its offset. It includes:
      - the partners, the lane and the suppliers with their 8 receipts each;
      - the parts, rack types, BOM lines, builds and stock;
      - the open lots, including PO-4478's partial receipt and PO-4480's date history;
      - the D-7 plan, in which PO-4480 is promised for D+20 and the 40 CBL-DAC are not yet received.
    - It also returns the sample email and the chip texts with their dates filled in.
    - _Requirements: 2.2, 2.3, 2.4, 2.5, 2.10, 9.5, 9.7_
  - [x] 3.3 Write property test for the seeded dates
    - **Property 10: The seeded sample is relative to D0**
    - **Validates: Requirements 2.2**
  - [x] 3.4 Write the pinned tests for the loaded sample
    - Test for D0 = 2026-12-09 and for D0 = 2027-02-27:
      - after load, 7 builds are Clear and RNO-1044 is At risk, with likely PDU-3P coverage on D+36, an earliest
        start of D+38 and 5 days late;
      - the D-7 baseline has all 8 builds Clear;
      - PO-4480 has three dates;
      - Kestrand's likely delay is 9.
    - _Requirements: 2.3, 2.4, 2.5, 4.8, 4.9, 23.1_

- [x] 4. Read and apply changes
  - [x] 4.1 Write the change schemas and validation
    - In `src/ai/schemas.ts`, write `ChangeInput`, `LotRef` and `RouteOutput` in zod, with the JSON Schema produced
      by `z.toJSONSchema`.
    - In `src/engine/validate.ts`:
      - `coerceNumbers`;
      - `resolveLot`, which returns one, none or many;
      - `validateChanges`, which returns each failed check's code: `UNKNOWN_ID`, `AMBIGUOUS_LOT`, `NO_OPEN_LOT`,
        `QTY_NOT_POSITIVE_INT`, `BAD_DATE`, `DATE_OUT_OF_RANGE`, `SPLIT_SUM`, `RECEIVED_OVER_OPEN`, `MISSING_FIELD`
        or `TOO_MANY_CHANGES`.
    - _Requirements: 7.3, 7.4, 7.5, 7.6, 7.7, 7.8, 7.9, 7.10, 7.13, 20.4_
  - [x] 4.2 Write property test for change validation
    - **Property 12: Change validation accepts valid changes and names each failure**
    - **Validates: Requirements 7.3, 7.6, 7.7, 7.8, 7.9, 7.10, 20.4**
  - [x] 4.3 Write property test for number coercion
    - **Property 13: Number coercion round trips**
    - **Validates: Requirements 7.5**
  - [x] 4.4 Write property test for the lot resolver
    - **Property 14: The lot resolver reports ambiguity**
    - **Validates: Requirements 7.13**
  - [x] 4.5 Write `applyChanges` and `applyOption`
    - In `src/engine/apply.ts`, both work on a copy of the plan:
      - a lot date change, and a split into `PO-xxxx.1`, `PO-xxxx.2`, both add date-history events;
      - a quantity change;
      - a receipt moves the quantity to stock, closes the lot at zero and adds a receipt record on a full receipt;
      - a new lot;
      - a build start or rack-count change;
      - a transfer option moves stock and adds a `TR-n` lot;
      - a first-in-line option sets ranks.
    - Any invalid change throws, and the input plan is left as it was.
    - _Requirements: 4.7, 8.6, 8.7, 8.8, 11.13, 11.14_
  - [x] 4.6 Write property test for applying changes
    - **Property 15: Applying changes is atomic and conserves quantities**
    - **Validates: Requirements 8.6, 8.7, 8.8, 11.13**
  - [x] 4.7 Write the pinned tests for the sample updates
    - After the sample email's split:
      - VNL-2071 is Short 9 days late, VNL-2072 Short 6 days late and VNL-2073 Short 2 days late;
      - all three start on D+18 at the earliest, gated by OPT-SR8, with projected site dates of D+28;
      - VNL-2074 is Clear and the Reno builds are unchanged.
    - After "PO-4480 now arrives D+34", RNO-1044 is Short.
    - The expected split change from the sample email passes `validateChanges`.
    - _Requirements: 7.14, 8.12, 8.13, 9.9, 23.1_

- [x] 5. Calculate fix options, what changed and review asks
  - [x] 5.1 Write the diff
    - In `src/engine/diff.ts`:
      - `headline(buildResult)` uses the likely view for At risk and the promised view otherwise;
      - `diff(before, after)` compares status, days late and gating part.
    - _Requirements: 12.5, 13.6_
  - [x] 5.2 Write property test for the diff
    - **Property 23: The diff lists exactly the builds that changed**
    - **Validates: Requirements 12.5, 13.6**
  - [x] 5.3 Write `fixOptions`
    - In `src/engine/options.ts`, calculate the candidates:
      - a first-in-line candidate that jumps only the lower-priority builds;
      - a transfer of the shortfall from each partner with a lane and enough stock.
    - Recalculate each candidate once.
    - Drop a candidate that makes a build at the sending partner later in either view, or that doesn't reduce the
      selected build's promised days late.
    - Record each candidate's effects and rank the candidates by the design's ranking key.
    - Return a reason when nothing is found.
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7, 11.8, 11.10_
  - [x] 5.4 Write property test for the first-in-line option
    - **Property 19: First in line is offered exactly when a lower-priority build is ahead**
    - **Validates: Requirements 11.2**
  - [x] 5.5 Write property test for transfer options
    - **Property 20: Transfers ship the shortfall and harm nobody at the sender**
    - **Validates: Requirements 11.3, 11.4, 11.5, 11.7**
  - [x] 5.6 Write property test for option effects
    - **Property 21: An option's effects equal a recalculation**
    - **Validates: Requirements 11.6**
  - [x] 5.7 Write property test for option ranking
    - **Property 22: Options are ranked by the ranking key**
    - **Validates: Requirements 11.8**
  - [x] 5.8 Write the review asks
    - In `src/engine/asks.ts`, `reviewAsks` returns:
      - a confirm-dates ask for each supplier lot whose date changed since the baseline and that covers the gating
        part of a build that is not Clear;
      - a ship ask for each transfer decision since the baseline.
    - _Requirements: 13.7, 13.8_
  - [x] 5.9 Write property test for review asks
    - **Property 24: Review asks match the rule**
    - **Validates: Requirements 13.7, 13.8**
  - [x] 5.10 Write the pinned tests for options, the since-review panel and the review
    - The options for VNL-2072, in order:
      1. Ship 56 OPT-SR8 from Reno, arriving D+8. VNL-2072 ends 0 days late, VNL-2071 1 and VNL-2073 2, with no
         Reno build later.
      2. First in line for OPT-SR8 in Venlo. VNL-2072 ends 0 days late and the others are unchanged.
    - After option 1: VNL-2072 is Clear, VNL-2071 Short 1 day late with projected site date D+20, VNL-2073 Short 2
      days late, and RNO-1044 At risk.
    - The since-review content after load shows RNO-1044 moving from Clear to At risk, and PO-4480 moving from D+20
      to D+27 on D-3 as its third date.
    - The demo review's changes and asks:
      - Prismline Optics to confirm PO-4471;
      - Kestrand Power to confirm PO-4480;
      - Basalt Integration to ship 56.
    - A plan with no possible fix returns the no-fix reason.
    - A timing test checks that the median over 50 runs of the sample plus all options is under 5 ms.
    - _Requirements: 11.10, 11.16, 11.17, 12.3, 12.4, 13.17, 22.8, 23.1_

- [x] 6. Checkpoint: the engine is complete
  - Run the whole unit project. All examples, pinned results and properties 1 to 15 and 19 to 24 must pass, at 100
    or more runs each. Commit. Ask Jake only if a pinned result in `IDEA.md` can't be reproduced.

- [x] 7. Build the text and AI layer
  - [x] 7.1 Write formatting and templates
    - `src/text/format.ts` formats dates as weekday, month and day in UTC, and formats quantities.
    - `src/text/templates.ts` writes the plain-words lines of the change card, the explanations for a change, the
      options and a fix, the review draft, the model-unavailable and rate-limit notices, and the no-fix message.
    - Add unit tests on the sample.
    - _Requirements: 5.5, 8.1, 10.4, 10.5, 16.2, 21.2_
  - [x] 7.2 Write the facts builders and the Fact_Checker
    - `src/ai/facts.ts` builds the facts for a change, the options, an answer and the review from engine output. The
      change facts include the 40 optics on hand and the 112 needed for the sample.
    - `src/ai/fact-check.ts`:
      - removes known ids and letter-joined tokens;
      - finds dates in each supported format and numbers;
      - returns the values that don't match.
    - _Requirements: 10.1, 10.2_
  - [x] 7.3 Write property test for the Fact_Checker
    - **Property 18: The Fact_Checker accepts facts and catches anything else**
    - **Validates: Requirements 10.2**
  - [x] 7.4 Write the prompts and prompt builders
    - `src/ai/prompts.ts` holds `ROUTE_SYSTEM`, `ROUTE_USER`, `ROUTE_RETRY`, `ANSWER_SYSTEM`, `ANSWER_USER`,
      `EXPLAIN_SYSTEM` with its kind lines, `REVIEW_SYSTEM` and `REVIEW_RETRY`, as in the design.
    - The builders:
      - put user text only in the user message, between `<<<` and `>>>`;
      - bound the answer context to 6 messages of 600 characters and under 6,000 estimated tokens;
      - filter lookup ids into known ids and `not_in_plan`.
    - _Requirements: 9.2, 9.3, 9.4, 9.8, 20.1_
  - [x] 7.5 Write property test for the lookup filter
    - **Property 16: Lookup ids are filtered against the plan**
    - **Validates: Requirements 9.3**
  - [x] 7.6 Write property test for the answer prompt bound
    - **Property 17: The answer prompt is bounded**
    - **Validates: Requirements 9.8**
  - [x] 7.7 Write the AI_Client and its stub runner
    - In `src/ai/client.ts`:
      - `runJson` sends `response_format` with the JSON Schema and accepts a string or an object in `response`;
      - `runStream` parses server-sent events and drops only an exact repeated raw line;
      - every call has `max_tokens`;
      - timeouts are 25 s for JSON calls, and 10 s to the first token and 45 s in total for streams;
      - the daily-allocation error maps to `quota`, and other failures to `timeout` or `error`;
      - each call reserves and settles both ledgers, turns `usage` into Neurons, and writes a call record with no
        text.
    - Write a deterministic stub runner, used when `AI_STUB = "1"`, with scripted replies for the tests and for the
      local demo.
    - Add unit tests for each of these behaviors.
    - _Requirements: 7.2, 16.4, 16.5, 17.7, 18.1, 21.1, 22.1_
  - [x] 7.8 Write the budget ledger
    - In `src/budget/ledger.ts`, pure `reserve` and `settle` functions keyed by UTC day, refusing when committed
      plus reserved plus the estimate would exceed the budget.
    - _Requirements: 18.1, 18.2, 18.3, 18.5_
  - [x] 7.9 Write property test for the budget ledger
    - **Property 25: The budget ledger never overspends**
    - **Validates: Requirements 18.1, 18.2, 18.3, 18.5**

- [x] 8. Build the Worker and the BudgetCounter
  - [x] 8.1 Write the BudgetCounter Durable Object
    - In `src/budget/budget-counter.ts`, a SQLite Durable Object with `reserve` and `settle` RPC methods over the
      ledger, with the global budget from `GLOBAL_DAILY_NEURONS` (8,000).
    - _Requirements: 18.2, 18.4, 18.5_
  - [x] 8.2 Write the Worker fetch handler
    - In `src/worker.ts`, handle only `/agents/plan-agent/{id}` and return 404 for anything else under `/agents/`:
      - check the v4 UUID and return 400 if it fails;
      - check `Origin` and return 403 if it differs;
      - apply `REQ_IP_LIMITER` by `CF-Connecting-IP` and return 429 with `Retry-After` when it refuses;
      - call `routeAgentRequest`;
      - add `nosniff` and `Referrer-Policy` to responses that aren't upgrades.
    - Export `PlanAgent`, `ReviewWorkflow` and `BudgetCounter`.
    - _Requirements: 1.3, 1.4, 17.1, 19.2, 19.3, 19.4_
  - [x] 8.3 Write property test for the Visitor_Id validator
    - **Property 11: Visitor ids are validated exactly**
    - **Validates: Requirements 1.4**
  - [x] 8.4 Write the Worker integration tests
    - In the workers project, check:
      - 400 for bad ids and 404 for other agent paths, including the BudgetCounter;
      - 403 for a foreign `Origin`;
      - 429 when the stubbed limiter refuses;
      - the CSP, `nosniff` and `Referrer-Policy` headers on `/`.
    - _Requirements: 1.4, 17.1, 19.1, 19.2, 19.4_

- [x] 9. Build the Plan_Agent
  - [x] 9.1 Write the storage layer
    - In `src/agent/store.ts`:
      - create the tables from the design;
      - read the `Plan` from SQLite and write a changed plan back inside `transactionSync`;
      - query the history: date events, changes and decisions since a date, and the baseline review;
      - trim the chat to 200 messages and the call log to 50 records.
    - _Requirements: 8.2, 8.6, 12.1, 13.16, 15.3_
  - [x] 9.2 Write the PlanAgent core and view models
    - In `src/agent/plan-agent.ts`:
      - `initialState`, with `validateStateChange` refusing any write from a client;
      - `onStart` creates the tables;
      - `onConnect` keeps the hashed IP prefix on the connection;
      - `refresh()` calculates, diffs against the baseline, builds the views and calls `setState`;
      - the callables `loadSample` (with a replace flag), `reset` (which keeps `ai_usage`, terminates an active
        review and marks it discarded), `selectBuild`, `getChat` and `getUsage`.
    - In `src/agent/view.ts`, build the board rows (both views when they differ, and "No supply"), the build detail
      (date history with a count, supplier record, past-due labels), the since-review panel and the memory panel.
    - _Requirements: 1.5, 2.1, 2.2, 2.6, 2.7, 2.8, 2.9, 5.1, 5.2, 5.3, 5.6, 6.1, 6.2, 6.3, 6.4, 6.5, 12.1, 12.2, 12.3, 15.1, 15.2, 17.8_
  - [x] 9.3 Write the core Plan_Agent integration tests
    - Check:
      - two Visitor_Ids are isolated;
      - Load sample fills the board;
      - Reset empties every plan table but keeps `ai_usage`;
      - a client `setState` is refused;
      - two connected clients get the same update;
      - no table holds an IP address after a session.
    - _Requirements: 1.5, 2.7, 2.9, 15.1, 15.2, 17.8, 23.5_
  - [x] 9.4 Write the update path of the chat pipeline
    - In `src/agent/chat.ts`, `sendMessage` does this, in order:
      1. Applies the 4,000-character cap, both turn limiters and a budget reservation.
      2. Stores the message and discards a pending card.
      3. Routes and extracts with the model, coerces the numbers, and checks the schema and the plan, retrying once
         with the errors.
      4. If a lot is ambiguous, asks which one is meant. Otherwise creates a card, with the failed checks shown and
         Apply disabled when the second answer also failed.
    - The callables `editCard` (re-checks the change), `applyCard` (one transaction, then refresh, then the
      what-changed list), `discardCard` and `manualCard`.
    - _Requirements: 7.1, 7.2, 7.11, 7.12, 7.13, 7.15, 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.9, 8.10, 16.3, 17.2, 17.3, 17.4, 17.6, 20.3_
  - [x] 9.5 Write the question and explanation paths
    - For a question: filter the lookup ids, build the answer facts, stream with `chat-delta` broadcasts, fact-check
      the full text, and store the message with `unverifiedNumbers` when the check fails.
    - `streamExplanation` for a change, the options and a fix replaces the text with the template and sets
      `replaced` when the check fails.
    - The `other` kind gets a template reply.
    - When the model is unavailable, set `state.ai` and post the notice.
    - _Requirements: 9.1, 9.2, 10.1, 10.5, 10.6, 11.11, 16.1, 16.2, 20.2, 21.1_
  - [x] 9.6 Write the chat integration tests
    - With the stub runner, check:
      - the sample email produces a card with the split;
      - invalid JSON then valid JSON makes two calls, with the errors in the second;
      - two invalid answers produce a card with the checks and Apply disabled;
      - an ambiguous lot produces a question and no card;
      - apply, edit and discard;
      - the injection text changes nothing;
      - a question writes nothing;
      - a failed fact check replaces an explanation and marks an answer;
      - with the runner throwing, the board and options still show, along with the notice and the manual card;
      - the turn limits refuse without a model call;
      - 4,000 characters are accepted and 4,001 refused.
    - _Requirements: 7.11, 7.12, 7.13, 7.15, 8.3, 8.5, 8.9, 9.2, 10.5, 10.6, 16.1, 16.2, 16.3, 17.2, 17.3, 17.4, 17.6, 20.2, 20.3_
  - [x] 9.7 Write fix options and decisions in the agent
    - Selecting a Short build stores its options in the state and streams the options explanation once per option
      set.
    - `applyOption` re-checks the option against the current plan, applies it in one transaction, records a
      decision with its details and time, refreshes, and streams the fix explanation.
    - _Requirements: 11.1, 11.9, 11.11, 11.12, 11.13, 11.14, 11.15_
  - [x] 9.8 Write the fix option integration tests
    - After the sample email, selecting VNL-2072 shows the two options in order. Applying the first records a
      decision, adds the transfer lot, and gives the board from `IDEA.md`.
    - _Requirements: 11.15, 11.16, 11.17_
  - [x] 9.9 Write activity tracking, the schedule and idle cleanup
    - Each callable updates `last_activity_at`.
    - `setSchedule` starts or cancels a 7-day `scheduleEvery` that calls `scheduledReview`. The schedule is off by
      default.
    - `idleCheck` runs 30 days after the latest activity and either reschedules itself or calls `destroy()`.
    - _Requirements: 14.1, 14.2, 14.4, 14.5_
  - [x] 9.10 Write the schedule and cleanup integration tests
    - Check that the schedule is off by default, that turning it on creates the interval, and that `idleCheck` with
      activity older than 30 days deletes all data while newer activity reschedules it.
    - _Requirements: 14.1, 14.2, 14.4, 14.5_

- [x] 10. Build the Review_Workflow
  - [x] 10.1 Write the workflow and the agent's review methods
    - In `src/workflow/review-workflow.ts`, the steps run in order:
      1. `snapshot`
      2. `recalculate`
      3. `compare`
      4. `draft-1`, which is template-only when the run is scheduled and the visitor has been idle for 7 days
      5. `draft-2`, only when `draft-1` failed, falling back to the template
      6. `save-draft`
      7. `waitForApproval`, with a 7-day timeout
      8. `publish`
    - Rejection, timeout and failure each record their own status.
    - After each step, call `reportProgress`.
    - The agent's side:
      - `runReview` allows one active review;
      - `approveReview` passes `finalText` as metadata, and `rejectReview`;
      - the RPC methods `reviewSnapshot`, `reserveAi`, `settleAi`, `saveReviewDraft`, `publishReview`, `markReview`
        and `isActiveWithin`;
      - `onWorkflowProgress` and `onWorkflowError` map to the step states;
      - `scheduledReview`.
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7, 13.8, 13.9, 13.10, 13.11, 13.12, 13.13, 13.14, 13.15, 13.16, 14.3, 22.3_
  - [x] 10.2 Write the Review_Workflow integration tests
    - Use `introspectWorkflowInstance` to check:
      - the step order and the progress states (queued, running, done, waiting);
      - `draft-1` failing and `draft-2` passing;
      - both drafts failing, which gives the template;
      - approve publishing the review and setting the new baseline;
      - reject keeping the baseline;
      - the approval timeout marking the review expired;
      - a forced step error marking it failed;
      - a second `runReview` returning the active review;
      - an idle scheduled run making no model call.
    - _Requirements: 10.3, 10.4, 13.2, 13.4, 13.5, 13.10, 13.12, 13.13, 13.14, 13.15, 14.3, 23.4_

- [x] 11. Checkpoint: the server is complete
  - Run both test projects and the typecheck, and commit. All unit, property and integration tests must pass.

- [x] 12. Build the Board_UI
  - [x] 12.1 Write the Visitor_Id helper
    - `client/visitor.ts` reuses a stored valid id or creates one with `crypto.randomUUID()`. Unit test it with a
      fake `localStorage`.
    - _Requirements: 1.1, 1.2_
  - [x] 12.2 Write the safe markdown tokenizer
    - `client/markdown.ts` turns text into paragraph, list and item tokens only, and a renderer builds them with
      `createElement` and `textContent`.
    - _Requirements: 19.5_
  - [x] 12.3 Write property test for the tokenizer
    - **Property 26: Rendered text can't become HTML**
    - **Validates: Requirements 19.5**
  - [x] 12.4 Write the shell, the board and the build detail
    - In `client/main.ts`, connect with `AgentClient` and re-render the screen from `ClientState`.
    - The header holds the as-of date, Load sample (with a confirm when a plan exists), Reset (with a confirm), Run
      weekly review and the weekly schedule switch.
    - The board shows status pills with text, the legend, a definition for each term on hover and focus, and both
      views when they differ.
    - The page also has the since-review panel, the build detail with the date history and past-due labels, and the
      fix options with a confirm dialog.
    - It shows the reconnecting banner when the socket closes and the empty-state message when there is no plan.
    - _Requirements: 2.1, 2.6, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 6.1, 6.2, 6.3, 6.4, 6.5, 11.9, 11.10, 11.12, 12.2, 15.4_
  - [x] 12.5 Write the chat panel
    - The chat log streams deltas and handles `chat-final` and `chat-replaced`.
    - The change card has Apply, Edit (a field form) and Discard, plus the checks.
    - Below the box sit the suggestion chips and the Paste sample email button.
    - The box has a 0/4,000 counter and blocks sending over the cap.
    - The panel shows a note on unverified answers, the model-unavailable and rate-limit notices, and the thinking
      state.
    - _Requirements: 8.1, 8.4, 9.5, 9.6, 9.7, 10.5, 10.6, 16.2, 17.5, 21.1, 21.2_
  - [x] 12.6 Write the review panel, the memory panel and the layout
    - The review panel shows the steps with their status labels, an editable draft, Approve, Reject and Run again.
    - The memory panel shows the last review, the supplier records, the decisions and the change log with its
      source text.
    - The footer holds the privacy note.
    - `styles.css` uses two columns from 960 px and one column below, scrolls the board inside its container, shows
      a visible focus outline, keeps 4.5:1 contrast, and uses no external fonts.
    - The page uses `aria-live` regions and a native `<dialog>`.
    - _Requirements: 1.7, 12.1, 13.5, 13.11, 13.14, 21.2, 21.3, 21.4, 21.5_
  - [x] 12.7 Run the App locally
    - Run `npm run build:client` and `npx wrangler dev` as a background process, with `AI_STUB=1` in `.dev.vars`.
    - Walk the demo in a browser, fix any problems, then stop the process.
    - _Requirements: 15.3, 21.1, 21.2_

- [x] 13. Write the Smoke_Script
  - [x] 13.1 Write and run the smoke script locally
    - `scripts/smoke.ts --url <base>` creates a fresh Visitor_Id and runs every step of the demo with checks:
      1. Load sample and check the board.
      2. Send the email and check the card.
      3. Apply and check the three Short builds.
      4. Select VNL-2072 and check the two options.
      5. Apply option 1 and check the board.
      6. Run the review, wait, check the changes and asks, and approve.
      7. Check that the review is published.
      8. Reconnect and check that everything persisted.
      9. Send the injection text and check that nothing changed.
      10. Reset and check the empty state.
    - It also checks the headers on `/`.
    - It prints, per model step, whether a model response arrived and the Neurons from `getUsage()`.
    - It exits non-zero on any failure.
    - Run it against `wrangler dev` with the stub.
    - _Requirements: 23.6, 23.7, 28.1, 28.2, 28.3_

- [x] 14. Checkpoint: the local demo works end to end
  - All tests pass, the typecheck is clean, the local smoke run passes, and everything is committed.

- [x] 15. Deploy and verify live
  - [x] 15.1 Deploy for the first time
    - Jake runs `npx wrangler login` and signs in himself.
    - Confirm that the rate limiting bindings are accepted on the Free plan. If they aren't, switch the per-minute
      limits to a Durable Object counter and say so in the design.
    - With Jake's go, run `npm run deploy` and record the `workers.dev` URL.
    - _Requirements: 24.1, 24.2, 24.3_
  - [x] 15.2 Run the live smoke and measure
    - Run `node scripts/smoke.ts --url <live>` until it passes with real Llama 3.3 responses. Later fixes redeploy
      without asking again.
    - Record the Neurons per call kind and per typical turn.
    - Check the CPU time per request in Workers Logs against the 10 ms limit.
    - Check that the live browser connects under the CSP.
    - _Requirements: 7.14, 9.1, 13.17, 22.7, 24.4, 28.1_
  - [x] 15.3 Capture screenshots and check accessibility
    - `scripts/screenshot.ts` uses `playwright-core` with `channel: "msedge"` and the live URL:
      - it saves `docs/screenshot.png` after demo step 4;
      - it takes a 375 px capture to check the one-column layout with no sideways scroll;
      - it walks the page with Tab and saves the accessibility snapshot to check the focus order and names.
    - Fix and redeploy if needed.
    - _Requirements: 21.3, 21.4, 21.5, 26.1_

- [ ] 16. Write the docs and publish
  - [ ] 16.1 Write the README
    - The README covers, in order:
      1. The name, the pitch, the live link and the screenshot.
      2. "Try it in two minutes".
      3. The problem, with each term defined.
      4. A Mermaid architecture diagram and a table from each component to its file, with links.
      5. The run, test and deploy commands for PowerShell and for macOS or Linux.
      6. The design decisions, including Workers static assets versus Pages, Wrangler versus `cf`, the known
         simplifications, the limits and the next steps.
      7. The cost and limits, with the measured Neurons and every rate limit and budget.
      8. What is stored and for how long.
      9. The closing note.
    - Link to `src/ai/prompts.ts` as the place the runtime prompts live.
    - Plain words, no hype words and no emoji.
    - _Requirements: 26.1, 26.2, 26.3, 26.4, 26.5, 26.6, 26.7, 26.8, 26.9, 26.10, 27.2_
  - [x] 16.2 Add the license and check the runtime prompts
    - Add an MIT `LICENSE` with Jake Riggs as the holder.
    - Check that every system prompt and template the App sends is in `src/ai/prompts.ts`.
    - _Requirements: 25.2, 27.1_
  - [ ] 16.3 Publish the repository
    - Jake creates the empty public repository `cf_ai_clear_to_build` on github.com, with no README, license or
      `.gitignore`.
    - Scan the tree for secrets and for employer names.
    - Confirm that only the spec documents are tracked from `.kiro/`.
    - Build the branch `publish` from `main` with `PROMPTS.md` and `.kiro/specs/clear-to-build/tasks.meta.json` left
      out of every commit, so no prompt history or chat history is published. `main` stays as it is.
    - With Jake's go, add `origin` and push `publish` as `main`. The sign-in goes through Git Credential Manager, or
      Jake pastes a fine-grained token into the prompt himself. A token never goes into chat, a file or the remote URL.
    - Open the repository in a logged-out browser and confirm the README renders.
    - _Requirements: 19.6, 25.1, 25.2, 25.5, 25.7, 25.8, 25.9, 25.10_
  - [ ] 16.4 Write the hand-back note
    - Write `C:\Users\riggsy\Resume\Job Search\Cloudflare AI App\03 - Build result.md` with:
      - the live URL and the repo URL;
      - the final commit hash;
      - the test results;
      - the measured Neurons per turn;
      - anything left undone.
    - _Requirements: 29.1_

## Notes

- Each property test uses `fast-check` with at least 100 runs and is tagged
  `Feature: clear-to-build, Property N: <title>`.
- The pinned results in tasks 3.4, 4.7 and 5.10 come straight from the expected results table in `IDEA.md`. If one
  can't be reproduced, stop and report it rather than change the expectation.
- The integration tests never call Workers AI. The live smoke run in task 15.2 is the only place the real model is
  checked.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2"] },
    { "id": 2, "tasks": ["1.3", "2.1", "3.1"] },
    { "id": 3, "tasks": ["1.4", "2.2", "2.3"] },
    { "id": 4, "tasks": ["2.4", "2.5"] },
    { "id": 5, "tasks": ["2.6", "2.7", "2.8", "2.9", "2.10", "2.11", "2.12", "2.13", "3.2"] },
    { "id": 6, "tasks": ["3.3", "3.4", "4.1", "5.1"] },
    { "id": 7, "tasks": ["4.2", "4.3", "4.4", "4.5", "5.2"] },
    { "id": 8, "tasks": ["4.6", "4.7", "5.3", "5.8"] },
    { "id": 9, "tasks": ["5.4", "5.5", "5.6", "5.7", "5.9", "5.10"] },
    { "id": 10, "tasks": ["6"] },
    { "id": 11, "tasks": ["7.1", "7.8"] },
    { "id": 12, "tasks": ["7.2", "7.9"] },
    { "id": 13, "tasks": ["7.3", "7.4"] },
    { "id": 14, "tasks": ["7.5", "7.6", "7.7"] },
    { "id": 15, "tasks": ["8.1", "8.2"] },
    { "id": 16, "tasks": ["8.3", "8.4", "9.1"] },
    { "id": 17, "tasks": ["9.2"] },
    { "id": 18, "tasks": ["9.3", "9.4"] },
    { "id": 19, "tasks": ["9.5"] },
    { "id": 20, "tasks": ["9.6", "9.7"] },
    { "id": 21, "tasks": ["9.8", "9.9"] },
    { "id": 22, "tasks": ["9.10", "10.1"] },
    { "id": 23, "tasks": ["10.2"] },
    { "id": 24, "tasks": ["11"] },
    { "id": 25, "tasks": ["12.1", "12.2"] },
    { "id": 26, "tasks": ["12.3", "12.4"] },
    { "id": 27, "tasks": ["12.5"] },
    { "id": 28, "tasks": ["12.6"] },
    { "id": 29, "tasks": ["12.7"] },
    { "id": 30, "tasks": ["13.1"] },
    { "id": 31, "tasks": ["14"] },
    { "id": 32, "tasks": ["15.1"] },
    { "id": 33, "tasks": ["15.2"] },
    { "id": 34, "tasks": ["15.3", "16.2"] },
    { "id": 35, "tasks": ["16.1"] },
    { "id": 36, "tasks": ["16.3"] },
    { "id": 37, "tasks": ["16.4"] }
  ]
}
```
