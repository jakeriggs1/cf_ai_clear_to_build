// The "What I understood" change card in the chat panel (Requirements 7.12, 8.1, 8.4 and 16.3).
//
// Shown as a summary, the card lists each change in plain words with its failed checks under it, then Apply (off
// until every check passes), Edit and Discard. Edit swaps the summary for a form: one fieldset per change with a
// type list and the fields of that type (dates as date inputs, quantities as whole-number inputs), Save and Cancel.
// The form's values live in the chat panel (render/chat.ts), so a re-render while editing keeps what was typed.
//
// Every control carries a data-key, so render/focus.ts puts focus back after a rebuild.

import type { CardView, CheckView } from "../../src/shared/protocol";
import {
  cardChecks,
  CHANGE_TYPE_OPTIONS,
  CHAT_TEXT,
  checksFor,
  fieldsFor,
  MAX_SPLITS,
  MIN_SPLITS,
  type ChangeForm,
  type ChangeType,
  type FieldSpec,
  type FormError,
} from "../chat-state";
import { button, el, srOnly, type Child } from "./dom";

/** The card's source text when it was started with manualCard (the agent's MANUAL_SOURCE_TEXT). */
const MANUAL_SOURCE_TEXT = "Entered by hand";

export interface CardModel {
  card: CardView;
  /** The Edit form's changes while editing, otherwise null. */
  forms: ChangeForm[] | null;
  /** Apply, Save and Discard need an open connection, an idle agent and no card call already running. */
  enabled: boolean;
  /** The refusal of the last card call, or "". */
  note: string;
  /** Problems the form found before calling editCard. */
  errors: FormError[];
  /** Whether the source text is unfolded. */
  sourceOpen: boolean;
}

export interface CardHandlers {
  apply(): void;
  discard(): void;
  edit(): void;
  cancel(): void;
  save(): void;
  toggleSource(open: boolean): void;
  setType(index: number, type: ChangeType): void;
  addSplit(index: number): void;
  removeSplit(index: number, row: number): void;
  /** Keeps what was typed. `field` is a FieldKey or "splits.1.qty"; `unreadable` when a number input can't be read. */
  input(index: number, field: string, value: string, unreadable: boolean): void;
}

/** The data-key of the control for a form field, for focus. */
export function fieldKey(index: number, field: string): string {
  return `card:${index}:${field}`;
}

export function renderCard(model: CardModel, on: CardHandlers): HTMLElement {
  return el(
    "section",
    { class: "card", "aria-labelledby": "card-heading" },
    el(
      "h3",
      { id: "card-heading", class: "card-heading", tabindex: "-1", "data-key": "card:heading" },
      CHAT_TEXT.cardHeading,
    ),
    source(model, on),
    model.forms === null ? summary(model, on) : editForm(model, model.forms, on),
  );
}

function source(model: CardModel, on: CardHandlers): Child {
  const { card } = model;
  if (card.sourceText.trim() === "") return null;
  if (card.sourceText === MANUAL_SOURCE_TEXT) return el("p", { class: "muted card-source" }, CHAT_TEXT.cardManual);
  const details = el(
    "details",
    { class: "card-source" },
    el("summary", { "data-key": "card:source" }, CHAT_TEXT.cardSource),
    el("p", { class: "card-source-text" }, card.sourceTruncated ? `${card.sourceText}…` : card.sourceText),
  );
  details.open = model.sourceOpen;
  details.addEventListener("toggle", () => on.toggleSource(details.open));
  return details;
}

function checkList(checks: readonly CheckView[]): Child {
  if (checks.length === 0) return null;
  return el(
    "ul",
    { class: "card-checks" },
    checks.map((check) => el("li", null, el("span", { class: "check-tag" }, "Check failed"), " ", check.message)),
  );
}

function note(text: string): Child {
  return text === "" ? null : el("p", { class: "card-note", role: "alert" }, text);
}

// ---------------------------------------------------------------------------------------------------------------
// The summary
// ---------------------------------------------------------------------------------------------------------------

function summary(model: CardModel, on: CardHandlers): Child[] {
  const { card } = model;
  const hintId = "card-apply-hint";
  return [
    el(
      "ol",
      { class: "card-lines", "aria-label": "Changes" },
      card.lines.map((line, i) => el("li", null, el("p", { class: "card-line" }, line), checkList(checksFor(card, i)))),
    ),
    checkList(cardChecks(card)),
    card.applyEnabled ? null : el("p", { id: hintId, class: "card-hint" }, CHAT_TEXT.applyOff),
    el(
      "div",
      { class: "card-actions" },
      button(
        {
          class: "btn btn-primary",
          disabled: !card.applyEnabled || !model.enabled,
          "aria-describedby": card.applyEnabled ? null : hintId,
          "data-key": "card:apply",
        },
        () => on.apply(),
        "Apply",
      ),
      // Edit only opens the form, so it works while the agent is busy or the connection is down; Save waits.
      button({ class: "btn", "data-key": "card:edit" }, () => on.edit(), "Edit"),
      button({ class: "btn", disabled: !model.enabled, "data-key": "card:discard" }, () => on.discard(), "Discard"),
    ),
    note(model.note),
  ];
}

// ---------------------------------------------------------------------------------------------------------------
// The Edit form
// ---------------------------------------------------------------------------------------------------------------

function editForm(model: CardModel, forms: readonly ChangeForm[], on: CardHandlers): HTMLFormElement {
  const form = el(
    "form",
    { class: "card-form", novalidate: true, "aria-describedby": "card-edit-lead" },
    el("p", { id: "card-edit-lead", class: "muted" }, CHAT_TEXT.editLead),
    forms.map((change, i) => changeFieldset(model, change, i, forms.length, on)),
    checkList(cardChecks(model.card)),
    errorList(model.errors),
    el(
      "div",
      { class: "card-actions" },
      el("button", { type: "submit", class: "btn btn-primary", disabled: !model.enabled, "data-key": "card:save" }, "Save"),
      button({ class: "btn", "data-key": "card:cancel" }, () => on.cancel(), "Cancel"),
    ),
    note(model.note),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    on.save();
  });
  return form;
}

function errorList(errors: readonly FormError[]): Child {
  if (errors.length === 0) return null;
  return el(
    "div",
    { class: "form-errors", role: "alert" },
    el("p", null, "Fix these, then save:"),
    el(
      "ul",
      null,
      errors.map((e) => el("li", null, e.message)),
    ),
  );
}

function field(id: string, label: Child, control: HTMLElement): HTMLDivElement {
  return el("div", { class: "field" }, el("label", { for: id }, label), control);
}

function changeFieldset(
  model: CardModel,
  change: ChangeForm,
  index: number,
  count: number,
  on: CardHandlers,
): HTMLFieldSetElement {
  const prefix = `card-${index}`;
  const typeId = `${prefix}-type`;
  const select = el(
    "select",
    { id: typeId, "data-key": fieldKey(index, "type") },
    CHANGE_TYPE_OPTIONS.map((option) => {
      const node = el("option", null, option.label);
      node.value = option.type;
      node.selected = option.type === change.type;
      return node;
    }),
  );
  select.addEventListener("change", () => on.setType(index, select.value as ChangeType));

  const { fields, splits } = fieldsFor(change.type);
  const invalid = new Set(model.errors.filter((e) => e.index === index).map((e) => e.field));
  return el(
    "fieldset",
    { class: "change-fields" },
    el("legend", null, count === 1 ? "The change" : `Change ${index + 1}`),
    field(typeId, "What changes", select),
    el(
      "div",
      { class: "field-grid" },
      fields.map((spec) => inputField(prefix, index, spec, change, invalid, on)),
    ),
    splits ? splitFields(prefix, index, change, invalid, on) : null,
    checkList(checksFor(model.card, index)),
  );
}

/** An input for one field: type text, date, or number with min 1 and step 1. */
function fieldInput(
  id: string,
  kind: FieldSpec["input"],
  key: string,
  value: string,
  invalid: boolean,
  maxLength?: number,
): HTMLInputElement {
  const number = kind === "number";
  const input = el("input", {
    id,
    type: kind,
    "data-key": key,
    min: number ? "1" : null,
    step: number ? "1" : null,
    inputmode: number ? "numeric" : null,
    maxlength: maxLength ?? null,
    autocomplete: "off",
    spellcheck: kind === "text" ? "false" : null,
    "aria-invalid": invalid ? "true" : null,
  });
  // A date input drops a value that isn't a real YYYY-MM-DD date, which leaves the field empty.
  input.value = value;
  return input;
}

function inputField(
  prefix: string,
  index: number,
  spec: FieldSpec,
  change: ChangeForm,
  invalid: ReadonlySet<string>,
  on: CardHandlers,
): HTMLDivElement {
  const id = `${prefix}-${spec.key.replace(".", "-")}`;
  const input = fieldInput(
    id,
    spec.input,
    fieldKey(index, spec.key),
    change.values[spec.key] ?? "",
    invalid.has(spec.key),
    spec.maxLength,
  );
  input.addEventListener("input", () => on.input(index, spec.key, input.value, input.validity.badInput));
  return field(id, [spec.label, spec.optional === true ? el("span", { class: "optional" }, " (optional)") : null], input);
}

function splitFields(
  prefix: string,
  index: number,
  change: ChangeForm,
  invalid: ReadonlySet<string>,
  on: CardHandlers,
): HTMLFieldSetElement {
  const rows = change.splits;
  return el(
    "fieldset",
    { class: "split-fields" },
    el("legend", null, "Deliveries"),
    el(
      "ol",
      { class: "split-list" },
      rows.map((row, r) => {
        const n = r + 1;
        const qtyField = `splits.${r}.qty`;
        const dateField = `splits.${r}.date`;
        const qtyId = `${prefix}-split-${r}-qty`;
        const dateId = `${prefix}-split-${r}-date`;
        const qty = fieldInput(qtyId, "number", fieldKey(index, qtyField), row.qty, invalid.has(qtyField));
        qty.addEventListener("input", () => on.input(index, qtyField, qty.value, qty.validity.badInput));
        const date = fieldInput(dateId, "date", fieldKey(index, dateField), row.date, invalid.has(dateField));
        date.addEventListener("input", () => on.input(index, dateField, date.value, false));
        return el(
          "li",
          { class: "split-row" },
          field(qtyId, `Delivery ${n} quantity`, qty),
          field(dateId, `Delivery ${n} date`, date),
          rows.length > MIN_SPLITS
            ? button(
                { class: "btn btn-small split-remove", "data-key": fieldKey(index, `split-remove:${r}`) },
                () => on.removeSplit(index, r),
                "Remove",
                srOnly(` delivery ${n}`),
              )
            : null,
        );
      }),
    ),
    rows.length < MAX_SPLITS
      ? button(
          { class: "btn btn-small", "data-key": fieldKey(index, "split-add") },
          () => on.addSplit(index),
          "Add a delivery",
        )
      : null,
  );
}
