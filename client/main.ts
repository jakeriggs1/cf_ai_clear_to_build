// Entry point of the Board_UI.
//
// It connects to this visitor's Plan_Agent with the Agents SDK's AgentClient (agents 0.35.1, `agents/client`), keeps
// the last ClientState in memory, and re-renders the panels from it on every state update. AgentClient is a
// PartySocket: it reconnects with backoff by itself, emits "open", "close" and "message" events, and runs callables
// with `call(name, [args])`, which resolves with the callable's return value.
//
// Each panel is rebuilt only when the part of the state it shows has changed, and focus and scroll positions are
// carried across the rebuild (render/focus.ts). The chat panel (render/chat.ts) and the weekly review panel
// (render/review.ts) keep their own elements and update them in place, so text typed in them survives every state
// update; the chat panel also gets the broadcast messages and the chat history.
//
// While the socket is down, a "Reconnecting…" banner shows and every control that changes state is disabled
// (Requirement 15.4). The first connect shows "Connecting to your plan…" in the board panel.
//
// The layout has two columns from 960 px and one below (Requirement 21.3). The panels are moved between the columns
// when the width crosses 960 px, so their order in the page, which is the reading and tab order, always matches the
// order on screen (arrangePanels).

import { AgentClient } from "agents/client";
import type {
  Ack,
  BusyKind,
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
import { renderLastChange } from "./render/last-change";
import { renderMemory } from "./render/memory";
import { ReviewPanel } from "./render/review";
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
  mainColumn: byId("col-main"),
  sideColumn: byId("col-side"),
  board: byId("board-panel"),
  change: byId("change-panel"),
  since: byId("since-panel"),
  detail: byId("detail-panel"),
  review: byId("review-panel"),
  chat: byId("chat-panel"),
  memory: byId("memory-panel"),
};

// ---------------------------------------------------------------------------------------------------------------
// App state
// ---------------------------------------------------------------------------------------------------------------

let state: ClientState | null = null;
let phase: ConnectionPhase = "connecting";
/**
 * The action this tab is waiting on, from the click until the call answers. The agent's own busy state is set and
 * cleared within one piece of work, so its two state updates usually arrive together and its busy text would never
 * show; this keeps "Loading the sample plan…" and the like on screen while the call is out.
 */
let pendingBusy: BusyKind | null = null;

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

// The chat and review panels show their own refusals and failures next to the controls that caused them.
const chat = new ChatPanel(page.chat, { call: tryCall, requestRender: scheduleRender });
const review = new ReviewPanel(page.review, { call: tryCall, requestRender: scheduleRender });

/**
 * Runs a state-changing callable and shows its refusal, if any. Resolves true when it succeeded. With `busy`, the
 * status line shows that kind's text until the call answers.
 */
async function act<K extends CallableName>(name: K, args: CallableArgs[K], busy: BusyKind | null = null): Promise<boolean> {
  if (busy !== null) {
    pendingBusy = busy;
    scheduleRender();
  }
  let ack: Ack | null;
  try {
    ack = (await call(name, args)) as Ack | null;
  } finally {
    if (busy !== null) {
      pendingBusy = null;
      scheduleRender();
    }
  }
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
    if (await act("loadSample", { replace: hasPlan }, "loading")) focusSoon("board:heading");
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
    // The steps tick by in the review panel, so it is brought into view (Requirement 13.3).
    if (await act("runReview", undefined, "reviewing")) focusSoon("review:heading", { reveal: true });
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
    if (confirmed && (await act("applyOption", { buildId, optionId: option.optionId }, "applying"))) {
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
    node: page.change,
    key: (v) => JSON.stringify(v.state.lastChange),
    render: renderLastChange,
    visible: (v) => v.state.plan !== null && v.state.lastChange !== null,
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
  {
    node: page.memory,
    key: (v) => JSON.stringify(v.state.memory),
    render: renderMemory,
    visible: (v) => v.state.plan !== null,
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

  // The controls follow the agent's busy state only: disabling the clicked button while its call is out would take
  // focus off it. The agent refuses a second action meanwhile, and act() shows that refusal.
  page.busy.textContent = busyText(state.busy ?? pendingBusy);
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
  review.update(view);
  restoreFocus(focus);
}

// ---------------------------------------------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------------------------------------------

const wideLayout = window.matchMedia("(min-width: 960px)");

/**
 * Puts the panels in the order they show on screen. From 960 px: the main column holds the board, just changed,
 * what changed, the build detail and the weekly review, and the side column holds the chat and the memory. Below
 * 960 px there is one column in the design's order: board, just changed, chat, what changed, detail, review, memory.
 * A panel is moved only when it is in the wrong place; moving one keeps its contents (the typed chat text too), and
 * focus and scroll positions are put back afterwards.
 */
function arrangePanels(): void {
  const wide = wideLayout.matches;
  const chatInPlace = wide
    ? page.chat.parentElement === page.sideColumn && page.chat.nextElementSibling === page.memory
    : page.chat.previousElementSibling === page.change;
  const memoryInPlace = wide
    ? page.memory.parentElement === page.sideColumn
    : page.memory.parentElement === page.mainColumn && page.memory.nextElementSibling === null;
  if (!(chatInPlace && memoryInPlace)) {
    const focus = captureFocus();
    const scroll = captureScroll(page.chat);
    if (wide) {
      page.sideColumn.append(page.chat, page.memory);
    } else {
      page.change.after(page.chat);
      page.mainColumn.append(page.memory);
    }
    restoreScroll(page.chat, scroll);
    restoreFocus(focus);
  }
  // The side column is empty below 960 px; hiding it keeps the column gap from adding space at the end.
  page.sideColumn.hidden = !wide;
}

wideLayout.addEventListener("change", arrangePanels);
arrangePanels();
watchFocus();
