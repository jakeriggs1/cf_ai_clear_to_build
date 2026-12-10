// A supply chain term with its one-line definition (Requirement 5.7).
//
// The term is a button styled as underlined text, described by a tooltip with role "tooltip". CSS shows the tooltip
// while the term or the tooltip is hovered and while the term has keyboard focus, so a pointer can move onto it.
// Escape hides it until the pointer leaves or focus moves on.

import { TERMS, type TermKey } from "../terms";
import { el } from "./dom";

/**
 * Builds the term. `scope` keeps the tooltip id unique when the same term appears in two places on the page, and
 * `align` "end" anchors the tooltip to the right edge, for terms near the right side of a table.
 */
export function term(key: TermKey, scope: string, options: { label?: string; align?: "start" | "end" } = {}): HTMLElement {
  const { label, definition } = TERMS[key];
  const tipId = `term-${scope}-${key}`;
  const tip = el(
    "span",
    { class: options.align === "end" ? "term-tip term-tip-end" : "term-tip", role: "tooltip", id: tipId },
    definition,
  );
  const trigger = el(
    "button",
    { type: "button", class: "term", "aria-describedby": tipId, "data-key": `term:${scope}:${key}` },
    options.label ?? label,
  );
  const wrap = el("span", { class: "term-wrap" }, trigger, tip);

  trigger.addEventListener("keydown", (event) => {
    if (event.key === "Escape") wrap.classList.add("tip-dismissed");
  });
  trigger.addEventListener("blur", () => wrap.classList.remove("tip-dismissed"));
  wrap.addEventListener("mouseleave", () => wrap.classList.remove("tip-dismissed"));
  return wrap;
}
