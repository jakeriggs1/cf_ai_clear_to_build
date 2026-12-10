import { afterEach, describe, expect, it, vi } from "vitest";
import {
  renderBlocks,
  renderMarkdown,
  tokenize,
  type Block,
  type MarkdownDocument,
  type MarkdownNode,
} from "../../client/markdown";
import { REVIEW_ASKS_LABEL, REVIEW_CHANGED_LABEL, reviewDraft } from "../../src/text/templates";
import { reviewInput } from "./support/demo";

// The unit project runs in Node, which has no DOM. The renderer tests use this stand-in for the browser's document.
// It records every call, and its nodes are sealed, so a renderer that set innerHTML, textContent or any other
// property on a node would throw here instead of passing quietly. Calling a method the fake lacks, such as
// insertAdjacentHTML or setAttribute, throws as well.
class FakeNode implements MarkdownNode {
  readonly doc: FakeDocument;
  readonly name: string;
  readonly data: string | undefined;
  readonly children: FakeNode[];

  constructor(doc: FakeDocument, name: string, data?: string) {
    this.doc = doc;
    this.name = name;
    this.data = data;
    this.children = [];
    Object.seal(this);
  }

  appendChild(node: MarkdownNode): unknown {
    if (!(node instanceof FakeNode)) throw new Error("appendChild got a node that the fake document didn't make");
    if (this.name === "#text") throw new Error("appendChild on a text node");
    this.doc.calls.push(`appendChild(${this.name}, ${node.name})`);
    this.children.push(node);
    return node;
  }
}

class FakeDocument implements MarkdownDocument<FakeNode> {
  readonly calls: string[] = [];

  createDocumentFragment(): FakeNode {
    this.calls.push("createDocumentFragment()");
    return new FakeNode(this, "#fragment");
  }

  createElement(tagName: string): FakeNode {
    this.calls.push(`createElement(${tagName})`);
    return new FakeNode(this, tagName);
  }

  createTextNode(data: string): FakeNode {
    this.calls.push(`createTextNode(${JSON.stringify(data)})`);
    return new FakeNode(this, "#text", data);
  }
}

// A text node as its string, an element as [tag, ...children].
type Tree = string | [string, ...Tree[]];

function tree(node: FakeNode): Tree {
  if (node.name === "#text") return node.data ?? "";
  return [node.name, ...node.children.map(tree)];
}

/** What the fragment holds, as trees. */
function contents(fragment: FakeNode): Tree[] {
  expect(fragment.name).toBe("#fragment");
  return fragment.children.map(tree);
}

const p = (text: string): Block => ({ type: "p", text });
const ul = (...items: string[]): Block => ({ type: "ul", items });

describe("tokenize", () => {
  it("gives no blocks for empty or blank input", () => {
    expect(tokenize("")).toEqual([]);
    expect(tokenize("\n\n  \n\t\n \r\n")).toEqual([]);
  });

  it("splits paragraphs on blank lines and keeps single newlines inside a paragraph", () => {
    expect(tokenize("One line\nand the next\n\n\nTwo")).toEqual([p("One line\nand the next"), p("Two")]);
  });

  it("counts whitespace-only lines as blank", () => {
    expect(tokenize("First\n   \nSecond\n\t\nThird")).toEqual([p("First"), p("Second"), p("Third")]);
    expect(tokenize("- a\n \t \n- b")).toEqual([ul("a"), ul("b")]);
  });

  it("makes one list from a run of '- ' and '* ' lines, with optional leading spaces", () => {
    expect(tokenize("- one\n* two\n  - three\n\t* four")).toEqual([ul("one", "two", "three", "four")]);
  });

  it("keeps an item's text exactly as written after the marker", () => {
    expect(tokenize("-  two spaces\n- trailing space \n- \n- - nested")).toEqual([
      ul(" two spaces", "trailing space ", "", "- nested"),
    ]);
  });

  it("treats lines without a marker and a space as paragraph text", () => {
    expect(tokenize("-dash\n**bold**\n1. first\n--")).toEqual([p("-dash\n**bold**\n1. first\n--")]);
  });

  it("splits a block into a paragraph and a list where the lines change kind", () => {
    expect(tokenize("Here is the plan:\n- order\n- build\nThat's all.\n\nThanks")).toEqual([
      p("Here is the plan:"),
      ul("order", "build"),
      p("That's all."),
      p("Thanks"),
    ]);
  });

  it("starts a paragraph, rather than continuing the item, on a non-marker line after an item", () => {
    expect(tokenize("- a long item\n  that wraps\n- next")).toEqual([
      ul("a long item"),
      p("  that wraps"),
      ul("next"),
    ]);
  });

  it("normalizes CRLF line endings", () => {
    expect(tokenize("Line one\r\nLine two\r\n\r\n- a\r\n- b\r\n")).toEqual([p("Line one\nLine two"), ul("a", "b")]);
  });

  it("keeps HTML, entities and markdown syntax as plain text", () => {
    expect(tokenize("<script>alert(1)</script>")).toEqual([p("<script>alert(1)</script>")]);
    expect(tokenize("**bold** and _em_")).toEqual([p("**bold** and _em_")]);
    const text = "# Title\n`code` &amp; <b>&lt;</b>\n[link](javascript:alert(1)) ![img](x.png)";
    expect(tokenize(text)).toEqual([p(text)]);
    expect(tokenize('- <img src=x onerror="alert(1)">\n- **x**')).toEqual([
      ul('<img src=x onerror="alert(1)">', "**x**"),
    ]);
  });

  it("reads the template review draft as the two labels, each followed by its list", () => {
    const blocks = tokenize(reviewDraft(reviewInput));
    expect(blocks).toEqual([
      p(REVIEW_CHANGED_LABEL),
      ul(
        "RNO-1044 (LAX-H3) went from Clear to At risk: 5 days late on likely dates, held up by PDU-3P.",
        "VNL-2071 (AMS-H1) went from Clear to Short: 1 day late, held up by OPT-SR8.",
        "VNL-2073 (AMS-H1) went from Clear to Short: 2 days late, held up by OPT-SR8.",
        "Decided to ship 56 OPT-SR8 from Reno to Venlo for VNL-2072, arriving Thu Dec 17.",
      ),
      p(REVIEW_ASKS_LABEL),
      ul(
        "Prismline Optics: please confirm the dates for PO-4471.",
        "Kestrand Power: please confirm the dates for PO-4480.",
        "Basalt Integration: please ship 56 OPT-SR8 to Lowmoor Systems (Venlo) to arrive Thu Dec 17.",
      ),
    ]);
    // A model draft that leaves out the blank line before "Asks" reads the same way.
    expect(tokenize(reviewDraft(reviewInput).replace("\n\n", "\n"))).toEqual(blocks);
  });
});

describe("renderBlocks", () => {
  it("builds paragraphs with <br> between lines, and lists of items, from text nodes", () => {
    const doc = new FakeDocument();
    const fragment = renderBlocks([p("Line one\nLine two"), ul("a", "b")], doc);
    expect(contents(fragment)).toEqual([
      ["p", "Line one", ["br"], "Line two"],
      ["ul", ["li", "a"], ["li", "b"]],
    ]);
    expect(doc.calls).toEqual([
      "createDocumentFragment()",
      "createElement(p)",
      'createTextNode("Line one")',
      "appendChild(p, #text)",
      "createElement(br)",
      "appendChild(p, br)",
      'createTextNode("Line two")',
      "appendChild(p, #text)",
      "appendChild(#fragment, p)",
      "createElement(ul)",
      "createElement(li)",
      'createTextNode("a")',
      "appendChild(li, #text)",
      "appendChild(ul, li)",
      "createElement(li)",
      'createTextNode("b")',
      "appendChild(li, #text)",
      "appendChild(ul, li)",
      "appendChild(#fragment, ul)",
    ]);
  });

  it("gives an empty fragment for no blocks", () => {
    const doc = new FakeDocument();
    expect(contents(renderBlocks([], doc))).toEqual([]);
    expect(doc.calls).toEqual(["createDocumentFragment()"]);
  });

  it("puts markup into text nodes, never into elements", () => {
    const doc = new FakeDocument();
    const text = "<script>alert(1)</script>\n**bold** &amp;\n\n- <img src=x onerror=alert(1)>";
    expect(contents(renderMarkdown(text, doc))).toEqual([
      ["p", "<script>alert(1)</script>", ["br"], "**bold** &amp;"],
      ["ul", ["li", "<img src=x onerror=alert(1)>"]],
    ]);
    const tags = doc.calls.filter((c) => c.startsWith("createElement(")).map((c) => c.slice(14, -1));
    expect(new Set(tags)).toEqual(new Set(["p", "br", "ul", "li"]));
  });
});

describe("renderMarkdown", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is renderBlocks(tokenize(text))", () => {
    const text = "What changed since last week\n- one\n- two\n\nAsks\n- three";
    const direct = new FakeDocument();
    const composed = new FakeDocument();
    expect(contents(renderMarkdown(text, direct))).toEqual(contents(renderBlocks(tokenize(text), composed)));
    expect(direct.calls).toEqual(composed.calls);
  });

  it("uses the page's document when none is passed", () => {
    const doc = new FakeDocument();
    vi.stubGlobal("document", doc);
    const fragment = renderMarkdown("Hello");
    if (!(fragment instanceof FakeNode)) throw new Error("renderMarkdown didn't use the stubbed document");
    expect(contents(fragment)).toEqual([["p", "Hello"]]);
  });

  it("says so when there is no document to render into", () => {
    expect(() => renderMarkdown("Hello")).toThrow("There is no document to render into");
  });
});
