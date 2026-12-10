# Ideation: research, candidates and scores

Part 1 of the build (see `PROMPTS.md`). Research done on 2026-12-09. The chosen idea is written up in `IDEA.md`.

## 1. The job, in plain words

Cloudflare's Hardware Integration Operations team turns server and network hardware into finished data center racks.
Two build levels matter:

- **L10**: one server or switch, built and tested by a manufacturer.
- **L11**: a complete rack (frame, servers, switches, power distribution units or PDUs, cables), built and tested by an
  integration partner and shipped ready to plug in.

The Senior Supply Chain Program Manager, Rack Integration (Greenhouse job 8214726) owns the planning link between
capacity demand, L10 supply and L11 builds. The posting lists:

- weekly supply allocation reporting, shortage reviews and material-readiness checks for upcoming rack builds;
- allocation options and trade-offs for Capacity Planning, including shipping hardware direct versus integrating full
  racks;
- quarterly and annual capacity forecasts turned into build requirements for L11 partners;
- CapEx (capital spending) commitments tracked against integration and deployment plans;
- business reviews with partners on capacity, delivery, cost and quality;
- new L11 suppliers and build locations; supply risk (bottlenecks, logistics, tariffs, regional concentration);
- NPI (new product introduction) build readiness, supplier quality trends, Oracle ERP processes and executive reporting.

The required qualifications sum it up: "connecting demand forecasts, material readiness, supplier capacity, and
manufacturing schedules."

The sister role, Rack Integration Operations Engineer (job 8267826), shows the manual work the team wants automated:

- BOM review before release to partners (a BOM, or bill of materials, is the parts list for one rack), looking for part
  substitutions, spec mismatches and build blockers;
- design change requests and partner build tracking;
- vendor scorecards;
- "light, AI-enabled automations" for BOM reviews, reporting and partner tracking.

Both postings open with the same culture paragraph: Cloudflare wants people who "spot a 'normalized' problem" and fix
it with AI-native tools, ship fast and share the improvement.

Terms used below:

- **Clear to build (CTB)**: every part a build needs is on hand at the partner, or arrives before the build starts.
- **Shortage**: a part a build needs that won't arrive in time. The **gating part** is the one that sets a build's
  earliest possible start.
- **Lot**: one inbound delivery of a part (a purchase order line or a shipment), with a quantity and an ETA (estimated
  time of arrival).
- **Netting**: subtracting what each build needs from what is on hand and arriving, in date order, to find what's left
  or missing.
- **Allocation**: deciding which builds or sites get scarce supply first.

## 2. Platform notes (Cloudflare docs, read 2026-12-09)

Free plan limits that shape the design:

| Item | Free plan | Source |
| --- | --- | --- |
| Workers AI | 10,000 Neurons a day. Llama 3.3 70B (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) costs 26,668 Neurons per million input tokens and 204,805 per million output tokens. A 2,000-token prompt with a 300-token answer is about 115 Neurons, so roughly 85 such turns a day for the whole app. Context window 24,000 tokens. Function calling and JSON mode are supported; JSON mode does not stream. | Workers AI pricing, model page, JSON mode page |
| Workflows | 10 ms of CPU per step. 1,024 steps per instance. 100 concurrent instances per account; sleeping or waiting instances don't count. Completed instance state kept 3 days. `step.sleep` up to 365 days. `waitForEvent` timeout defaults to 24 hours, up to 365 days. | Workflows limits; Agents human-in-the-loop page |
| Durable Objects | SQLite-backed classes only. 100,000 requests a day, 13,000 GB-s a day, 5 million rows read and 100,000 rows written a day, 5 GB stored. | Durable Objects pricing |
| Rate limiting binding | Limits per key over a 10 or 60 second window. Counts are approximate and kept per Cloudflare location. | Rate limiting binding docs |

Newer platform features (from the changelog, last 12 months) that few submissions use yet:

- Agents SDK and Workflows together: `AgentWorkflow`, `runWorkflow()`, `waitForApproval()` with
  `approveWorkflow()` / `rejectWorkflow()`, and `reportProgress()` that feeds progress back to the agent
  (Agents SDK v0.3.7, February 2026).
- Readonly connections: a browser that sees an agent's live state but can't change it (v0.4.0, February 2026).
- `scheduleEvery()` and idempotent schedules (v0.3.7 and v0.8.0).
- Workflows rollback handlers (June 2026), streaming instance events with `.subscribe()` (September 2026), and
  scheduling instances straight from the binding (June 2026).
- Sub-agents, browser push notifications, the Think chat framework and scheduled tasks in the Agents SDK
  (mid 2026).
- Workers AI decision models (Clef), announced the day of this research and marked experimental.

How often existing `cf_ai_` repos mention some of these (GitHub search over name, description and README; first page
of results only):

| Term | `cf_ai_` repos mentioning it |
| --- | --- |
| `scheduleEvery` | 2 |
| readonly | 4 (not all about readonly connections) |
| `waitForApproval` | 5 |
| `waitForEvent` | 11 |
| `AgentWorkflow` | 14 |
| `useAgent` | 47 |
| "Agents SDK" | 53 or more |
| "Workflows" | 82 or more |

## 3. Survey of existing submissions

### Method

- GitHub search API, unauthenticated: `cf_ai_ in:name`, split by creation date so each slice stayed under the
  1,000-result cap. The search returned 3,616 repos; **1,742 have names that start with `cf_ai_`**. The rest were
  noise.
- 50 more searches: 25 supply chain and planning terms (supply, inventory, procurement, manufacturing, logistics,
  planning, warehouse, shortage, bom, hardware, supplier, vendor, capacity, forecast, datacenter, shipment, readiness,
  allocation, tariff, shift, rack, purchase order, freight, factory, scheduling), each over names and descriptions, then
  over READMEs. They found no `cf_ai_` repo the name search had missed.
- Each repo got one cluster from keyword rules over its name, description and topics, most specific domain first.
  Only 745 of the 1,742 have a description, so the clusters are approximate. Spot checks found some repos in the wrong
  bucket (for example, a personal finance tracker filed under health because its description says "financial health").
- READMEs read in full for every supply chain, logistics, manufacturing or planning repo found.

### When they were made

13 repos before September 2025, 1,613 from September 2025 to April 2026 (internship season), 19 from May to August
2026, and 97 since September 2026. The recent wave includes a cluster of hardware and infrastructure operations apps
(listed below).

### Most common clusters

| Cluster | Repos | Examples |
| --- | --- | --- |
| Generic assistant, chatbot or memory demo | 453 | AstralKS/CF_AI_Agent, JEETDESAI25/cf_ai_bot, Kanishka-Msd/cf_ai_session_chat |
| Name only, no clear topic | 296 | jyotsna06/cf_ai_AIAgents, abhiramkandru/cf_ai_edge_nav |
| Study help, tutoring, flashcards, quizzes | 115 | GauravGurung123/cf_ai_study_buddy, taimxb/cf_ai_studypartner, nikngeno/cf_ai_edge_study_coach |
| Unnamed assignment or template | 113 | Saurav51/cf_ai_cloudflare_assignment, apcodes/cf_ai_internship_assignment |
| Code review and developer tools | 91 | FelixNg1022/cf_ai_code_review (236 stars, the most starred), rcosta358/cf_ai_code_reviewer, Adedoyin-Emmanuel/cf_ai_github_issue_manager |
| Research, web search, summarizers | 87 | mahadtoukaleh/cf_ai_docsummarizer, anishganapathi/cf_ai_PodAI |
| Interview prep, resumes, careers | 87 | jarems421/cf_ai_interview_coach, matthewcicero/cf_ai_resume_coach, Karkibinod/cf_ai_CareerCoach |
| Security: CVE, threat, phishing, advisory triage | 69 | Uche-chukwu-m/cf_ai_security_recon_agent, PedPizarro/cf_ai_threat-analyzer |
| Incidents, on-call, logs, site watchdogs | 58 | Ketan-Verma21/cf_ai_incident_copilot, SaadASTheDev/cf_ai_Site-Doctor |
| Document Q&A and RAG | 52 | ivanoconnor/cf_ai_stanford_rag, himanshu-nimonkar/cf_ai_cloudflare-agents-qna |
| Travel planning | 37 | ChiragSreedhara/cf_ai_travelPlanner, jequinhatavares/cf_ai_travel_planner_agent |
| Tasks, calendars, habits | 36 | soumilbaldota/cf_ai_talk_to_calendar, AniketPatel148/cf_ai_task_manager |
| Food, recipes, fitness, health | 31 | aalmusa/cf_ai_recipe_assistant, cathy-thy/cf_ai_cookbook-llm |
| Games, stories, trivia | 29 | Sushmey/cf_ai_Riddler-Chatbot, alimomennasab/cf_ai_football_coach |
| Voice | 25 | K-shanahan/cf_ai_async_voice_memos, JeremiahHerring/cf_ai_voice-chat |

Smaller clusters: journaling and mood 22, finance 22, writing and email 20, network and DNS tools 15, customer support
14, meetings and standups 14, supply chain and logistics 12, shopping and media 11, data analysis 10, approvals and
multi-agent 9, legal 5, image 5, maps 4.

### Supply chain, logistics, manufacturing and planning repos

| Repo (created) | What it does | How close to our candidates |
| --- | --- | --- |
| aadilkiyani-git-hub/cf_ai_logistics_control_tower (2026-12-03) | One view of shipment exceptions, spare-parts replenishment, returns and vendor on-time delivery, with a copilot. Built for Cloudflare's Logistics Operations Specialist posting. | The "logistics control tower" named in the brief. Has shortages and vendor reliability, but for spares and shipments, not rack builds. |
| lorenzocarvalho70-sys/cf_ai_rma_assistant (2026-10-15) | Data center RMA (return merchandise authorization) deliveries: courier entry codes, shipped-versus-received checks, SLA exceptions, air-freight paperwork, spares reorder math. Also shows "buildable units" for three server BOMs. | Closest to a clear-to-build idea: it counts buildable units from current stock, but not against dated inbound supply or a build schedule. Already covers receiving checks and spares. |
| saharelgamal/cf_ai_program_status (2026-11-21) | Program status agent for an infrastructure program: chat updates become a tracker, rules set red/amber/green, a Workflow drafts the weekly report and waits for approval, milestone slips are measured against the original plan. | Same weekly-review-with-approval pattern and slip tracking. No material math. |
| TROwork/cf_ai_logistics_copilot (2026-11-18; same as ogammedia/cf_ai_logistics_copilot) | Open items for hardware shipments, RMAs and spares. Workflow reminders sleep until due, then draft a nudge to the vendor. | Close to a supplier follow-up chaser. No reliability statistics. |
| renkaldani1-glitch/cf_ai_shipment_assistant (2026-10-21) | Shipment exception desk (import holds, carrier delays), built for the Logistics Operations Specialist posting. | Logistics exceptions. |
| lynnlioffice-cmyk/cf_ai_logistics_assistant_lynn (2026-11-13) | Reads customs broker updates for hardware shipments and drafts follow-ups. | Logistics follow-ups. |
| nmctavish09OCP/cf_ai_logistics (2026-11-08) | "Dispatch", a logistics assistant over fictional shipments. | Logistics. |
| nidusprod/cf_ai_dc_incident_copilot (2026-10-24) | Data center incident workspace. | Operations incidents. |
| Deep-Patel2002/cf_ai_release_ledger (2026-12-05) | Release-readiness gates with evidence and a review handoff. | Close to an NPI readiness-gate idea. |
| florian-roos/cf_ai_supply_chain_agent (2026-03-16) | Warehouse network simulator: disrupt hubs, route stock with Dijkstra, approve transfers. | Moves stock. Does not allocate scarce supply among competing demands. |
| kidskoding/cf_ai_procurement_agent (2025-12-22) | Requisition, supplier search, quote-request emails, purchase order. Uses an external model. | Procurement, not planning. |
| kidskoding/cf_ai_shipment_delay_tracking (2025-12-31) | Flags shipments likely to be delayed by weather. | Logistics risk. |
| sirzechs66/cf_ai_agentic-inventory-cloudflare (2026-04-05) | The LLM decides whether to reorder; a Workflow pays a test invoice. | Inventory reorder, with the LLM making the decision. |
| Hamza-Shafiq1/cf_ai_freight-audit-agent (2026-10-15) | Audits carrier invoices against a contract rate card. Deterministic engine; "the LLM never does the math". | Same "code computes" principle, different job. |
| calebbratton/cf_ai_shiftswap (2026-10-08) | Shift-swap requests with coworker acceptance and manager approval through Workflows. | Shift scheduling, not hand-offs. |

### What the survey says

- Most submissions are personal or generic tools. "AI assistant for X" is the default.
- Since October 2026, nine repos (ten counting one duplicate) have taken on hardware and infrastructure operations
  themes: logistics control tower, RMA desk, shipment desk, customs follow-up, Dispatch, logistics copilot, data center
  incidents, program status and release readiness. Two say they were built for Cloudflare's Logistics Operations
  Specialist posting. Reviewers on infrastructure teams have likely seen "control tower" screens and "weekly status
  report with approval" flows.
- None of the 1,742 nets a parts list against dated supply for a build schedule. None allocates scarce supply across
  competing builds, checks a BOM before release, turns a capacity forecast into partner build requirements, checks a
  partner's line capacity, or tracks CapEx commitments.

## 4. Candidate ideas

Ideas 1 to 10 come from the Rack Integration job. Ideas 11 to 14 are wild cards.

### 1. Clear-to-Build Board

From the posting: "weekly supply allocation reporting, shortage reviews, and material-readiness assessments for
upcoming rack integration builds."

- **User:** the supply chain program manager who runs the weekly shortage review with L11 partners.
- **Job:** every week, know which upcoming rack builds are clear to build, which are short, which part gates each one,
  and what to do about it.
- **Core loop:** paste a partner or supplier update, see what the app understood, confirm. Code re-nets every build
  against dated supply. The board and a "what changed" list update. Ask why, or what if. Draft, approve and publish
  the weekly review, which becomes next week's baseline.
- **LLM:** reads pasted updates into structured changes (JSON mode, checked against known purchase orders, parts and
  builds). Answers questions through tools over computed results. Drafts the review and partner asks. Never computes a
  quantity or a date.
- **Workflow:** the weekly review as an `AgentWorkflow`: snapshot, net, compare with the last approved review, draft
  (retry, then a template), `waitForApproval`, publish. Runs weekly on a schedule, or on demand.
- **Chat input:** pasted updates and questions.
- **Memory:** one Durable Object per visitor, with SQLite tables for parts, BOMs, builds, lots, every applied change
  with its source text, approved reviews, and each lot's ETA history.
- **Two-minute demo:** Load sample. Paste the sample supplier email and confirm. Three builds turn red, each with its
  gating part and new start date. Apply the suggested fix. Run the weekly review and approve it.

### 2. Allocation Desk

From the posting: "present actionable allocation options to Capacity Planning."

- **User:** the same program manager when a part or server type is short across several builds or sites.
- **Job:** decide who gets scarce units, show the trade-offs, get sign-off, and keep last week's promises stable.
- **Core loop:** state a rule in words ("FRA2 is a customer launch, protect it, then earliest need date"). See the
  rule as understood. Code allocates the dated supply. A side-by-side view against last week shows who loses units, by
  how many weeks each slips, and which promises break. Send for approval.
- **LLM:** turns rule wording into a typed policy, explains trade-offs, drafts the allocation note to partners.
- **Workflow:** approval with `waitForApproval`. A Workflows rollback handler releases the held units on rejection.
- **Chat input:** rules and what-ifs.
- **Memory:** standing rules, last week's commitments, a decision log with reasons.
- **Two-minute demo:** Load sample (one short part, six demand lines). Type the protect rule. Compare. Approve.

### 3. Ship-or-Integrate Advisor

From the posting: "evaluating tradeoffs between direct hardware shipping and complete rack integration."

- **User:** the program manager preparing an option for Capacity Planning when a site needs capacity fast.
- **Job:** compare shipping L10 servers straight to the site (racked by site staff) with waiting for full L11 racks:
  arrival date, cost (freight, site labor, integration fee, tariff) and risk (untested racks, site labor).
- **Core loop:** pick a site need. Code computes both options' dates and costs from lead times and rate tables. The LLM
  explains and drafts a decision memo.
- **Workflow:** memo approval. **Memory:** rate tables and past decisions.
- **Two-minute demo:** "SIN1 needs 6 racks by March 3". Two options side by side. Memo.
- **Weak spots:** a situational decision, not a weekly one. The Workflow and memory are thin.

### 4. Forecast-to-Build Planner

From the posting: "Convert quarterly and annual capacity forecasts into actionable operational requirements for L11
integration partners."

- **User:** the program manager turning Capacity Planning's forecast into partner build plans.
- **Job:** turn "racks per site per quarter" into dated build starts per partner, working back from the needed date
  through transit, test and kitting times. Show what changed since the last forecast version.
- **Core loop:** paste the new forecast. Code back-schedules the builds and compares with the last version. The LLM
  explains the changes and drafts the partner forecast letter.
- **Workflow:** monthly cycle that waits for partner acknowledgment. **Memory:** forecast versions.
- **Two-minute demo:** paste "+12 racks FRA2 in Q2, pull SIN1 into March". The partner plan and the change list update.

### 5. Integration Line Capacity Check

From the posting: business reviews on capacity and "supplier capacity". Also Jake's background in turning volume into
hours, headcount and shifts.

- **User:** the program manager checking whether an L11 partner can build the plan.
- **Job:** convert the build plan into weekly load on the partner's real limits (build labor hours, burn-in test
  positions, staging floor space), compare with capacity, find the bottleneck week, and test a pull-ahead or an added
  shift.
- **Core loop:** paste the partner's capacity statement ("10 test positions, second shift from March"). Code computes
  load against capacity by week. The LLM explains the bottleneck and drafts the capacity ask.
- **Workflow:** waits for the partner to confirm added capacity. **Memory:** partner capacity profiles.
- **Two-minute demo:** add 40 racks. Weeks 6 to 8 run at 130% of test capacity. A pull-ahead option fixes two of them.

### 6. CapEx Commitment Tracker

From the posting: "Track CapEx commitments against rack integration and deployment plans."

- **User:** the program manager preparing the leadership update.
- **Job:** compare approved budget, committed purchase orders, delivered racks and deployed racks by quarter. Split the
  variance into price and volume. Show racks delivered but not yet live.
- **Core loop:** load commitments. Code computes variances. Ask "why are we over in Q1?" and get the computed split in
  words, plus a draft executive note.
- **Workflow:** monthly close with approval. **Memory:** budget baselines.
- **Two-minute demo:** "Why is Q1 over?" The answer splits the overrun into an optics price increase and extra racks
  for one site (illustrative sample numbers).

### 7. Partner Business Review Builder

From the posting: "regular business reviews covering capacity, delivery, cost, quality, and performance."

- **Job:** compute each partner's quarterly scorecard (on-time delivery, first-pass test yield, defects on arrival,
  cost against quote, capacity used), draft the review pack and agenda, and track last quarter's commitments.
- **Workflow:** quarterly pack with approval. **Memory:** commitments made in past reviews.
- **Weak spots:** quarterly, not weekly. Vendor scorecards already appear in the logistics control tower.

### 8. BOM Release Checker

From the sister posting: "Review and validate complex BOMs prior to release to integration partners, proactively
identifying part substitutions, spec mismatches, and potential build blockers."

- **User:** the operations engineer or program manager before a BOM goes to a partner.
- **Job:** compare the new BOM revision with the last one and run rule checks: counts that must agree (one rail kit per
  server, two power cords per server, one optic per switch uplink), specs that must match (PDU input voltage against the
  site's power, optic type against the switch port), parts not on the approved list, end-of-life parts, long lead times.
- **Core loop:** paste BOM text or a CSV. The LLM normalizes the lines. Code runs the checks. Each flag comes with a
  reason, and the LLM drafts the change request. An engineer signs off through a Workflow.
- **Memory:** accepted exceptions, so the same flag doesn't come back next revision.
- **Two-minute demo:** paste revision C. Three flags: 208 V PDUs on a 415 V site, 32 servers but 30 rail kits, SR8
  optics on DR4 ports.

### 9. NPI Build Readiness Gates

From the posting: "translate evolving hardware designs into operational preproduction and build readiness plans."

- **Job:** a checklist per gate (BOM released, firmware validated, test fixtures ready, first-article inspection passed,
  parts on hand), owner sign-offs through Workflow approvals, and a readiness summary.
- **Weak spots:** Deep-Patel2002/cf_ai_release_ledger already does readiness gates with evidence. Used only during NPI.

### 10. Supply Risk Register

From the posting: "capacity bottlenecks, logistics hurdles, tariffs, and regional concentration."

- **Job:** map each part to its suppliers and countries. Compute concentration (single-source parts, share of spend by
  country). Paste a tariff notice or news item; the LLM extracts the event; code computes the cost and schedule exposure
  per rack type.
- **Workflow:** weekly risk review. **Memory:** the risk register and mitigations.
- **Two-minute demo:** paste a tariff notice. The cost per network rack rises, and three single-source parts are
  flagged.

### 11. Promise Ledger (wild card: a normalized problem)

Every planner knows supplier ETAs run optimistic. Almost nobody measures by how much.

- **User:** anyone who plans on supplier or partner dates.
- **Job:** keep every promised date, record each slip, compute each supplier's hit rate and typical slip, plan on a
  realistic date instead of the promised one, and chase at the right time.
- **Core loop:** paste an update. The LLM extracts the promise (who, what, quantity, date, reference). Confirm. The
  statistics and the planning date update. A weekly list shows what is due and at risk.
- **Workflow:** one instance per promise: sleep until the check-in date, draft a nudge, `waitForEvent` for the reply
  (pasted in), escalate on timeout.
- **Memory:** the promise history is the product.
- **Two-minute demo:** paste "PDUs now ship Jan 15". The reply: this is the third date for this purchase order; this
  supplier hit 2 of its last 9 dates, typically 8 days late; plan on Jan 23.

### 12. Partner Report Reconciler (wild card: a normalized problem)

Every partner sends a weekly spreadsheet in its own format, and someone checks it against the ERP by hand.

- **Job:** map each partner's columns to standard fields once and remember the mapping. Reconcile against the ERP
  export (purchase order, line, quantity, promised date). Flag mismatches. Draft the partner query.
- **LLM:** column mapping and messy values; explanations; drafts.
- **Workflow:** weekly run with approval before queries go out. **Memory:** per-partner mappings and repeat mismatches.
- **Two-minute demo:** load two sample files. The mapping is shown, seven mismatches are found, and a query is drafted.
  The next week's file maps itself.

### 13. Shift Pass-down Log (wild card: Jake's floor background)

- **User:** shift leads on an integration floor.
- **Job:** turn free-text end-of-shift notes into tracked open issues that carry across shifts with age and owner, build
  the next shift's start-up brief, and escalate stale issues.
- **Workflow:** sleep-based escalation. **Memory:** issue history.
- **Weak spot:** the daily user is the partner's floor lead, not this team.

### 14. Receiving Discrepancy Desk (wild card: Jake's dock background)

- **Job:** compare advance ship notices (the supplier's list of what's in a shipment) with what was received, open
  discrepancies (short, over, damaged, wrong part) with owners, and draft claims.
- **Weak spot:** lorenzocarvalho70-sys/cf_ai_rma_assistant already checks shipped against received, serial by serial.

Considered and dropped: spare-parts planning for data center sites (built twice already, in the RMA desk and the
logistics control tower) and voice input (no idea here needs it).

## 5. Scores

Each criterion was scored 0 to 5 and scaled to its weight (score x weight / 5). "Different" was scored against the
survey above.

| Rank | Idea | Different [25] | Closest existing repo | Used weekly [25] | Simple [15] | Four components + extra [15] | Fit [10] | Demo [10] | Total |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1. Clear-to-Build Board | 22 | lorenzocarvalho70-sys/cf_ai_rma_assistant (buildable units from current stock) | 25 | 9 | 15 | 10 | 10 | **91** |
| 2 | 2. Allocation Desk | 24 | florian-roos/cf_ai_supply_chain_agent (stock transfers with approval) | 20 | 9 | 15 | 10 | 8 | **86** |
| 3 | 11. Promise Ledger | 17 | TROwork/cf_ai_logistics_copilot (follow-up reminders) | 20 | 14 | 15 | 8 | 8 | **82** |
| 4 | 12. Partner Report Reconciler | 20 | Hamza-Shafiq1/cf_ai_freight-audit-agent (invoice audit) | 20 | 9 | 14 | 8 | 8 | **79** |
| 5 | 8. BOM Release Checker | 22 | lorenzocarvalho70-sys/cf_ai_rma_assistant (BOMs, no checks) | 15 | 12 | 12 | 7 | 9 | **77** |
| 5 | 4. Forecast-to-Build Planner | 24 | none close | 15 | 8 | 12 | 10 | 8 | **77** |
| 7 | 5. Integration Line Capacity Check | 24 | none close | 15 | 11 | 9 | 9 | 8 | **76** |
| 8 | 10. Supply Risk Register | 20 | kidskoding/cf_ai_shipment_delay_tracking | 15 | 11 | 11 | 8 | 8 | **73** |
| 9 | 3. Ship-or-Integrate Advisor | 24 | none close | 10 | 12 | 8 | 9 | 6 | **69** |
| 9 | 6. CapEx Commitment Tracker | 20 | personal expense trackers (for example seneyu/cf_ai_expense_tracker) | 15 | 12 | 9 | 7 | 6 | **69** |
| 11 | 7. Partner Business Review Builder | 17 | aadilkiyani-git-hub/cf_ai_logistics_control_tower (vendor on-time) | 10 | 12 | 11 | 8 | 6 | **64** |
| 12 | 13. Shift Pass-down Log | 15 | calebbratton/cf_ai_shiftswap | 10 | 14 | 12 | 6 | 6 | **63** |
| 13 | 9. NPI Build Readiness Gates | 10 | Deep-Patel2002/cf_ai_release_ledger | 12 | 14 | 12 | 7 | 6 | **61** |
| 14 | 14. Receiving Discrepancy Desk | 10 | lorenzocarvalho70-sys/cf_ai_rma_assistant | 10 | 12 | 11 | 6 | 6 | **55** |

Why the top two lose points on "Simple": both need a small planning engine (dated netting or dated allocation) plus a
change-preview step. That is more code than a tracker, but it is plain, testable TypeScript, and it is the part no
other submission has.

## 6. Red team of the top three

### 1. Clear-to-Build Board (91)

- **Why a reviewer might yawn:** it can look like one more operations dashboard with a chatbot, and infrastructure
  reviewers have now seen several "control tower" and "weekly status report" submissions. A reviewer who doesn't know
  what "clear to build" means won't see the point unless the screen explains it.
- **Already built?** Not this. The closest:
  - lorenzocarvalho70-sys/cf_ai_rma_assistant counts buildable units for three server BOMs from current stock, with no
    dates, no inbound supply and no build schedule;
  - saharelgamal/cf_ai_program_status drafts a weekly program report through a Workflow that waits for approval, but
    tracks milestones, not materials;
  - aadilkiyani-git-hub/cf_ai_logistics_control_tower flags low spare-parts stock.
- **The "oh, that's useful" moment:** pasting a two-line supplier email and watching three builds turn red, each showing
  the part that gates it, its new start date and the site date that moves. Then one click on a computed fix ("transfer
  64 spare optics from the other partner, which doesn't need them until Mar 2") turns one build back to green.
- **What could break or look fake:**
  - round, tidy numbers look fake;
  - the LLM could attach an update to the wrong purchase order;
  - the written summary could quote a number the engine didn't produce;
  - a second reviewer on the same day could hit the shared AI limit.

  Fixes: messy sample data (split lots, partial receipts, one supplier who is always late); code matches every id and
  shows what it understood before anything changes; numbers in drafts are checked against computed facts; the board
  and the computed explanations still work with the AI off.
- **Smallest version that still lands:** two partner sites, about eight builds, one-level BOMs, on-hand stock plus
  dated inbound lots. Paste, confirm, re-net, show what changed and explain it. One Workflow for the weekly review with
  approval.

### 2. Allocation Desk (86)

- **Why a reviewer might yawn:** allocation rules are abstract. Without context the screen looks like a spreadsheet
  with options, and turning words into a policy can feel like a gimmick next to a few dropdowns.
- **Already built?** No. florian-roos/cf_ai_supply_chain_agent routes stock between warehouses with approval. Nothing
  allocates scarce supply across competing demands.
- **The moment:** typing "FRA2 is a customer launch, protect it" and seeing, next to last week's allocation, exactly
  who loses units, how many weeks each slips, and that it breaks last week's promise to another site.
- **What could break or look fake:** ties and rounding to whole racks need careful rules; free-form rule wording will
  outrun the policy schema ("give everyone half"); a rollback is hard to show in two minutes.
- **Smallest version that still lands:** one short part, six demand lines, three policies (earliest need date,
  priority tier, fair share) plus "protect site X", a comparison with last week, and an approval Workflow.

### 11. Promise Ledger (82)

- **Why a reviewer might yawn:** it looks like a reminder app, and TROwork/cf_ai_logistics_copilot already schedules
  follow-up reminders with Workflows and drafts nudges.
- **Already built?** In parts: the logistics copilot (reminders), saharelgamal/cf_ai_program_status (milestone slips
  against the original date), Spacewalker215/cf_ai_PunditTracker (grades public predictions over time). None turns a
  supplier's ETA history into a planning date.
- **The moment:** pasting "PDUs now ship Jan 15" and getting back "third date for this order; this supplier hit 2 of its
  last 9 dates, typically 8 days late; plan on Jan 23; a check-in is drafted for Jan 10."
- **What could break or look fake:** statistics from a small seeded history look thin; reminders can't be shown in two
  minutes without a fast demo clock; there is no real email to send.
- **Smallest version that still lands:** a promise table, paste then extract then confirm, per-supplier statistics and
  planning dates, a weekly due-and-at-risk list, and one chase Workflow (sleep, draft, wait for the reply).

## 7. Recommendation

Build idea 1, the Clear-to-Build Board. It is the weekly job the posting names first, none of the 1,742 repos does the
math, and the demo moment is visual. Borrow two small pieces from the runners-up, both computed by code:

- from idea 11, each supplier's record of moved dates, so the board can say "clear on promised dates, at risk on likely
  dates" (memory visibly changing the answer);
- from idea 2, computed fix options for a short build: take the parts from a lower-priority build that would otherwise
  use them first, or transfer spare parts from the other partner site. Each option shows who slips and by how much.
  (Earlier builds already get first claim on parts, so a fix never comes from a later build at the same site.)

Leave full allocation policies, transfers between partners, ETA chasing and a read-only share link for the stretch list.

## 8. Decision

Jake chose the recommendation on 2026-12-09 (`PROMPTS.md`, Part 1, messages 2 and 3). The app is idea 1 as Clear to
Build (`cf_ai_clear_to_build`), with two additions: supplier delivery records and likely dates from idea 11, and two
calculated fix options from idea 2 (a transfer from the other partner, and first in line at the same partner).

Working out the sample numbers changed one detail of the pitch. For the demo's customer-launch build, the best fix is
the transfer from the other partner, because it also helps the build ahead of it. First in line ranks second. The full
write-up, with every demo number checked against the planning rules, is in `IDEA.md`.

## 9. Name check (2026-12-09)

Every invented supplier, partner and site name in the sample was checked with a few web searches. A company name was
replaced if a real firm uses it, or a very close variant, in hardware, networking, optics, power equipment, cables and
racks, IT integration or contract manufacturing. A site code was replaced if any company uses it for a real data
center, warehouse or sort center.

| Name | What the search found | Result |
| --- | --- | --- |
| Halvorsen Compute | No firm by this name. A close variant, [Halverson Tech Sourcing](https://halversontechsourcing.com/) in Wisconsin, sources IT hardware, including servers and network gear. Halvorsen Group in Norway makes process equipment for the energy industry. | Replaced: **Varnholm Compute** |
| Marrow Bay Networks | No firm. Marrow Bay is a made-up town in several novels and in a [role-play game server](https://marrowbayrp.com/). | Kept |
| Prismline Optics | No firm. "Prismline" is a product name on some lamps and a game level, and [PrismLines](https://prismlines.com/) is a market-analysis app. | Kept |
| Voltridge Power | A real firm: [VoltRidge](https://voltridgepower.com/) sells home solar generators, backup power and e-bikes. That is power equipment, the same field as the sample's PDU supplier. | Replaced: **Kestrand Power** |
| Kettle Creek Cable & Rack | No firm in cables or racks. [Kettle Creek Corporation](https://www.aecinfo.com/kettle-creek-corp/company.html) in Pennsylvania makes outdoor trash and recycling bins, and Kettle Creek Strategic Capital invests in loans. Both are unrelated. | Kept |
| Basalt Integration | No firm. [Basalt Systems](https://basalt.systems/) is a small agency that builds AI workflow automations (software, not hardware or rack integration). Basalt is also the name of an AI prompt tool. | Kept |
| Lowmoor Systems | No firm. Lowmoor is a road and business park in Kirkby-in-Ashfield, England, and a [car dismantler](https://www.ebay.co.uk/str/Lowmoor-Car-Breakers) there uses the name. | Kept |
| LAX3 | A real data center code, used by several operators, including [Centersquare's Irvine campus](https://www.datacenters.com/centersquare-lax3-los-angeles-irvine-campus) and DataBank in downtown Los Angeles. | Replaced: **LAX-H3** |
| ORD2 | A real data center code, including [DataBank ORD2](https://www.databank.com/data-centers/chicago/840-canal-street/) in Chicago and Centersquare ORD2 in Elk Grove Village. | Replaced: **ORD-H2** |
| FRA2 | A real data center code, including [CyrusOne FRA2](https://www.cyrusone.com/data-centers/emea/frankfurt-germany-fra2), Digital Realty FRA2 and Vantage FRA2 in Frankfurt. | Replaced: **FRA-H2** |
| AMS1 | A real data center code, including [CyrusOne AMS1](https://www.cyrusone.com/data-centers/emea/amsterdam-netherlands), Serverfarm AMS1 and Datacenter.com AMS1 near Amsterdam. | Replaced: **AMS-H1** |

Notes on the replacements:

- **New company names.** Searches for "Varnholm Compute" and "Kestrand Power" found nothing. Varnholm is a place in an
  online game. Kestrand is a surname and the name of a French property holding company. Neither is in hardware or
  power.
- **New site codes.** An airport code plus a digit is how colocation operators name their buildings, and large retail
  fulfillment networks use the same form for their warehouses
  ([example](https://racklify.com/encyclopedia/query/facility-code/)). So all four codes moved to one new form: the
  airport code, to keep the city (Los Angeles, Chicago, Frankfurt, Amsterdam), then "H" and the old number. Exact
  searches for each new code found no facility: nothing for LAX-H3, an image file name for ORD-H2, a US rail wheel
  profile for FRA-H2, and a knife product number for AMS-H1. A letter-only form (LAX-C) was dropped because LAX-C is a
  real grocery warehouse in Los Angeles.
- The partner cities, Reno and Venlo, are unchanged.
