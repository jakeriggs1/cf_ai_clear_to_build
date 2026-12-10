// Entry point of the Board_UI.
//
// It connects to this visitor's Plan_Agent with the Agents SDK's AgentClient (agents 0.35.1, `agents/client`), keeps
// the last ClientState in memory, and re-renders the panels from it on every state update. AgentClient is a
// PartySocket: it reconnects with backoff by itself, emits "open", "close" and "message" events, and runs callables
// with `call(name, [args])`, which resolves with the callable's return value.
//
// Each panel is rebuilt only when the part of the state it shows has changed, and focus and scroll positions are
// carried across the rebuild (render/focus.ts). The chat panel (render/chat.ts) keeps its own elements and updates
// them in place, so it gets the broadcast messages and the chat history as well as each render. The review and
// memory panels (task 12.6) are placeholders in index.html for now.
//
// While the socket is down, a "Reconnecting…" banner shows and every control that changes state is disabled
// (Requirement 15.4). The first connect shows "Connecting to your plan…" in the board panel.

import { AgentClient } from "agents/client";
import type {
  Ack,
  CallableArgs,
  CallableName,
  CallableResults,
  ClientState,
  OptionView,
  ServerMessage,
} from "../src/shared/protocol";
import { fill, type Child } from "./render/dom";
import { renderBoard } from "./render/board";
import { ChatPanel } from "./render/chat";
import { confirmAction } from "./render/dialogs";
import { renderDetail } from "./render/detail";
import { captureFocus, captureScroll, focusSoon, restoreFocus, restoreScroll, watchFocus } from "./render/focus";
import { renderHeader } from "./render/header";
import { renderSinceReview } from "./render/since-review";
import type { Actions, View } from "./render/types";
import {
  ackNotice,
  busyText,
  connectionBanner,
  controlsFor,
  parseServerMessage,
  TEXT,
  type ConnectionPhase,
} from "./ui-state";
import { getVisitorId } from "./visitor";

// ---------------------------------------------------------------------------------------------------------------
// Page elements (all in public/index.html)
// ---------------------------------------------------------------------------------------------------------------

function byId(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`The page is missing #${id}.`);
  return node;
}

const page = {
  header: byId("app-header"),
  banner: byId("conn-banner"),
  busy: byId("busy-line"),
  notice: byId("notice"),
  noticeText: byId("notice-text"),
  noticeDismiss: byId("notice-dismiss"),
  board: byId("board-panel"),
  since: byId("since-panel"),
  detail: byId("detail-panel"),
  chat: byId("chat-panel"),
};

// ---------------------------------------------------------------------------------------------------------------
// App state
// ---------------------------------------------------------------------------------------------------------------

let state: ClientState | null = null;
let phase: ConnectionPhase = "connecting";

// ---------------------------------------------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------------------------------------------

const client = new AgentClient<unknown, ClientState>({
  agent: "plan-agent",
  name: getVisitorId(),
  host: location.host,
  protocol: location.protocol === "https:" ? "wss" : "ws",
  onStateUpdate: (next) => {
    state = next;
    scheduleRender();
  },
  onConnectionError: () => {
    phase = "closed";
    scheduleRender();
  },
});

client.addEventListener("open", () => {
  phase = "open";
  scheduleRender();
  // On every connect, including a reconnect, so messages missed while the socket was down show too.
  void chat.loadHistory();
});

client.addEventListener("close", () => {
  if (phase === "closed") return;
  // Until a state has arrived, the board panel still says "Connecting to your plan…".
  phase = state === null ? "connecting" : "reconnecting";
  scheduleRender();
});

client.addEventListener("message", (event) => {
  const message = parseServerMessage((event as MessageEvent).data);
  if (message !== null) handleServerMessage(message);
});

/**
 * Broadcast messages besides state all go to the chat panel: the chat messages, and the notices, which are about a
 * chat turn (a rate limit) and show under the chat box.
 */
function handleServerMessage(message: ServerMessage): void {
  chat.receive(message);
}

/** Runs a callable. Resolves with its result, or null when the call itself failed (timeout, connection lost). */
async function tryCall<K extends CallableName>(name: K, args: CallableArgs[K]): Promise<CallableResults[K] | null> {
  try {
    return await client.call<CallableResults[K]>(name, args === undefined ? [] : [args]);
  } catch {
    return null;
  }
}

/** tryCall, showing a notice at the top of the page when the call failed. */
async function call<K extends CallableName>(name: K, args: CallableArgs[K]): Promise<CallableResults[K] | null> {
  const result = await tryCall(name, args);
  if (result === null) showNotice(TEXT.callFailed);
  return result;
}

// The chat panel shows its own refusals and failures next to the chat box and the change card.
const chat = new ChatPanel(page.chat, { call: tryCall, requestRender: scheduleRender });

/** Runs a state-changing callable and shows its refusal, if any. Resolves true when it succeeded. */
async function act<K extends CallableName>(name: K, args: CallableArgs[K]): Promise<boolean> {
  const ack = (await call(name, args)) as Ack | null;
  if (ack === null) return false;
  const notice = ackNotice(ack);
  if (notice === null) {
    clearNotice();
    return true;
  }
  showNotice(notice);
  return false;
}

// ---------------------------------------------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------------------------------------------

const actions: Actions = {
  async loadSample() {
    const hasPlan = state !== null && state.plan !== null;
    if (
      hasPlan &&
      !(await confirmAction({
        title: TEXT.confirmLoadTitle,
        text: TEXT.confirmLoadText,
        confirmLabel: "Replace plan",
        destructive: true,
      }))
    ) {
      return;
    }
    if (await act("loadSample", { replace: hasPlan })) focusSoon("board:heading");
  },

  async reset() {
    const confirmed = await confirmAction({
      title: TEXT.confirmResetTitle,
      text: TEXT.confirmResetText,
      confirmLabel: "Delete plan",
      destructive: true,
    });
    if (confirmed && (await act("reset", undefined))) focusSoon("empty:load");
  },

  async runReview() {
    await act("runReview", undefined);
  },

  async setSchedule(on) {
    await act("setSchedule", { on });
  },

  async selectBuild(buildId) {
    const previous = state?.selected?.buildId ?? null;
    if (!(await act("selectBuild", { buildId }))) return;
    if (buildId !== null) focusSoon("detail:heading", { reveal: true });
    else if (previous !== null) focusSoon(`board:select:${previous}`);
  },

  async applyOption(buildId: string, option: OptionView) {
    const confirmed = await confirmAction({
      title: `Apply option ${option.rank}: ${option.typeLabel}`,
      text: option.confirmText,
      confirmLabel: "Confirm",
    });
    if (confirmed && (await act("applyOption", { buildId, optionId: option.optionId }))) {
      focusSoon("detail:heading");
    }
  },
};

// ---------------------------------------------------------------------------------------------------------------
// Notices
// ---------------------------------------------------------------------------------------------------------------

function showNotice(text: string): void {
  page.noticeText.textContent = text;
  page.noticeDismiss.hidden = false;
  page.notice.classList.add("has-notice");
}

function clearNotice(): void {
  page.noticeText.textContent = "";
  page.noticeDismiss.hidden = true;
  page.notice.classList.remove("has-notice");
}

page.noticeDismiss.addEventListener("click", clearNotice);

// ---------------------------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------------------------

interface Panel {
  node: HTMLElement;
  /** The part of the view the panel shows, as a string; the panel is rebuilt only when it changes. */
  key(view: View): string;
  render(view: View): Child[];
  /** Hidden panels are left empty. */
  visible(view: View): boolean;
}

const panels: Panel[] = [
  {
    node: page.header,
    key: (v) => JSON.stringify([v.state.plan?.asOfLabel ?? null, v.state.schedule, v.controls]),
    render: renderHeader,
    visible: () => true,
  },
  {
    node: page.board,
    key: (v) => JSON.stringify([v.state.plan === null, v.state.board, v.state.selected?.buildId ?? null, v.controls]),
    render: renderBoard,
    visible: () => true,
  },
  {
    node: page.since,
    key: (v) => JSON.stringify([v.state.plan === null, v.state.sinceReview]),
    render: renderSinceReview,
    visible: (v) => v.state.plan !== null,
  },
  {
    node: page.detail,
    key: (v) => JSON.stringify([v.state.selected, v.state.options, v.controls]),
    render: renderDetail,
    visible: (v) => v.state.plan !== null && v.state.selected !== null,
  },
];

const lastKeys = new Map<Panel, string>();
let renderQueued = false;

function scheduleRender(): void {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function render(): void {
  page.banner.textContent = connectionBanner(phase);
  page.banner.classList.toggle("is-shown", page.banner.textContent !== "");
  document.body.classList.toggle("is-offline", phase !== "open");

  if (state === null) {
    // Nothing to show until the first state arrives; the board panel keeps "Connecting to your plan…".
    return;
  }

  page.busy.textContent = busyText(state.busy);
  const view: View = { state, phase, controls: controlsFor(state, phase), actions };
  const focus = captureFocus();
  for (const panel of panels) {
    const visible = panel.visible(view);
    const key = visible ? panel.key(view) : "hidden";
    if (lastKeys.get(panel) === key) continue;
    lastKeys.set(panel, key);
    const scroll = captureScroll(panel.node);
    if (visible) fill(panel.node, panel.render(view));
    else fill(panel.node);
    panel.node.hidden = !visible;
    restoreScroll(panel.node, scroll);
  }
  chat.update(view);
  restoreFocus(focus);
}

watchFocus();
