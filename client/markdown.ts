// The safe markdown tokenizer and renderer for model text (Requirement 19.5).
//
// Model text (chat answers, explanations, review drafts) is shown with three elements only: paragraphs, bulleted
// lists and list items. tokenize() turns the text into blocks of plain strings, and renderBlocks() builds the
// elements with createElement and createTextNode. No text ever reaches innerHTML, so "<script>", "&amp;", "**bold**",
// backticks, "#" and "[link](url)" all show exactly as written.
//
// The rules:
// - "\r\n" becomes "\n". A line that is empty or holds only whitespace is blank, and blank lines separate blocks.
// - A line that starts with "- " or "* ", after optional spaces or tabs, is a list item. Its text is the rest of the
//   line after the marker, kept exactly. Consecutive item lines make one list.
// - Consecutive other lines make one paragraph. The lines stay joined by "\n", and the renderer shows each "\n" as a
//   <br> between text nodes.
// - A non-item line right after an item line does not continue the item. It ends the list and starts a paragraph.
//   This keeps a label line such as "Asks" on its own line even when the model leaves out the blank line before it.
// - The review labels ("What changed since last week", "Asks") are ordinary paragraph text. There are no headings,
//   no emphasis, no code and no links.
//
// So the token texts hold the input exactly, apart from the blank lines, the item markers with the spaces before
// them, and the line breaks around a list.

/** A paragraph (its lines joined by "\n") or a bulleted list (one string per item). All text is plain. */
export type Block =
  | { readonly type: "p"; readonly text: string }
  | { readonly type: "ul"; readonly items: readonly string[] };

// "- " or "* " after optional spaces or tabs.
const ITEM_MARKER = /^[ \t]*[-*] /;
const BLANK_LINE = /^\s*$/;

/** Splits text into paragraph and list blocks. Pure: no DOM. */
export function tokenize(text: string): Block[] {
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let items: string[] = [];

  // At most one of `paragraph` and `items` holds lines at a time, so the order of these two calls doesn't matter.
  const endParagraph = (): void => {
    if (paragraph.length > 0) {
      blocks.push({ type: "p", text: paragraph.join("\n") });
      paragraph = [];
    }
  };
  const endList = (): void => {
    if (items.length > 0) {
      blocks.push({ type: "ul", items });
      items = [];
    }
  };

  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (BLANK_LINE.test(line)) {
      endParagraph();
      endList();
      continue;
    }
    const marker = ITEM_MARKER.exec(line);
    if (marker === null) {
      endList();
      paragraph.push(line);
    } else {
      endParagraph();
      items.push(line.slice(marker[0].length));
    }
  }
  endParagraph();
  endList();
  return blocks;
}

/** The node method the renderer calls. DOM nodes have it, and so do the nodes of the fake document in the tests. */
export interface MarkdownNode {
  appendChild(node: MarkdownNode): unknown;
}

/** The document methods the renderer calls: the page's `document` in the browser, a small fake in the unit tests. */
export interface MarkdownDocument<F extends MarkdownNode = MarkdownNode> {
  createDocumentFragment(): F;
  createElement(tagName: "p" | "ul" | "li" | "br"): MarkdownNode;
  createTextNode(data: string): MarkdownNode;
}

// The unit tests import this file, so the server's tsconfig type-checks it too, and that config has no DOM library.
// That is why the page's types are read off `globalThis` instead of being named: PageFragment is DocumentFragment in
// the client build and MarkdownNode in the server build.
type PageFragment = typeof globalThis extends { document: { createDocumentFragment(): infer F } } ? F : MarkdownNode;

function pageDocument(): MarkdownDocument {
  // In the client build this assertion also checks that the real `document` is compatible with MarkdownDocument.
  const page = globalThis as { document?: MarkdownDocument };
  if (page.document === undefined) {
    throw new Error("There is no document to render into; pass one to renderBlocks.");
  }
  return page.document;
}

/**
 * Builds the blocks as `<p>`, `<ul>` and `<li>` elements, with `<br>` between the lines of a paragraph. Text goes in
 * through `createTextNode` only, and no element gets an attribute. Without `doc`, uses the page's `document`.
 */
export function renderBlocks(blocks: readonly Block[]): PageFragment;
export function renderBlocks<F extends MarkdownNode>(blocks: readonly Block[], doc: MarkdownDocument<F>): F;
export function renderBlocks(blocks: readonly Block[], doc: MarkdownDocument = pageDocument()): MarkdownNode {
  const fragment = doc.createDocumentFragment();
  for (const block of blocks) {
    if (block.type === "p") {
      const p = doc.createElement("p");
      block.text.split("\n").forEach((line, i) => {
        if (i > 0) p.appendChild(doc.createElement("br"));
        p.appendChild(doc.createTextNode(line));
      });
      fragment.appendChild(p);
    } else {
      const ul = doc.createElement("ul");
      for (const item of block.items) {
        const li = doc.createElement("li");
        li.appendChild(doc.createTextNode(item));
        ul.appendChild(li);
      }
      fragment.appendChild(ul);
    }
  }
  return fragment;
}

/** renderBlocks(tokenize(text), doc). */
export function renderMarkdown(text: string): PageFragment;
export function renderMarkdown<F extends MarkdownNode>(text: string, doc: MarkdownDocument<F>): F;
export function renderMarkdown(text: string, doc: MarkdownDocument = pageDocument()): MarkdownNode {
  return renderBlocks(tokenize(text), doc);
}
