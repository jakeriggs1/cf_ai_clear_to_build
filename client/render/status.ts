// The status pill: a text label plus a color, never color alone (Requirement 5.8).

import type { Status } from "../../src/shared/protocol";
import { statusClass } from "../ui-state";
import { el } from "./dom";

export function pill(status: Status, label: string): HTMLSpanElement {
  return el("span", { class: `pill ${statusClass(status)}` }, label);
}
