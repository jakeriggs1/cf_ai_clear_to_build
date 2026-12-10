// Keeps keyboard focus and scroll positions steady across re-renders.
//
// Every focusable control the renderers make carries a `data-key` that names it the same way on every render
// ("board:select:VNL-2072", "header:reset"). Before a panel is rebuilt, the focused key is noted; afterwards the
// control with the same key gets focus back. Scroll containers carry a `data-scroll-key`, and their scroll offsets
// are put back the same way. A text field keeps its selection too.
//
// A control can also be asked for ahead of time (`focusSoon`), for example the build detail heading after a build is
// selected. The request waits until that control exists and is enabled, and is dropped once the visitor moves focus
// somewhere else.

export interface FocusSnapshot {
  key: string;
  selection: null | { start: number | null; end: number | null };
}

let pendingKey: string | null = null;
let pendingReveal = false;

/** Focuses a control; with `reveal`, scrolls it to the top of the window, smoothly unless motion is reduced. */
function focusNode(node: HTMLElement, reveal: boolean): void {
  if (!reveal) {
    node.focus();
    return;
  }
  node.focus({ preventScroll: true });
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  node.scrollIntoView({ block: "start", behavior: reduced ? "auto" : "smooth" });
}

function keyed(key: string, root: ParentNode = document): HTMLElement | null {
  for (const node of root.querySelectorAll<HTMLElement>("[data-key]")) {
    if (node.getAttribute("data-key") === key) return node;
  }
  return null;
}

function focusable(node: HTMLElement): boolean {
  return node.isConnected && !node.hasAttribute("disabled") && !node.closest("[hidden]");
}

function nothingFocused(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
}

/** Notes the focused control's key, if it has one. */
export function captureFocus(): FocusSnapshot | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  const key = active.getAttribute("data-key");
  if (key === null) return null;
  // Number and date inputs have no selection (selectionStart is null), and setSelectionRange throws on them.
  const selection =
    (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && active.selectionStart !== null
      ? { start: active.selectionStart, end: active.selectionEnd }
      : null;
  return { key, selection };
}

/** Puts focus back on the control with the noted key when the rebuild took focus away. */
export function restoreFocus(snapshot: FocusSnapshot | null): void {
  if (pendingKey !== null && nothingFocused()) {
    const target = keyed(pendingKey);
    if (target !== null && focusable(target)) {
      pendingKey = null;
      focusNode(target, pendingReveal);
      return;
    }
  }
  if (snapshot === null || !nothingFocused()) return;
  const target = keyed(snapshot.key);
  if (target === null) return;
  if (!focusable(target)) {
    // For example a button disabled while the agent is busy: focus it again once it is enabled.
    if (pendingKey === null) {
      pendingKey = snapshot.key;
      pendingReveal = false;
    }
    return;
  }
  target.focus({ preventScroll: true });
  if (
    snapshot.selection !== null &&
    (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
  ) {
    target.setSelectionRange(snapshot.selection.start, snapshot.selection.end);
  }
}

/**
 * Focuses the control with this key now if it can, otherwise after a later render. With `reveal`, the control is
 * also scrolled to the top of the window (used for panel headings).
 */
export function focusSoon(key: string, options: { reveal?: boolean } = {}): void {
  const reveal = options.reveal === true;
  const target = keyed(key);
  if (target !== null && focusable(target)) {
    pendingKey = null;
    focusNode(target, reveal);
    return;
  }
  pendingKey = key;
  pendingReveal = reveal;
}

/** Drops a waiting focus request when the visitor focuses something themselves. */
export function watchFocus(): void {
  document.addEventListener("focusin", (event) => {
    const target = event.target;
    if (pendingKey !== null && target instanceof HTMLElement && target.getAttribute("data-key") !== pendingKey) {
      pendingKey = null;
    }
  });
}

/** The key of the focused control, for a dialog to return focus to after it closes. */
export function focusedKey(): string | null {
  const active = document.activeElement;
  return active instanceof HTMLElement ? active.getAttribute("data-key") : null;
}

/** Scroll offsets of the keyed scroll containers inside `root`. */
export function captureScroll(root: ParentNode): Map<string, { left: number; top: number }> {
  const offsets = new Map<string, { left: number; top: number }>();
  for (const node of root.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
    const key = node.getAttribute("data-scroll-key");
    if (key !== null) offsets.set(key, { left: node.scrollLeft, top: node.scrollTop });
  }
  return offsets;
}

export function restoreScroll(root: ParentNode, offsets: Map<string, { left: number; top: number }>): void {
  if (offsets.size === 0) return;
  for (const node of root.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
    const saved = offsets.get(node.getAttribute("data-scroll-key") ?? "");
    if (saved !== undefined) {
      node.scrollLeft = saved.left;
      node.scrollTop = saved.top;
    }
  }
}
