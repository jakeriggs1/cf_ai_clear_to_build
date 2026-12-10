// The memory panel, "What the app remembers" (Requirements 12.1 and 21.2): the last approved review with its date and
// text, each supplier's delivery record (the last 8 days late at receipt, the median, the on-time count and whether
// likely dates apply), the decision log, and the change log with the text each change came from.
//
// The panel is rebuilt when the memory changes. Each change log entry is a <details>; which ones are open is kept
// here, so a rebuild leaves them as the planner left them. Source text is shown as plain text with its line breaks.

import type { ChangeLogView, DecisionView, MemoryView, SupplierRecordView } from "../../src/shared/protocol";
import { renderMarkdown } from "../markdown";
import { changeHeadline, LONG_REVIEW_CHARS, MEMORY_TEXT, supplierSummary, whenLabel } from "../review-state";
import { TEXT } from "../ui-state";
import { el, srOnly, type Child } from "./dom";
import type { View } from "./types";

/** The change log entries the planner has opened, by card id. */
const openEntries = new Set<string>();

export function renderMemory(view: View): Child[] {
  const memory = view.state.memory;
  return [
    el("h2", { id: "memory-heading" }, MEMORY_TEXT.heading),
    el("p", { class: "muted memory-intro" }, MEMORY_TEXT.intro),
    lastReviewBlock(memory.lastReview),
    suppliersBlock(memory.suppliers),
    decisionsBlock(memory.decisions),
    changesBlock(memory.changes),
  ];
}

function lastReviewBlock(last: MemoryView["lastReview"]): HTMLElement {
  const heading = el("h3", { id: "memory-review-heading" }, MEMORY_TEXT.lastReview);
  if (last === null) return el("section", { class: "memory-block" }, heading, el("p", { class: "muted" }, TEXT.noReviews));
  const long = last.summary.length > LONG_REVIEW_CHARS;
  const body = el(
    "div",
    long
      ? {
          class: "review-text memory-review-text is-long",
          role: "region",
          tabindex: "0",
          "aria-label": `Last approved review, ${last.dateLabel}`,
          "data-scroll-key": "memory-review",
        }
      : { class: "review-text memory-review-text" },
    renderMarkdown(last.summary),
  );
  return el(
    "section",
    { class: "memory-block", "aria-labelledby": "memory-review-heading" },
    heading,
    el("p", { class: "memory-date" }, `Approved ${last.dateLabel}`),
    body,
  );
}

function suppliersBlock(suppliers: readonly SupplierRecordView[]): HTMLElement {
  return el(
    "section",
    { class: "memory-block", "aria-labelledby": "memory-suppliers-heading" },
    el("h3", { id: "memory-suppliers-heading" }, MEMORY_TEXT.suppliers),
    el("p", { class: "muted memory-explain" }, MEMORY_TEXT.likelyExplain),
    suppliers.length === 0
      ? el("p", { class: "muted" }, MEMORY_TEXT.noSuppliers)
      : el("ul", { class: "supplier-list" }, suppliers.map(supplierItem)),
  );
}

function supplierItem(record: SupplierRecordView): HTMLLIElement {
  const summary = supplierSummary(record);
  return el(
    "li",
    { class: "supplier" },
    el(
      "p",
      { class: "supplier-head" },
      el("strong", null, record.name),
      " ",
      el("span", { class: record.likelyApplies ? "tag tag-likely" : "tag" }, summary.likely),
    ),
    record.daysLate.length === 0
      ? null
      : el(
          "ol",
          { class: "late-row", "aria-label": summary.rowLabel },
          record.daysLate.map((n) =>
            el("li", { class: n > 0 ? "late-cell is-late" : "late-cell" }, String(n), srOnly(n === 1 ? " day" : " days")),
          ),
        ),
    el("p", { class: "supplier-stats" }, summary.stats),
  );
}

function decisionsBlock(decisions: readonly DecisionView[]): HTMLElement {
  return el(
    "section",
    { class: "memory-block", "aria-labelledby": "memory-decisions-heading" },
    el("h3", { id: "memory-decisions-heading" }, MEMORY_TEXT.decisions),
    decisions.length === 0
      ? el("p", { class: "muted" }, MEMORY_TEXT.noDecisions)
      : el(
          "ol",
          { class: "log-list" },
          decisions.map((d) =>
            el(
              "li",
              { class: "log-item" },
              el("p", { class: "log-when" }, whenLabel(d.atLabel, d.at), " ", el("span", { class: "tag" }, d.typeLabel)),
              el("p", { class: "log-text" }, d.text),
            ),
          ),
        ),
  );
}

function changesBlock(changes: readonly ChangeLogView[]): HTMLElement {
  return el(
    "section",
    { class: "memory-block", "aria-labelledby": "memory-changes-heading" },
    el("h3", { id: "memory-changes-heading" }, MEMORY_TEXT.changes),
    changes.length === 0
      ? el("p", { class: "muted" }, MEMORY_TEXT.noChanges)
      : el("ol", { class: "log-list" }, changes.map(changeItem)),
  );
}

function changeItem(entry: ChangeLogView): HTMLLIElement {
  const details = el(
    "details",
    { class: "log-details" },
    el(
      "summary",
      { "data-key": `memory:change:${entry.cardId}` },
      el("span", { class: "log-when" }, whenLabel(entry.atLabel, entry.at)),
      el("span", { class: "log-text" }, changeHeadline(entry)),
    ),
    entry.lines.length > 1 ? el("ul", { class: "log-lines" }, entry.lines.map((line) => el("li", null, line))) : null,
    entry.sourceText === ""
      ? el("p", { class: "muted log-source-label" }, MEMORY_TEXT.byHand)
      : [
          el("p", { class: "log-source-label" }, MEMORY_TEXT.fromMessage),
          el("p", { class: "log-source" }, entry.sourceText),
          entry.sourceTruncated ? el("p", { class: "muted log-source-label" }, MEMORY_TEXT.truncated) : null,
        ],
  );
  details.open = openEntries.has(entry.cardId);
  details.addEventListener("toggle", () => {
    if (details.open) openEntries.add(entry.cardId);
    else openEntries.delete(entry.cardId);
  });
  return el("li", { class: "log-item" }, details);
}
