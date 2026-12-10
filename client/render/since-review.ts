// The "What changed since last review" panel (Requirements 12.2 and 12.3): the baseline date, each build whose
// headline differs from the baseline (before and after), and the lot date changes, applied changes and decisions
// recorded since then, oldest first.

import type { BuildDiffView, EventView, HeadlineView } from "../../src/shared/protocol";
import { eventKindLabel, sinceReviewIsEmpty, TEXT } from "../ui-state";
import { arrow, el, type Child } from "./dom";
import { pill } from "./status";
import type { View } from "./types";

export function renderSinceReview(view: View): Child[] {
  const since = view.state.sinceReview;
  const heading = el("h2", { id: "since-heading" }, "What changed since last review");
  if (since === null) return [heading, el("p", { class: "muted" }, TEXT.noReviews)];

  const intro = el("p", { class: "muted" }, `Compared with the review approved on ${since.reviewDateLabel}.`);
  if (sinceReviewIsEmpty(since)) return [heading, intro, el("p", null, TEXT.noChanges)];

  return [
    heading,
    intro,
    since.builds.length === 0
      ? null
      : [el("h3", null, "Builds"), el("ul", { class: "diff-list" }, since.builds.map(diffItem))],
    since.events.length === 0
      ? null
      : [el("h3", null, "Recorded since then"), el("ul", { class: "event-list" }, since.events.map(eventItem))],
  ];
}

function headlinePill(headline: HeadlineView | null, missing: string): Child {
  return headline === null ? el("span", { class: "muted" }, missing) : pill(headline.status, headline.statusLabel);
}

function diffItem(diff: BuildDiffView): HTMLLIElement {
  return el(
    "li",
    { class: "diff-item" },
    el(
      "p",
      { class: "diff-head" },
      el("strong", null, diff.buildId),
      " ",
      headlinePill(diff.before, "Not in the plan"),
      arrow(),
      headlinePill(diff.after, "Removed"),
    ),
    el("p", { class: "diff-text" }, diff.text),
  );
}

function eventItem(event: EventView): HTMLLIElement {
  const body: Child =
    event.kind === "change" && event.lines.length > 1
      ? [el("span", null, "Applied:"), el("ul", { class: "event-lines" }, event.lines.map((line) => el("li", null, line)))]
      : el("span", null, event.text);
  return el("li", { class: "event-item" }, el("span", { class: "tag" }, eventKindLabel(event.kind)), " ", body);
}
