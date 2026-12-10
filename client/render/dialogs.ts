// The confirmation dialog for Load sample over a plan (Requirement 2.6), Reset (Requirement 2.7) and Apply on a fix
// option (Requirement 11.12).
//
// One native <dialog>, opened with showModal(), so keyboard focus stays inside it and Escape cancels. It lives
// outside the panels, so a state update while it is open doesn't touch it. When it closes, focus goes back to the
// control that opened it, found by its data-key in case a re-render replaced it meanwhile.

import { button, el } from "./dom";
import { focusedKey, focusSoon } from "./focus";

export interface ConfirmOptions {
  title: string;
  text: string;
  confirmLabel: string;
  /** Destructive actions focus Cancel first and show the confirm button in red. */
  destructive?: boolean;
}

interface DialogParts {
  dialog: HTMLDialogElement;
  title: HTMLHeadingElement;
  text: HTMLParagraphElement;
  cancel: HTMLButtonElement;
  confirm: HTMLButtonElement;
}

let parts: DialogParts | null = null;
let settle: ((confirmed: boolean) => void) | null = null;

function build(): DialogParts {
  const title = el("h2", { id: "confirm-title", class: "dialog-title" });
  const text = el("p", { id: "confirm-text", class: "dialog-text" });
  const cancel = button({ class: "btn" }, () => dialog.close("cancel"), "Cancel");
  const confirm = button({ class: "btn btn-primary" }, () => dialog.close("confirm"), "Confirm");
  const dialog = el(
    "dialog",
    { class: "confirm-dialog", "aria-labelledby": "confirm-title", "aria-describedby": "confirm-text" },
    title,
    text,
    el("div", { class: "dialog-actions" }, cancel, confirm),
  );
  dialog.addEventListener("close", () => {
    const done = settle;
    settle = null;
    done?.(dialog.returnValue === "confirm");
  });
  document.body.appendChild(dialog);
  return { dialog, title, text, cancel, confirm };
}

/** Asks the planner to confirm. Resolves true for Confirm, false for Cancel or Escape. */
export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  parts ??= build();
  const { dialog, title, text, cancel, confirm } = parts;
  // The dialog is modal, so this only happens if code asks twice: the earlier question counts as cancelled.
  const earlier = settle;
  settle = null;
  earlier?.(false);

  const opener = focusedKey();
  title.textContent = options.title;
  text.textContent = options.text;
  confirm.textContent = options.confirmLabel;
  confirm.className = options.destructive === true ? "btn btn-danger" : "btn btn-primary";
  dialog.returnValue = "";

  return new Promise<boolean>((resolve) => {
    settle = (confirmed) => {
      if (opener !== null) focusSoon(opener);
      resolve(confirmed);
    };
    if (!dialog.open) dialog.showModal();
    (options.destructive === true ? cancel : confirm).focus();
  });
}
