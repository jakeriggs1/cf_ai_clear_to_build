// The page header: the app name, "Plan as of {date}" (Requirement 5.6), and the plan controls: Load sample, Reset,
// Run weekly review and the weekly schedule switch. With no plan, only the name shows; the empty state in the board
// panel holds the Load sample button (Requirement 2.1).

import { scheduleText } from "../ui-state";
import { button, el, type Child } from "./dom";
import type { View } from "./types";

export function renderHeader(view: View): Child[] {
  const { state, controls, actions } = view;
  const brand = el(
    "div",
    { class: "brand" },
    el("h1", null, "Clear to Build"),
    state.plan === null ? null : el("p", { class: "as-of" }, `Plan as of ${state.plan.asOfLabel}`),
  );
  if (state.plan === null) return [brand];

  const schedule = scheduleText(state.schedule);
  const scheduleSwitch = button(
    {
      class: "switch",
      role: "switch",
      "aria-checked": state.schedule.on ? "true" : "false",
      disabled: !controls.schedule,
      "data-key": "header:schedule",
    },
    () => actions.setSchedule(!state.schedule.on),
    el("span", { class: "switch-track", "aria-hidden": "true" }, el("span", { class: "switch-thumb" })),
    el("span", { class: "switch-label" }, "Weekly schedule"),
    el("span", { class: "switch-state", "aria-hidden": "true" }, schedule.state),
  );

  const actionsRow = el(
    "div",
    { class: "header-actions" },
    button(
      { class: "btn", disabled: !controls.loadSample, "data-key": "header:load" },
      () => actions.loadSample(),
      "Load sample",
    ),
    button(
      { class: "btn", disabled: !controls.reset, "data-key": "header:reset" },
      () => actions.reset(),
      "Reset",
    ),
    button(
      { class: "btn btn-primary", disabled: !controls.runReview, "data-key": "header:review" },
      () => actions.runReview(),
      "Run weekly review",
    ),
    el(
      "div",
      { class: "schedule" },
      scheduleSwitch,
      schedule.next === null ? null : el("span", { class: "next-run" }, schedule.next),
    ),
  );
  return [brand, actionsRow];
}
