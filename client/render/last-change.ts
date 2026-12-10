// The "Just changed" list under the board (Requirement 8.10): after a change card or a fix option is applied, each
// build whose status or days late moved, or whose gating part moved while it is At risk or Short, with its values
// before and after. It shows while the server keeps `lastChange` and goes away when the server clears it.

import type { BuildDiffView, HeadlineView } from "../../src/shared/protocol";
import { diffFacts, MEMORY_TEXT } from "../review-state";
import { arrow, el, type Child } from "./dom";
import { pill } from "./status";
import type { View } from "./types";

export function renderLastChange(view: View): Child[] {
  const builds = view.state.lastChange?.builds ?? [];
  return [
    el("h2", { id: "change-heading" }, MEMORY_TEXT.justChanged),
    builds.length === 0
      ? el("p", { class: "muted" }, MEMORY_TEXT.nothingMoved)
      : [
          el("p", { class: "muted" }, MEMORY_TEXT.justChangedIntro),
          el("ul", { class: "diff-list change-list" }, builds.map(changeItem)),
        ],
  ];
}

function headlinePill(headline: HeadlineView | null, missing: string): Child {
  return headline === null ? el("span", { class: "muted" }, missing) : pill(headline.status, headline.statusLabel);
}

function changeItem(diff: BuildDiffView): HTMLLIElement {
  const facts = diffFacts(diff);
  return el(
    "li",
    { class: "diff-item" },
    el(
      "p",
      { class: "diff-head" },
      el("strong", null, diff.buildId),
      diff.destSite === null ? null : el("span", { class: "muted" }, ` (${diff.destSite})`),
      " ",
      headlinePill(diff.before, "Not in the plan"),
      arrow(),
      headlinePill(diff.after, "Removed"),
    ),
    facts.daysLate === null && facts.gating === null
      ? null
      : el(
          "p",
          { class: "diff-text change-facts" },
          facts.daysLate === null
            ? null
            : el("span", { class: "change-fact" }, facts.daysLate.before, arrow(), facts.daysLate.after),
          facts.gating === null
            ? null
            : el(
                "span",
                { class: "change-fact" },
                "Gating part: ",
                "same" in facts.gating ? facts.gating.same : [facts.gating.before, arrow(), facts.gating.after],
              ),
        ),
  );
}
