// The weekly review panel (Requirements 13.3, 13.5, 13.11, 13.14, 13.15 and 21.2).
//
// It shows the current or latest Review_Workflow run: a status tag, one sentence about where the run stands, and the
// eight steps with their status as text and color, updated as the workflow reports each one. While the draft waits
// for approval, the draft is in an editable text area with Approve and Reject. After publish, the published text and
// its date show; after a failed step, the step's name and a Run again button. Before any run, the panel says what the
// workflow does and names the last approved review, if there is one.
//
// Like the chat panel, it keeps its own elements instead of being rebuilt on every render:
// - The text area is made once, so typing, its undo history and an IME composition survive every state update. The
//   draft goes in once per review (editorFill), never over the planner's edits.
// - Each step is one <li> updated in place. The list is an aria-live region and each item is atomic, so a screen
//   reader reads "Recalculate: done" when that step finishes, not the whole list. When a new run's steps appear,
//   the list is quiet for a moment, so eight "queued" steps aren't read out.
//
// Run weekly review is in the header (render/header.ts). Approve and Reject call the Plan_Agent directly, and their
// refusals show inside this panel.

import type { Ack, ReviewStepId, ReviewView, StepView } from "../../src/shared/protocol";
import { counterText } from "../chat-state";
import { renderMarkdown } from "../markdown";
import {
  decisionControls,
  editorFill,
  REVIEW_TEXT,
  reviewDisplay,
  reviewOverLimitText,
  stepClass,
  toneClass,
  type ReviewDisplay,
} from "../review-state";
import { ackNotice, TEXT } from "../ui-state";
import type { TryCall } from "./chat";
import { confirmAction } from "./dialogs";
import { button, el, fill, srOnly } from "./dom";
import { focusSoon } from "./focus";
import type { View } from "./types";

export interface ReviewDeps {
  call: TryCall;
  /** Schedules a render of the whole page, which calls update(). */
  requestRender(): void;
}

/** How long the step list stays quiet for screen readers while a new run's steps appear. */
const QUIET_MS = 300;

/** The default limit, until the first review says otherwise: the agent's MAX_FINAL_TEXT_CHARS. */
const DEFAULT_MAX_FINAL = 4000;

interface StepNode {
  li: HTMLLIElement;
  status: HTMLSpanElement;
  key: string;
}

export class ReviewPanel {
  private readonly root: HTMLElement;
  private readonly deps: ReviewDeps;
  private view: View | null = null;
  private review: ReviewView | null = null;

  /** The review whose draft is in the text area. */
  private filledFor: string | null = null;
  /** An Approve or Reject from this tab is running. */
  private pending = false;
  private note = "";
  /** The review the step items were made for. */
  private stepsFor: string | null = null;
  private readonly stepNodes = new Map<ReviewStepId, StepNode>();
  private publishedKey = "";
  private max = DEFAULT_MAX_FINAL;

  // Elements.
  private readonly tag: HTMLSpanElement;
  private readonly meta: HTMLParagraphElement;
  private readonly message: HTMLParagraphElement;
  private readonly intro: HTMLParagraphElement;
  private readonly runAgain: HTMLButtonElement;
  private readonly stepsBlock: HTMLDivElement;
  private readonly stepList: HTMLOListElement;
  private readonly editor: HTMLDivElement;
  private readonly draftNote: HTMLParagraphElement;
  private readonly textarea: HTMLTextAreaElement;
  private readonly counter: HTMLParagraphElement;
  private readonly limit: HTMLParagraphElement;
  private readonly approveButton: HTMLButtonElement;
  private readonly rejectButton: HTMLButtonElement;
  private readonly published: HTMLDivElement;
  private readonly noteLine: HTMLParagraphElement;

  constructor(root: HTMLElement, deps: ReviewDeps) {
    this.root = root;
    this.deps = deps;

    this.tag = el("span", { class: "review-tag", hidden: true });
    this.meta = el("p", { class: "review-meta muted" });
    this.message = el("p", { class: "review-message" });
    this.intro = el("p", { class: "review-intro muted" }, REVIEW_TEXT.intro);
    this.runAgain = button(
      { class: "btn btn-primary", hidden: true, "data-key": "review:run-again" },
      () => this.view?.actions.runReview(),
      REVIEW_TEXT.runAgain,
    );

    this.stepList = el("ol", {
      class: "steps",
      "aria-labelledby": "review-steps-heading",
      "aria-live": "polite",
    });
    this.stepsBlock = el(
      "div",
      { class: "steps-block", hidden: true },
      el("h3", { id: "review-steps-heading" }, REVIEW_TEXT.stepsHeading),
      this.stepList,
    );

    this.draftNote = el("p", { class: "draft-note", hidden: true });
    this.textarea = el("textarea", {
      id: "review-draft",
      class: "review-input",
      rows: 14,
      spellcheck: "true",
      "data-key": "review:draft",
      "aria-describedby": "review-draft-hint review-counter review-limit",
    });
    this.textarea.addEventListener("input", () => this.syncEditor());
    this.counter = el("p", { id: "review-counter", class: "chat-counter" });
    this.limit = el("p", { id: "review-limit", class: "chat-limit", role: "status" });
    this.rejectButton = button(
      { class: "btn", "data-key": "review:reject" },
      () => void this.reject(),
      REVIEW_TEXT.reject,
    );
    this.approveButton = button(
      { class: "btn btn-primary", "data-key": "review:approve" },
      () => void this.approve(),
      REVIEW_TEXT.approve,
    );
    this.editor = el(
      "div",
      { class: "review-editor", hidden: true },
      el("h3", null, REVIEW_TEXT.draftLabel),
      this.draftNote,
      el("label", { for: "review-draft", class: "composer-label" }, "Review text"),
      el("p", { id: "review-draft-hint", class: "chat-hint review-hint" }, REVIEW_TEXT.draftHint),
      this.textarea,
      el(
        "div",
        { class: "composer-bar" },
        this.counter,
        el("div", { class: "review-actions" }, this.rejectButton, this.approveButton),
      ),
      this.limit,
    );

    this.published = el("div", { class: "review-published", hidden: true });
    this.noteLine = el("p", { class: "review-note", role: "status" });

    fill(
      root,
      el(
        "div",
        { class: "review-head" },
        el("h2", { id: "review-heading", tabindex: "-1", "data-key": "review:heading" }, REVIEW_TEXT.heading),
        this.tag,
      ),
      this.meta,
      this.message,
      this.intro,
      this.runAgain,
      this.stepsBlock,
      this.editor,
      this.published,
      this.noteLine,
    );
  }

  /** Brings the panel up to date with the view. main.ts calls it on every render. */
  update(view: View): void {
    this.view = view;
    const { state } = view;
    const visible = state.plan !== null;
    this.root.hidden = !visible;
    if (!visible) {
      this.review = null;
      this.note = "";
      return;
    }
    const review = state.review;
    if (review?.reviewId !== this.review?.reviewId) this.note = "";
    this.review = review;
    if (review !== null) this.max = review.maxFinalChars;

    const display = reviewDisplay(review, state.memory.lastReview);
    this.syncHead(display);
    this.syncSteps(review, display.steps);
    this.syncPublished(display);

    const fillNow = editorFill(this.filledFor, review);
    if (fillNow.fill) {
      this.textarea.value = fillNow.text;
      this.filledFor = fillNow.reviewId;
    }
    this.editor.hidden = !display.showEditor;
    this.draftNote.textContent = display.draftNote ?? "";
    this.draftNote.hidden = display.draftNote === null;
    this.syncEditor();

    this.runAgain.hidden = !display.runAgain;
    this.runAgain.disabled = !view.controls.runReview;
    this.noteLine.textContent = this.note;
  }

  private syncHead(display: ReviewDisplay): void {
    if (display.status === null) {
      this.tag.hidden = true;
      this.tag.textContent = "";
    } else {
      this.tag.hidden = false;
      this.tag.className = toneClass(display.status.tone);
      this.tag.textContent = display.status.label;
    }
    this.meta.textContent = display.meta ?? "";
    this.meta.hidden = display.meta === null;
    this.message.textContent = display.message;
    this.intro.hidden = !display.showIntro;
  }

  /** One <li> per step, updated in place. A new run gets new items, with the live region quiet meanwhile. */
  private syncSteps(review: ReviewView | null, steps: readonly StepView[]): void {
    this.stepsBlock.hidden = steps.length === 0;
    const runId = review?.reviewId ?? null;
    if (runId !== this.stepsFor) {
      this.stepsFor = runId;
      this.stepNodes.clear();
      this.stepList.setAttribute("aria-live", "off");
      fill(this.stepList);
      setTimeout(() => this.stepList.setAttribute("aria-live", "polite"), QUIET_MS);
    }
    for (const step of steps) {
      let node = this.stepNodes.get(step.id);
      if (node === undefined) {
        const status = el("span", { class: "step-status" });
        const li = el(
          "li",
          { class: "step", "aria-atomic": "true" },
          el("span", { class: "step-label" }, step.label),
          srOnly(": "),
          status,
        );
        node = { li, status, key: "" };
        this.stepNodes.set(step.id, node);
        this.stepList.appendChild(li);
      }
      const key = `${step.status}|${step.statusLabel}`;
      if (node.key !== key) {
        node.key = key;
        node.li.className = `step ${stepClass(step.status)}`;
        node.status.textContent = step.statusLabel;
      }
    }
  }

  private syncPublished(display: ReviewDisplay): void {
    const published = display.published;
    const key = published === null ? "" : JSON.stringify(published);
    if (key === this.publishedKey) return;
    this.publishedKey = key;
    this.published.hidden = published === null;
    if (published === null) {
      fill(this.published);
      return;
    }
    fill(
      this.published,
      el("h3", null, REVIEW_TEXT.publishedHeading),
      published.dateLabel === null ? null : el("p", { class: "muted" }, `Approved and published on ${published.dateLabel}.`),
      el("div", { class: "review-text" }, renderMarkdown(published.text)),
    );
  }

  /** The counter, the limit line and the buttons, from the text area's current text. */
  private syncEditor(): void {
    const view = this.view;
    const text = this.textarea.value;
    const controls = decisionControls({
      phase: view?.phase ?? "connecting",
      canApprove: this.review?.canApprove === true,
      text,
      max: this.max,
      pending: this.pending,
    });
    fill(this.counter, counterText(text.length, this.max), srOnly(" characters"));
    this.counter.classList.toggle("is-over", controls.over);
    this.limit.textContent = controls.over ? reviewOverLimitText(this.max) : "";
    if (controls.over) this.textarea.setAttribute("aria-invalid", "true");
    else this.textarea.removeAttribute("aria-invalid");
    this.approveButton.disabled = !controls.approve;
    this.rejectButton.disabled = !controls.reject;
  }

  private async approve(): Promise<void> {
    const review = this.review;
    const finalText = this.textarea.value;
    if (review === null || this.pending) return;
    this.pending = true;
    this.note = "";
    this.deps.requestRender();
    const ack = await this.deps.call("approveReview", { reviewId: review.reviewId, finalText });
    this.finish(ack);
  }

  private async reject(): Promise<void> {
    const review = this.review;
    if (review === null || this.pending) return;
    const confirmed = await confirmAction({
      title: REVIEW_TEXT.rejectTitle,
      text: REVIEW_TEXT.rejectText,
      confirmLabel: REVIEW_TEXT.rejectConfirm,
      destructive: true,
    });
    // The review may have moved on while the dialog was open.
    if (!confirmed || this.pending || this.review?.reviewId !== review.reviewId) return;
    this.pending = true;
    this.note = "";
    this.deps.requestRender();
    const ack = await this.deps.call("rejectReview", { reviewId: review.reviewId });
    this.finish(ack);
  }

  /** After Approve or Reject: the refusal under the panel, or focus on the heading to read the new status. */
  private finish(ack: Ack | null): void {
    this.pending = false;
    if (ack === null) this.note = TEXT.callFailed;
    else this.note = ackNotice(ack) ?? "";
    if (ack !== null && ack.ok) focusSoon("review:heading");
    this.deps.requestRender();
  }
}
