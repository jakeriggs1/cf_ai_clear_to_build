// Tiny DOM helpers for the Board_UI (Requirement 19.5).
//
// Every node is made with createElement or createTextNode, text goes in only as text nodes, and attributes are set
// with setAttribute from a fixed list of names. No text from the server or the visitor can become markup, an
// attribute name or an event handler. Nothing in the client uses innerHTML, insertAdjacentHTML, outerHTML or
// document.write.

/** The only attribute names the renderers set. */
const ATTR_NAMES = [
  "class",
  "id",
  "type",
  "role",
  "title",
  "hidden",
  "disabled",
  "tabindex",
  "scope",
  "colspan",
  "aria-label",
  "aria-labelledby",
  "aria-describedby",
  "aria-current",
  "aria-pressed",
  "aria-checked",
  "aria-hidden",
  "aria-live",
  "aria-atomic",
  "aria-busy",
  "aria-invalid",
  "aria-keyshortcuts",
  "data-key",
  "data-scroll-key",
  // Form controls (the chat box and the change card's edit form).
  "for",
  "name",
  "rows",
  "min",
  "step",
  "maxlength",
  "inputmode",
  "autocomplete",
  "spellcheck",
  "novalidate",
] as const;

export type AttrName = (typeof ATTR_NAMES)[number];
const ALLOWED: ReadonlySet<string> = new Set(ATTR_NAMES);

/** Attribute values: true sets an empty attribute; false, null and undefined leave it out. */
export type Attrs = Partial<Record<AttrName, string | number | boolean | null | undefined>>;

/** What can go inside an element: nodes, strings (as text nodes), nothing, or nested lists of those. */
export type Child = Node | string | number | null | undefined | false | readonly Child[];

/** Creates an element with the given attributes and children. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const name of Object.keys(attrs)) {
      if (!ALLOWED.has(name)) throw new Error(`Attribute ${name} is not on the renderer's list.`);
      const value = attrs[name as AttrName];
      if (value === undefined || value === null || value === false) continue;
      node.setAttribute(name, value === true ? "" : String(value));
    }
  }
  append(node, children);
  return node;
}

/** Appends children to a node: strings and numbers become text nodes. */
export function append(parent: Node, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      append(parent, child);
    } else if (typeof child === "string" || typeof child === "number") {
      parent.appendChild(document.createTextNode(String(child)));
    } else {
      parent.appendChild(child as Node);
    }
  }
}

/** A text node. */
export function text(value: string): Text {
  return document.createTextNode(value);
}

/** Replaces all of a container's children. */
export function fill(container: Element, ...children: Child[]): void {
  const fragment = document.createDocumentFragment();
  append(fragment, children);
  container.replaceChildren(fragment);
}

/** A `<button type="button">` that runs `onClick`. */
export function button(attrs: Attrs, onClick: (event: MouseEvent) => void, ...children: Child[]): HTMLButtonElement {
  const node = el("button", { type: "button", ...attrs }, ...children);
  node.addEventListener("click", onClick);
  return node;
}

/** Text that only screen readers read. */
export function srOnly(value: string): HTMLSpanElement {
  return el("span", { class: "visually-hidden" }, value);
}

/** A "→" that screen readers read as "to". */
export function arrow(): HTMLSpanElement {
  return el("span", { class: "arrow" }, el("span", { "aria-hidden": "true" }, " → "), srOnly(" to "));
}
