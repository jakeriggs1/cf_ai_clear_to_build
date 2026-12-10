// The chat panel (Requirements 8.1, 8.4, 9.5 to 9.7, 10.5, 10.6, 15.3, 16.2, 17.4, 17.5, 21.1 and 21.2).
//
// Unlike the other panels, the chat panel is not rebuilt from scratch on each render:
// - The chat box is made once and kept, so typing, the undo history and an IME composition survive every state
//   update and every streamed piece of text.
// - The message log is updated in place: one <li> per message, rebuilt only when that message changes, and new
//   messages are appended. The log is an aria-live region (role "log"), so only the new or changed message is
//   announced. While a reply streams, the log is marked aria-busy, so a screen reader reads the reply once it is
//   complete instead of piece by piece. When the history is read in after connecting, the log is briefly quiet, so
//   the old messages are not read out.
// - The change card is rebuilt when the card, its edit state or the enabled controls change. The Edit form's values
//   are kept here, so a rebuild keeps what was typed.
//
// The log stays scrolled to the newest message unless the reader has scrolled up. Messages arrive as broadcasts
// (render() is then scheduled by main.ts) and from getChat() on every connect. A reset clears the chat on the
// server without a broadcast, so the panel clears its list when the plan goes away, and reads the history again
// after Load sample.
//
// Text from the server and the model goes in as text nodes only: model text through renderMarkdown, the planner's
// own text with textContent (its line breaks kept by CSS white-space: pre-wrap).

import type {
  Ack,
  CallableArgs,
  CallableName,
  CallableResults,
  ChangeFields,
  ChatMessage,
  ServerMessage,
} from "../../src/shared/protocol";
import {
  aiNoticeShown,
  applyServerMessage,
  buildEditPayload,
  canSend,
  CHAT_TEXT,
  counterText,
  emptyChangeForm,
  formFromChange,
  isSendShortcut,
  isShown,
  MAX_INPUT_CHARS,
  MAX_SPLITS,
  mergeHistory,
  MIN_SPLITS,
  modelUnavailableText,
  overLimitText,
  replacedNote,
  unverifiedNote,
  type ChangeForm,
  type ChatEntry,
  type FieldKey,
  type FormError,
} from "../chat-state";
import { renderMarkdown } from "../markdown";
import { ackNotice, TEXT } from "../ui-state";
import { fieldKey, renderCard, type CardHandlers } from "./card";
import { button, el, fill, srOnly } from "./dom";
import { focusSoon } from "./focus";
import type { View } from "./types";

/** Runs a callable. Resolves with its result, or null when the call itself failed (timeout, connection lost). */
export type TryCall = <K extends CallableName>(name: K, args: CallableArgs[K]) => Promise<CallableResults[K] | null>;

export interface ChatDeps {
  call: TryCall;
  /** Schedules a render of the whole page, which calls update(). */
  requestRender(): void;
}

/** How close to the bottom, in pixels, still counts as reading the newest message. */
const BOTTOM_SLACK = 32;

/** How long the log stays quiet for screen readers while the history is read in. */
const QUIET_MS = 300;

function nothingFocused(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
}

function isChatMessage(value: unknown): value is ChatMessage {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  return (
    typeof m.id === "string" &&
    typeof m.text === "string" &&
    typeof m.createdAt === "number" &&
    typeof m.kind === "string" &&
    (m.role === "user" || m.role === "assistant")
  );
}

/** The parts of a message that change what its <li> shows. */
function signature(entry: ChatEntry): string {
  return JSON.stringify([entry.role, entry.kind, entry.text, entry.streaming, entry.notice ?? null, entry.meta ?? null]);
}

/** Fills one message's <li>: who wrote it, the text, and the notes on a replaced or unverified reply. */
function fillMessage(li: HTMLLIElement, entry: ChatEntry): void {
  const isNotice = entry.role === "assistant" && entry.kind === "notice";
  const role = entry.role === "user" ? "msg-user" : isNotice ? "msg-notice" : "msg-assistant";
  li.className = `msg ${role}${entry.streaming ? " is-streaming" : ""}`;
  const who = entry.role === "user" ? "You" : isNotice ? "Notice" : "Assistant";
  let body: HTMLElement;
  if (entry.role === "user") body = el("p", { class: "msg-plain" }, entry.text);
  else if (entry.text === "") body = el("p", { class: "msg-status" }, CHAT_TEXT.writing);
  else body = el("div", { class: "msg-text" }, renderMarkdown(entry.text));
  const replaced = entry.role === "assistant" ? replacedNote(entry) : null;
  const unverified = entry.role === "assistant" ? unverifiedNote(entry.meta?.unverifiedNumbers) : null;
  fill(
    li,
    el("p", { class: "msg-who" }, who),
    body,
    entry.streaming && entry.text !== "" ? el("p", { class: "msg-status" }, CHAT_TEXT.writing) : null,
    replaced === null ? null : el("p", { class: "msg-flag" }, replaced),
    unverified === null ? null : el("p", { class: "msg-flag msg-flag-warn" }, unverified),
  );
}

export class ChatPanel {
  private readonly deps: ChatDeps;
  private view: View | null = null;

  // The message log.
  private entries: readonly ChatEntry[] = [];
  private readonly nodes = new Map<string, { li: HTMLLIElement; sig: string }>();
  /** The ids broadcasts touched while a getChat call runs, or null when none runs. */
  private touched: Set<string> | null = null;
  private fetchGeneration = 0;
  /** True while the reader is at the newest message. */
  private stick = true;
  private quietNextSync = false;

  // The chat box.
  private sending = false;
  private composerNote = "";
  private aiTimerFor: number | null = null;
  private aiTimer: ReturnType<typeof setTimeout> | null = null;
  private chipsKey = "";

  // The change card.
  private cardId: string | null = null;
  private forms: ChangeForm[] | null = null;
  private formRevision = 0;
  private formErrors: FormError[] = [];
  private cardBusy = false;
  private cardNote = "";
  private sourceOpen = false;
  private cardKey = "";
  /** Set by Apply and Discard: once the card goes away, focus moves to the chat box if it is nowhere else. */
  private refocusBoxAfterCard = false;

  // Elements.
  private readonly log: HTMLDivElement;
  private readonly list: HTMLOListElement;
  private readonly empty: HTMLParagraphElement;
  private readonly thinking: HTMLParagraphElement;
  private readonly cardSlot: HTMLDivElement;
  private readonly aiText: HTMLParagraphElement;
  private readonly manualButton: HTMLButtonElement;
  private readonly textarea: HTMLTextAreaElement;
  private readonly counter: HTMLParagraphElement;
  private readonly limit: HTMLParagraphElement;
  private readonly sendButton: HTMLButtonElement;
  private readonly note: HTMLParagraphElement;
  private readonly pasteButton: HTMLButtonElement;
  private readonly chips: HTMLUListElement;
  private readonly chipsBlock: HTMLDivElement;

  constructor(root: HTMLElement, deps: ChatDeps) {
    this.deps = deps;

    this.list = el("ol", { class: "chat-list" });
    this.empty = el("p", { class: "chat-empty muted" });
    this.log = el(
      "div",
      {
        class: "chat-log",
        role: "log",
        "aria-live": "polite",
        "aria-label": "Chat messages",
        tabindex: "0",
        "data-scroll-key": "chat-log",
      },
      this.empty,
      this.list,
    );
    this.log.addEventListener("scroll", () => {
      this.stick = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight <= BOTTOM_SLACK;
    });
    // Text rewraps when the window or the log changes size; keep the newest message in view if it was.
    const keepNewest = new ResizeObserver(() => {
      if (this.stick) this.log.scrollTop = this.log.scrollHeight;
    });
    keepNewest.observe(this.log);
    keepNewest.observe(this.list);

    this.thinking = el("p", { class: "chat-thinking", role: "status" });
    this.cardSlot = el("div", { class: "card-slot", hidden: true });

    this.aiText = el("p", { class: "chat-ai-text", role: "status" });
    this.manualButton = button(
      { class: "btn btn-small", hidden: true, "data-key": "chat:manual" },
      () => void this.startManualCard(),
      CHAT_TEXT.manualCard,
    );

    this.textarea = el("textarea", {
      id: "chat-input",
      class: "chat-input",
      rows: 5,
      spellcheck: "true",
      "data-key": "chat:input",
      "aria-describedby": "chat-counter chat-limit chat-hint",
      "aria-keyshortcuts": "Control+Enter Meta+Enter",
    });
    this.textarea.addEventListener("input", () => this.syncComposer());
    this.textarea.addEventListener("keydown", (event) => {
      if (isSendShortcut(event)) {
        event.preventDefault();
        void this.send();
      }
    });

    this.counter = el("p", { id: "chat-counter", class: "chat-counter" });
    this.limit = el("p", { id: "chat-limit", class: "chat-limit", role: "status" });
    this.sendButton = el("button", { type: "submit", class: "btn btn-primary", "data-key": "chat:send" }, "Send");
    this.note = el("p", { class: "chat-note", role: "status" });

    this.pasteButton = button(
      { class: "btn", "data-key": "chat:paste" },
      () => this.fillBox(this.view?.state.plan?.sampleEmail ?? ""),
      CHAT_TEXT.pasteSample,
    );
    this.chips = el("ul", { class: "chips", "aria-labelledby": "chips-label" });
    this.chipsBlock = el(
      "div",
      { class: "chips-block" },
      el("p", { id: "chips-label", class: "chips-label" }, CHAT_TEXT.suggestions),
      this.chips,
    );

    const composer = el(
      "form",
      { class: "composer", novalidate: true },
      el("div", { class: "chat-ai" }, this.aiText, this.manualButton),
      el("label", { for: "chat-input", class: "composer-label" }, CHAT_TEXT.inputLabel),
      this.textarea,
      el("div", { class: "composer-bar" }, this.counter, this.sendButton),
      this.limit,
      el("p", { id: "chat-hint", class: "chat-hint" }, CHAT_TEXT.sendHint),
      this.note,
      el("div", { class: "suggestions" }, this.pasteButton, this.chipsBlock),
    );
    composer.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.send();
    });

    fill(root, el("h2", { id: "chat-heading" }, "Chat"), this.log, this.thinking, this.cardSlot, composer);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Messages
  // -------------------------------------------------------------------------------------------------------------

  /** Takes a broadcast: chat messages go into the log, notices (rate limits) go under the chat box. */
  receive(message: ServerMessage): void {
    if (message.type === "notice") {
      this.composerNote = message.text;
      this.deps.requestRender();
      return;
    }
    const next = applyServerMessage(this.entries, message, Date.now());
    if (next === this.entries) return;
    this.entries = next;
    this.touched?.add(message.type === "chat-delta" ? message.messageId : message.message.id);
    this.deps.requestRender();
  }

  /** Reads the last 100 messages (Requirement 15.3). Called on every connect and after Load sample. */
  async loadHistory(): Promise<void> {
    const generation = ++this.fetchGeneration;
    const touched = new Set<string>();
    this.touched = touched;
    const fetched = await this.deps.call("getChat", undefined);
    if (generation !== this.fetchGeneration) return;
    this.touched = null;
    if (!Array.isArray(fetched)) return;
    const live = this.entries.filter((e) => touched.has(e.id));
    this.entries = mergeHistory(fetched.filter(isChatMessage), live, Date.now());
    this.stick = true;
    this.quietNextSync = true;
    this.deps.requestRender();
  }

  private clearChat(): void {
    this.fetchGeneration++;
    this.touched = null;
    this.entries = [];
    this.stick = true;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------------------------------------------

  /** Brings the panel up to date with the view. main.ts calls it on every render. */
  update(view: View): void {
    const previous = this.view;
    this.view = view;
    const { state } = view;
    if (previous !== null) {
      if (previous.state.plan !== null && state.plan === null) this.clearChat();
      else if (previous.state.busy === "loading" && state.busy !== "loading") void this.loadHistory();
    }

    this.syncLog();
    const streaming = this.entries.some((e) => e.streaming);
    this.thinking.textContent = state.busy === "thinking" && !streaming ? CHAT_TEXT.thinking : "";
    this.syncCard();
    this.syncComposer();
  }

  private syncLog(): void {
    const shown = this.entries.filter(isShown);
    const hasPlan = this.view?.state.plan !== null;
    this.empty.textContent = shown.length > 0 ? "" : hasPlan ? CHAT_TEXT.empty : CHAT_TEXT.noPlan;
    this.empty.hidden = shown.length > 0;

    const quiet = this.quietNextSync;
    this.quietNextSync = false;
    if (quiet) this.log.setAttribute("aria-live", "off");

    const keep = new Set(shown.map((e) => e.id));
    for (const [id, node] of this.nodes) {
      if (keep.has(id)) continue;
      node.li.remove();
      this.nodes.delete(id);
    }
    let changed = false;
    shown.forEach((entry, i) => {
      let node = this.nodes.get(entry.id);
      if (node === undefined) {
        node = { li: el("li"), sig: "" };
        this.nodes.set(entry.id, node);
      }
      const sig = signature(entry);
      if (node.sig !== sig) {
        fillMessage(node.li, entry);
        node.sig = sig;
        changed = true;
      }
      const current = this.list.children.item(i);
      if (current !== node.li) {
        this.list.insertBefore(node.li, current);
        changed = true;
      }
    });

    this.log.setAttribute("aria-busy", shown.some((e) => e.streaming) ? "true" : "false");
    if (quiet) setTimeout(() => this.log.setAttribute("aria-live", "polite"), QUIET_MS);
    if (changed && this.stick) this.log.scrollTop = this.log.scrollHeight;
  }

  // -------------------------------------------------------------------------------------------------------------
  // The chat box
  // -------------------------------------------------------------------------------------------------------------

  private syncComposer(): void {
    const view = this.view;
    const text = this.textarea.value;
    const over = text.length > MAX_INPUT_CHARS;
    fill(this.counter, counterText(text.length), srOnly(" characters"));
    this.counter.classList.toggle("is-over", over);
    this.limit.textContent = over ? overLimitText() : "";
    if (over) this.textarea.setAttribute("aria-invalid", "true");
    else this.textarea.removeAttribute("aria-invalid");
    this.note.textContent = this.composerNote;
    if (view === null) {
      this.sendButton.disabled = true;
      return;
    }

    const { state, phase } = view;
    this.sendButton.disabled = !canSend({
      text,
      phase,
      hasPlan: state.plan !== null,
      busy: state.busy,
      sending: this.sending,
    });

    // The model-unavailable notice (Requirement 16.2), and the way to fill in a change by hand (Requirement 16.3).
    const now = Date.now();
    const aiDown = aiNoticeShown(state.ai, now);
    this.aiText.textContent = aiDown ? modelUnavailableText(state.ai) : "";
    this.manualButton.hidden = !(aiDown && state.plan !== null && state.pendingCard === null);
    this.manualButton.disabled = !(phase === "open" && state.busy === null && !this.cardBusy);
    this.watchAiUntil(aiDown ? state.ai.until : undefined, now);

    const chips = state.plan?.chips ?? [];
    const sample = state.plan?.sampleEmail ?? "";
    this.pasteButton.hidden = sample === "";
    const key = JSON.stringify(chips);
    if (key !== this.chipsKey) {
      this.chipsKey = key;
      fill(
        this.chips,
        chips.map((chip, i) =>
          el("li", null, button({ class: "chip", "data-key": `chat:chip:${i}` }, () => this.fillBox(chip), chip)),
        ),
      );
    }
    this.chipsBlock.hidden = chips.length === 0;
  }

  /** Renders again once the model is expected back, so the notice goes away by itself. */
  private watchAiUntil(until: number | undefined, now: number): void {
    if (until === undefined || until === this.aiTimerFor) return;
    if (this.aiTimer !== null) clearTimeout(this.aiTimer);
    this.aiTimerFor = until;
    this.aiTimer = setTimeout(
      () => {
        this.aiTimer = null;
        this.deps.requestRender();
      },
      Math.max(0, until - now) + 250,
    );
  }

  /** Puts a chip's text or the sample email in the chat box, ready to send (Requirements 9.6 and 9.7). */
  private fillBox(text: string): void {
    if (text === "") return;
    this.textarea.value = text;
    this.composerNote = "";
    this.textarea.focus();
    this.textarea.setSelectionRange(text.length, text.length);
    this.syncComposer();
  }

  /**
   * Sends the box's text. The box is cleared at once; when the agent refuses the message or the call fails, the
   * text is put back (unless something new was typed) with the reason under the box.
   */
  private async send(): Promise<void> {
    const view = this.view;
    const text = this.textarea.value;
    if (
      view === null ||
      !canSend({
        text,
        phase: view.phase,
        hasPlan: view.state.plan !== null,
        busy: view.state.busy,
        sending: this.sending,
      })
    ) {
      return;
    }
    this.sending = true;
    this.composerNote = "";
    this.textarea.value = "";
    // Send is disabled while the message is read; keep keyboard focus in the box.
    this.textarea.focus();
    this.stick = true;
    this.syncComposer();

    const ack = await this.deps.call("sendMessage", { text });
    this.sending = false;
    const refusal = ack === null ? TEXT.callFailed : ackNotice(ack);
    if (refusal !== null) {
      if (this.textarea.value === "") this.textarea.value = text;
      this.composerNote = refusal;
    }
    this.syncComposer();
    this.deps.requestRender();
  }

  private async startManualCard(): Promise<void> {
    if (await this.cardCall("manualCard", undefined)) focusSoon(fieldKey(0, "type"));
  }

  // -------------------------------------------------------------------------------------------------------------
  // The change card
  // -------------------------------------------------------------------------------------------------------------

  private syncCard(): void {
    const view = this.view;
    if (view === null) return;
    const card = view.state.pendingCard;
    if ((card?.cardId ?? null) !== this.cardId) {
      // A new card, or none: start over. A card to fill in by hand opens in the Edit form (Requirement 16.3).
      this.cardId = card?.cardId ?? null;
      this.forms = card !== null && card.manual ? formsOf(card.changes) : null;
      this.formErrors = [];
      this.cardNote = "";
      this.sourceOpen = false;
      this.formRevision++;
    }

    const enabled = view.phase === "open" && view.state.busy === null && !this.cardBusy;
    const key =
      card === null
        ? "none"
        : JSON.stringify([card, this.forms === null, this.formRevision, enabled, this.cardNote, this.formErrors]);
    if (key === this.cardKey) return;
    this.cardKey = key;

    if (card === null) {
      // The card was applied or discarded, here or in another tab: keep keyboard focus in the chat. A button
      // disabled during its own call has already lost focus, hence the flag set by Apply and Discard.
      const refocus =
        this.cardSlot.contains(document.activeElement) || (this.refocusBoxAfterCard && nothingFocused());
      this.refocusBoxAfterCard = false;
      fill(this.cardSlot);
      this.cardSlot.hidden = true;
      if (refocus) this.textarea.focus();
      return;
    }
    fill(
      this.cardSlot,
      renderCard(
        {
          card,
          forms: this.forms,
          enabled,
          note: this.cardNote,
          errors: this.formErrors,
          sourceOpen: this.sourceOpen,
        },
        this.cardHandlers,
      ),
    );
    this.cardSlot.hidden = false;
  }

  /** Runs a card callable and keeps its refusal for the card. Resolves true when it succeeded. */
  private async cardCall<K extends "applyCard" | "discardCard" | "editCard" | "manualCard">(
    name: K,
    args: CallableArgs[K],
  ): Promise<boolean> {
    this.cardBusy = true;
    this.cardNote = "";
    this.deps.requestRender();
    const ack = (await this.deps.call(name, args)) as Ack | null;
    this.cardBusy = false;
    const refusal = ack === null ? TEXT.callFailed : ackNotice(ack);
    if (refusal !== null) {
      this.refocusBoxAfterCard = false;
      if (this.view?.state.pendingCard === null) this.composerNote = refusal;
      else this.cardNote = refusal;
    }
    this.deps.requestRender();
    return refusal === null;
  }

  private rerenderCard(focusKey?: string): void {
    this.formRevision++;
    this.deps.requestRender();
    if (focusKey !== undefined) focusSoon(focusKey);
  }

  private readonly cardHandlers: CardHandlers = {
    apply: () => {
      const cardId = this.cardId;
      if (cardId === null) return;
      this.refocusBoxAfterCard = true;
      void this.cardCall("applyCard", { cardId });
    },
    discard: () => {
      const cardId = this.cardId;
      if (cardId === null) return;
      this.refocusBoxAfterCard = true;
      void this.cardCall("discardCard", { cardId });
    },
    edit: () => {
      const card = this.view?.state.pendingCard ?? null;
      if (card === null) return;
      this.forms = formsOf(card.changes);
      this.formErrors = [];
      this.cardNote = "";
      this.rerenderCard(fieldKey(0, "type"));
    },
    cancel: () => {
      this.forms = null;
      this.formErrors = [];
      this.cardNote = "";
      this.rerenderCard("card:edit");
    },
    save: () => void this.saveEdit(),
    toggleSource: (open) => {
      this.sourceOpen = open;
    },
    setType: (index, type) => {
      const form = this.forms?.[index];
      if (form === undefined) return;
      form.type = type;
      while (form.splits.length < MIN_SPLITS) form.splits.push({ qty: "", date: "" });
      this.rerenderCard();
    },
    addSplit: (index) => {
      const form = this.forms?.[index];
      if (form === undefined || form.splits.length >= MAX_SPLITS) return;
      form.splits.push({ qty: "", date: "" });
      this.rerenderCard(fieldKey(index, `splits.${form.splits.length - 1}.qty`));
    },
    removeSplit: (index, row) => {
      const form = this.forms?.[index];
      if (form === undefined || form.splits.length <= MIN_SPLITS) return;
      form.splits.splice(row, 1);
      // Row numbers after the removed one move up, so drop any note about an unreadable split quantity.
      form.unreadable = (form.unreadable ?? []).filter((f) => !f.startsWith("splits."));
      this.rerenderCard(fieldKey(index, "split-add"));
    },
    input: (index, field, value, unreadable) => {
      const form = this.forms?.[index];
      if (form === undefined) return;
      const split = /^splits\.(\d+)\.(qty|date)$/.exec(field);
      if (split !== null) {
        const row = form.splits[Number(split[1])];
        if (row !== undefined) row[split[2] as "qty" | "date"] = value;
      } else {
        form.values[field as FieldKey] = value;
      }
      const others = (form.unreadable ?? []).filter((f) => f !== field);
      form.unreadable = unreadable ? [...others, field] : others;
    },
  };

  /** Save in the Edit form: check the form, then send only the filled-in fields to editCard (Requirement 8.4). */
  private async saveEdit(): Promise<void> {
    const cardId = this.cardId;
    if (cardId === null || this.forms === null) return;
    const payload = buildEditPayload(this.forms);
    if (!payload.ok) {
      this.formErrors = payload.errors;
      const first = payload.errors[0];
      const field = first === undefined ? "type" : first.field === "splits" ? "splits.0.qty" : first.field;
      this.rerenderCard(fieldKey(first?.index ?? 0, field));
      return;
    }
    this.formErrors = [];
    if (await this.cardCall("editCard", { cardId, changes: payload.changes })) {
      // The card now shows the server's lines and checks.
      this.forms = null;
      this.rerenderCard("card:heading");
    }
  }
}

/** The Edit form for a card's changes; a card with none gets one blank change. */
function formsOf(changes: readonly ChangeFields[]): ChangeForm[] {
  return changes.length === 0 ? [emptyChangeForm()] : changes.map(formFromChange);
}
