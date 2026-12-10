// The build detail panel (Requirement 6) and the fix options of a Short build (Requirements 11.9, 11.10, 11.12).
//
// The detail shows the build's facts, its result on promised and on likely dates, one row per BOM part (required
// quantity, need date, covered date in each view, and the stock and lots behind it, with past-due labels and date
// histories), the supplier record behind an At risk build, and either the fix options or the note that options are
// calculated for Short builds.

import type {
  BuildDetailView,
  CoverView,
  DetailLotView,
  DetailPartView,
  DetailViewCell,
  EffectView,
  OptionsView,
  OptionView,
} from "../../src/shared/protocol";
import { dateHistoryText, lotLine } from "../ui-state";
import { arrow, button, el, srOnly, type Child } from "./dom";
import { pill } from "./status";
import { term } from "./terms";
import type { View } from "./types";

export function renderDetail(view: View): Child[] {
  const detail = view.state.selected;
  if (detail === null) return [];
  const options = view.state.options?.buildId === detail.buildId ? view.state.options : null;

  return [
    el(
      "div",
      { class: "detail-head" },
      el(
        "h2",
        { id: "detail-heading", tabindex: "-1", "data-key": "detail:heading" },
        detail.buildId,
        detail.label === "" ? null : el("span", { class: "heading-sub" }, ` ${detail.label}`),
      ),
      pill(detail.status, detail.statusLabel),
      button(
        { class: "btn btn-small detail-close", disabled: !view.controls.selectBuild, "data-key": "detail:close" },
        () => view.actions.selectBuild(null),
        "Close",
        srOnly(` ${detail.buildId} details`),
      ),
    ),
    facts(detail),
    viewsTable(detail),
    detail.likelyBasis === null
      ? null
      : el(
          "div",
          { class: "callout" },
          el("h3", null, "Why it is at risk"),
          el("p", null, detail.likelyBasis.text),
          el("p", { class: "muted" }, `${detail.likelyBasis.supplier.name}: ${detail.likelyBasis.supplier.text}`),
        ),
    detail.status === "Short"
      ? optionsSection(detail, options, view)
      : detail.optionsNote === null
        ? null
        : el("p", { class: "muted options-note" }, detail.optionsNote),
    partsSection(detail),
  ];
}

function fact(label: Child, value: Child): HTMLDivElement {
  return el("div", { class: "fact" }, el("dt", null, label), el("dd", null, value));
}

function facts(detail: BuildDetailView): HTMLDListElement {
  return el(
    "dl",
    { class: "facts" },
    fact("Partner", detail.partnerLabel),
    fact("Racks", `${detail.racks} x ${detail.rackTypeId} (${detail.rackTypeName})`),
    fact("Site", detail.destSite),
    fact("Priority", `${detail.priority} (1 is highest)`),
    fact("Planned start", detail.plannedStartLabel),
    fact(term("needDate", "detail"), detail.needDateLabel),
    fact(term("kitDays", "detail"), String(detail.kitDays)),
    fact("Site date", detail.siteDateLabel),
  );
}

function lateClass(late: boolean): string | null {
  return late ? "late" : null;
}

function cellLate(cell: DetailViewCell): boolean {
  return cell.noSupplyPart !== null || (cell.daysLate !== null && cell.daysLate > 0);
}

/** The build on promised and on likely dates, side by side. */
function viewsTable(detail: BuildDetailView): HTMLDivElement {
  const cells = [detail.promised, detail.likely];
  const row = (label: Child, value: (cell: DetailViewCell) => Child): HTMLTableRowElement =>
    el(
      "tr",
      null,
      el("th", { scope: "row" }, label),
      cells.map((cell) => el("td", { class: lateClass(cellLate(cell)) }, value(cell))),
    );
  return el(
    "div",
    { class: "table-scroll", "data-scroll-key": "detail-views" },
    el(
      "table",
      { class: "views-table" },
      el(
        "thead",
        null,
        el(
          "tr",
          null,
          el("td", null),
          cells.map((cell) => el("th", { scope: "col" }, cell.viewLabel)),
        ),
      ),
      el(
        "tbody",
        null,
        row("Earliest start", (cell) => cell.earliestStartLabel),
        row("Days late", (cell) => cell.daysLateLabel),
        row("Gating part", (cell) => cell.noSupplyPart ?? (cell.gatingPart === "" ? "None" : cell.gatingPart)),
        row("Projected site date", (cell) => cell.projectedSiteDateLabel),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Fix options
// ---------------------------------------------------------------------------------------------------------------

function optionsSection(detail: BuildDetailView, options: OptionsView | null, view: View): HTMLElement {
  const section = (...children: Child[]): HTMLElement =>
    el(
      "section",
      { class: "options", "aria-labelledby": "options-heading" },
      el("h3", { id: "options-heading" }, "Fix options"),
      ...children,
    );
  if (options === null) return section(el("p", { class: "muted" }, "Calculating the fix options…"));
  if (options.items.length === 0) {
    const reason =
      options.noFixText ??
      (options.noFixReason === undefined ? "No fix found." : `No fix found: ${options.noFixReason}.`);
    return section(el("p", null, reason));
  }
  return section(
    el("p", { class: "muted" }, "Best first. Each effect comes from recalculating a copy of the plan with the option."),
    el(
      "ol",
      { class: "option-list" },
      options.items.map((option) => optionItem(detail.buildId, option, view)),
    ),
  );
}

function optionItem(buildId: string, option: OptionView, view: View): HTMLLIElement {
  const titleId = `option-title-${option.rank}`;
  return el(
    "li",
    { class: "option" },
    el("p", { class: "option-kicker" }, `Option ${option.rank}: ${option.typeLabel}`),
    el("p", { class: "option-title", id: titleId }, option.title),
    el("p", { class: "option-summary" }, option.summary),
    el("ul", { class: "effects", "aria-label": "Effect on each build" }, option.effects.map(effectItem)),
    button(
      {
        class: "btn btn-primary",
        disabled: !view.controls.applyOption,
        "aria-describedby": titleId,
        "data-key": `option:apply:${option.optionId}`,
      },
      () => view.actions.applyOption(buildId, option),
      `Apply option ${option.rank}`,
    ),
  );
}

function effectItem(effect: EffectView): HTMLLIElement {
  return el(
    "li",
    null,
    el("strong", null, effect.buildId),
    " ",
    pill(effect.before.status, effect.before.statusLabel),
    ` ${effect.before.daysLateLabel}`,
    arrow(),
    pill(effect.after.status, effect.after.statusLabel),
    ` ${effect.after.daysLateLabel}`,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Parts
// ---------------------------------------------------------------------------------------------------------------

function partsSection(detail: BuildDetailView): HTMLElement {
  return el(
    "section",
    { class: "parts", "aria-labelledby": "parts-heading" },
    el("h3", { id: "parts-heading" }, "Parts"),
    el("p", { class: "muted" }, "One row per part in the rack's ", term("bom", "detail"), ", for every rack in the build."),
    el(
      "div",
      { class: "table-scroll", "data-scroll-key": "detail-parts" },
      el(
        "table",
        { class: "parts-table" },
        el(
          "thead",
          null,
          el(
            "tr",
            null,
            el("th", { scope: "col" }, "Part"),
            el("th", { scope: "col", class: "num" }, "Required"),
            el("th", { scope: "col" }, term("needDate", "parts")),
            el("th", { scope: "col" }, term("coveredDate", "parts", { label: "Covered on promised dates" })),
            el("th", { scope: "col" }, "Covered on ", term("likelyDate", "parts")),
            el("th", { scope: "col", class: "supply-col" }, "Stock and ", term("lot", "parts", { align: "end" })),
          ),
        ),
        el("tbody", null, detail.parts.map(partRow)),
      ),
    ),
  );
}

function partRow(part: DetailPartView): HTMLTableRowElement {
  return el(
    "tr",
    { class: part.promised.gating || part.likely.gating ? "is-gating" : null },
    el(
      "th",
      { scope: "row" },
      part.partId,
      el("span", { class: "sub" }, part.description),
      el("span", { class: "sub" }, part.supplierName),
    ),
    el("td", { class: "num" }, part.required.toLocaleString("en-US")),
    el("td", null, part.needDateLabel),
    el("td", null, coverCell(part.promised)),
    el("td", null, coverCell(part.likely)),
    el("td", null, supplyCell(part)),
  );
}

/** The covered date in one view, what covers it, and tags for the gating part and a late part. */
function coverCell(cover: CoverView): Child {
  const tags: Child[] = [];
  if (cover.gating) tags.push(el("span", { class: "tag" }, "Gating part"));
  // With no supply the date label already says "No supply".
  if (cover.late && cover.coveredDate !== null) tags.push(el("span", { class: "tag tag-late" }, "Late"));
  return [
    el("span", { class: lateClass(cover.late) }, cover.coveredDateLabel),
    cover.coveredBy === null ? null : el("span", { class: "sub" }, cover.coveredBy),
    tags.length === 0 ? null : el("span", { class: "tags" }, tags),
  ];
}

function supplyCell(part: DetailPartView): Child {
  // A split order's lots share one date history; show it under the first of them only.
  const shownHistory = new Set<string>();
  const items = part.lots.map((lot) => {
    const showHistory = lot.dateHistory !== null && !shownHistory.has(lot.po);
    if (showHistory) shownHistory.add(lot.po);
    return lotItem(lot, showHistory);
  });
  return [
    el("span", { class: "supply-line" }, `${part.onHand.toLocaleString("en-US")} on hand`),
    items.length === 0 ? null : el("ul", { class: "lot-list" }, items),
  ];
}

function lotItem(lot: DetailLotView, showHistory: boolean): HTMLLIElement {
  return el(
    "li",
    null,
    lotLine(lot),
    lot.pastDueLabel === null ? null : el("span", { class: "tag tag-late" }, lot.pastDueLabel),
    showHistory && lot.dateHistory !== null
      ? el("span", { class: "sub history" }, dateHistoryText(lot.dateHistory))
      : null,
  );
}
