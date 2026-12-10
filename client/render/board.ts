// The board panel (Requirement 5): the empty state with Load sample (Requirement 2.1), the status legend, and one
// table row per build. The table sits in its own horizontally scrolling container, so the page never scrolls
// sideways on a phone (Requirement 21.3).
//
// A row is selected with the build id button in its first cell (keyboard) or by clicking anywhere on the row.

import type { BoardRow, RowViewCell } from "../../src/shared/protocol";
import { LEGEND, TEXT } from "../ui-state";
import { button, el, srOnly, type Child } from "./dom";
import { pill } from "./status";
import { term } from "./terms";
import type { View } from "./types";

export function renderBoard(view: View): Child[] {
  const { state, controls, actions } = view;
  const heading = el("h2", { id: "board-heading", tabindex: "-1", "data-key": "board:heading" }, "Builds");

  if (state.plan === null) {
    return [
      heading,
      el(
        "div",
        { class: "empty-state" },
        el("p", { class: "empty-lead" }, TEXT.noPlan),
        el("p", { class: "muted" }, TEXT.pitch),
        button(
          { class: "btn btn-primary", disabled: !controls.loadSample, "data-key": "empty:load" },
          () => actions.loadSample(),
          "Load sample",
        ),
      ),
    ];
  }

  const legend = el(
    "p",
    { class: "legend" },
    LEGEND.map((item) => el("span", { class: "legend-item" }, pill(item.status, item.label), ` ${item.text}`)),
  );

  const selectedId = state.selected?.buildId ?? null;
  const table = el(
    "table",
    { class: "board-table" },
    el(
      "thead",
      null,
      el(
        "tr",
        null,
        el("th", { scope: "col" }, "Build"),
        el("th", { scope: "col" }, "Partner"),
        el("th", { scope: "col" }, "Racks"),
        el("th", { scope: "col" }, "Site"),
        el("th", { scope: "col" }, term("clearToBuild", "board")),
        el("th", { scope: "col" }, term("gatingPart", "board")),
        el("th", { scope: "col" }, term("earliestStart", "board")),
        el("th", { scope: "col" }, term("daysLate", "board", { align: "end" })),
        el("th", { scope: "col" }, term("siteDate", "board", { align: "end" })),
      ),
    ),
    el(
      "tbody",
      null,
      state.board.map((row) => boardRow(row, row.buildId === selectedId, view)),
    ),
  );

  return [heading, legend, el("div", { class: "table-scroll", "data-scroll-key": "board" }, table)];
}

function boardRow(row: BoardRow, selected: boolean, view: View): HTMLTableRowElement {
  const { controls, actions } = view;
  const select = (): void => {
    if (controls.selectBuild) actions.selectBuild(row.buildId);
  };
  const selectButton = button(
    {
      class: "row-select",
      disabled: !controls.selectBuild,
      "aria-current": selected ? "true" : null,
      "data-key": `board:select:${row.buildId}`,
    },
    (event) => {
      // The row's own click handler would select it a second time.
      event.stopPropagation();
      select();
    },
    row.buildId,
    srOnly(", show details"),
  );

  const tr = el(
    "tr",
    { class: selected ? "board-row is-selected" : "board-row" },
    el("th", { scope: "row" }, selectButton, sub(row.label)),
    el("td", null, row.partnerCity, sub(row.partnerName)),
    el("td", null, `${row.racks} x ${row.rackTypeId}`, sub(row.rackTypeName)),
    el("td", null, row.destSite),
    el("td", null, pill(row.status, row.statusLabel)),
    el("td", { class: row.status === "Clear" ? "muted" : null }, gatingCell(row)),
    el("td", null, viewsCell(row, "earliest")),
    el("td", null, viewsCell(row, "late")),
    el("td", null, siteDateCell(row)),
  );
  tr.addEventListener("click", select);
  return tr;
}

function sub(value: string): HTMLSpanElement | null {
  return value === "" ? null : el("span", { class: "sub" }, value);
}

function gatingCell(row: BoardRow): Child {
  if (row.noSupplyPart !== null) return el("span", { class: "late" }, row.noSupplyPart);
  return row.gatingPart === "" ? "None" : row.gatingPart;
}

/** Earliest start or days late: the headline value, or both views, each labeled, when they differ (Requirement 5.2). */
function viewsCell(row: BoardRow, what: "earliest" | "late"): Child {
  const value = (cell: Pick<RowViewCell, "earliestStartLabel" | "daysLateLabel" | "daysLate" | "noSupplyPart">): Child => {
    const late = cell.noSupplyPart !== null || (cell.daysLate !== null && cell.daysLate > 0);
    const label = what === "earliest" ? cell.earliestStartLabel : cell.daysLateLabel;
    return el("span", { class: late ? "late" : null }, label);
  };
  if (row.views === null) return value(row);
  return [row.views.promised, row.views.likely].map((cell) =>
    el("span", { class: "view-line" }, el("span", { class: "view-label" }, cell.viewLabel), value(cell)),
  );
}

/** The projected site date, with the planned one under it when the build is late. */
function siteDateCell(row: BoardRow): Child {
  const moved = row.projectedSiteDate !== row.siteDate;
  return [
    el("span", { class: moved ? "late" : null }, row.projectedSiteDateLabel),
    moved ? el("span", { class: "sub" }, "Planned ", el("span", { class: "date" }, row.siteDateLabel)) : null,
  ];
}
