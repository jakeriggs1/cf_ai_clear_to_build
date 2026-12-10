// Feature: clear-to-build, Property 26: Rendered text can't become HTML
//
// For any string, the markdown tokenizer returns only paragraph, list and list-item tokens whose text is plain. The
// concatenation of the token texts equals the input with only the paragraph breaks and the "- " markers removed, and
// no token value carries markup.
//
// **Validates: Requirements 19.5**

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { renderMarkdown, tokenize, type Block, type MarkdownDocument, type MarkdownNode } from "../../client/markdown";

const NUM_RUNS = 1000;

// --- Inputs ---

// One UTF-16 code unit of any value. Unlike fast-check's "binary" unit, this makes lone surrogates too.
const codeUnit = fc.integer({ min: 0, max: 0xffff }).map((n) => String.fromCharCode(n));

// Text that looks like HTML, entities or markdown. All of it must come through as plain text.
const MARKUP = [
  "<script>",
  "</script>",
  "<script>alert(1)</script>",
  "</p>",
  "<p>",
  "<li>",
  "</ul>",
  "<br>",
  "<img onerror=alert(1)>",
  '<img src=x onerror="alert(1)">',
  "&amp;",
  "&lt;",
  "&#60;",
  "**",
  "__",
  "_",
  "`",
  "```",
  "[a](javascript:x)",
  "![i](x.png)",
  "# ",
  "> ",
  "1. ",
  "+ ",
  "---",
  "<!--",
  "-->",
  "\u0000",
];

const inlineText = fc
  .array(
    fc.oneof(
      { arbitrary: fc.constantFrom(...MARKUP), weight: 3 },
      { arbitrary: fc.string({ maxLength: 8 }), weight: 3 },
      { arbitrary: fc.string({ unit: "binary", maxLength: 4 }), weight: 1 },
      { arbitrary: fc.string({ unit: codeUnit, maxLength: 3 }), weight: 1 },
      { arbitrary: fc.constantFrom(" ", "\t", "-", "*", "- ", "* ", "\r"), weight: 2 },
    ),
    { maxLength: 5 },
  )
  .map((parts) => parts.join(""));

// Whitespace-only lines, with whitespace other than spaces and tabs, and a lone "\r" that can meet the next "\n".
const BLANK_CHARS = [" ", "\t", "\v", "\f", "\r", "\u00a0", "\u1680", "\u2003", "\u2028", "\u202f", "\u3000", "\ufeff"];
const blankLine = fc.string({ unit: fc.constantFrom(...BLANK_CHARS), maxLength: 3 });

const bulletLine = fc
  .tuple(fc.string({ unit: fc.constantFrom(" ", "\t"), maxLength: 3 }), fc.constantFrom("-", "*"), inlineText)
  .map(([lead, marker, text]) => `${lead}${marker} ${text}`);

// Paragraph lines, some led by spaces or by something close to a marker.
const textLine = fc
  .tuple(fc.constantFrom("", "", " ", "  ", "\t", "-", "*", "--", "-\t", "*\t", "+ ", "\u00a0- "), inlineText)
  .map(([lead, text]) => lead + text);

const line = fc.oneof(
  { arbitrary: textLine, weight: 3 },
  { arbitrary: bulletLine, weight: 3 },
  { arbitrary: blankLine, weight: 2 },
);

// Lines joined by LF or CRLF. The last line may be empty, which leaves a trailing line break.
const structuredText = fc
  .tuple(fc.array(fc.tuple(line, fc.constantFrom("\n", "\n", "\r\n")), { maxLength: 12 }), line)
  .map(([pairs, last]) => pairs.map(([text, lineBreak]) => text + lineBreak).join("") + last);

const anyText = fc.oneof(
  { arbitrary: structuredText, weight: 4 },
  // Dense in the characters the tokenizer looks at.
  {
    arbitrary: fc.string({ unit: fc.constantFrom("-", "*", " ", "\t", "\n", "\r", "a", "<", "&"), maxLength: 30 }),
    weight: 2,
  },
  { arbitrary: fc.string({ unit: "binary", maxLength: 40 }), weight: 1 },
  { arbitrary: fc.string({ unit: codeUnit, maxLength: 40 }), weight: 1 },
);

// --- The oracle ---
//
// It works on offsets into the normalized input and shares no code or regular expression with the tokenizer.

// The characters that "\s" matches: the ECMAScript WhiteSpace and LineTerminator characters, listed out.
const WHITESPACE: ReadonlySet<string> = new Set([
  "\t",
  "\n",
  "\v",
  "\f",
  "\r",
  " ",
  "\u00a0",
  "\u1680",
  ...Array.from({ length: 11 }, (_, i) => String.fromCharCode(0x2000 + i)),
  "\u2028",
  "\u2029",
  "\u202f",
  "\u205f",
  "\u3000",
  "\ufeff",
]);

function isBlank(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (!WHITESPACE.has(text.charAt(i))) return false;
  }
  return true;
}

/** The length of the item marker that starts the line (spaces or tabs, "-" or "*", one space), or 0 if there is none. */
function markerLength(text: string): number {
  let i = 0;
  while (text.charAt(i) === " " || text.charAt(i) === "\t") i++;
  const c = text.charAt(i);
  return (c === "-" || c === "*") && text.charAt(i + 1) === " " ? i + 2 : 0;
}

/** A paragraph (a run of non-blank, non-item lines) or one item's text, as a range of the normalized input. */
interface Piece {
  readonly kind: "p" | "li";
  readonly start: number;
  readonly end: number;
}

interface Split {
  readonly normalized: string;
  readonly pieces: readonly Piece[];
  /** gaps[i] is the text removed just before pieces[i]. The last gap is what follows the last piece. */
  readonly gaps: readonly string[];
}

function split(input: string): Split {
  const normalized = input.split("\r\n").join("\n");
  const pieces: Piece[] = [];
  let paragraph: { start: number; end: number } | undefined;
  let lineStart = 0;
  for (const text of normalized.split("\n")) {
    const lineEnd = lineStart + text.length;
    const marker = isBlank(text) ? -1 : markerLength(text);
    if (marker !== 0 && paragraph !== undefined) {
      pieces.push({ kind: "p", ...paragraph });
      paragraph = undefined;
    }
    if (marker > 0) pieces.push({ kind: "li", start: lineStart + marker, end: lineEnd });
    // The line break between two lines of a paragraph stays inside the paragraph's range.
    if (marker === 0) paragraph = { start: paragraph?.start ?? lineStart, end: lineEnd };
    lineStart = lineEnd + 1;
  }
  if (paragraph !== undefined) pieces.push({ kind: "p", ...paragraph });

  const gaps: string[] = [];
  let cursor = 0;
  for (const piece of pieces) {
    gaps.push(normalized.slice(cursor, piece.start));
    cursor = piece.end;
  }
  gaps.push(normalized.slice(cursor));
  return { normalized, pieces, gaps };
}

/**
 * Checks that a gap holds only removable text: whole blank lines, the line breaks around them, and, just before an
 * item, that item's marker. A paragraph starts at the start of its line, so nothing of its first line is removed.
 */
function expectRemovable(gap: string, next: Piece | undefined, afterPiece: boolean): void {
  const parts = gap.split("\n");
  // A piece runs to the end of its line, so after a piece the gap starts with a line break, and the next piece
  // starts on a later line.
  if (afterPiece) expect(parts[0]).toBe("");
  const lastPart = parts.pop() ?? "";
  if (afterPiece && next !== undefined) expect(parts.length).toBeGreaterThan(0);
  for (const part of parts) expect(isBlank(part), `removed a non-blank line ${JSON.stringify(part)}`).toBe(true);
  if (next === undefined) expect(isBlank(lastPart)).toBe(true);
  else if (next.kind === "p") expect(lastPart).toBe("");
  else expect(lastPart.length > 0 && markerLength(lastPart) === lastPart.length).toBe(true);
}

/** The blocks the pieces make. Items share a list when a single line break, and no blank line, separates them. */
function blocksOf({ normalized, pieces, gaps }: Split): Block[] {
  const blocks: Block[] = [];
  let items: string[] | undefined;
  pieces.forEach((piece, i) => {
    const text = normalized.slice(piece.start, piece.end);
    if (piece.kind === "p") {
      items = undefined;
      blocks.push({ type: "p", text });
    } else if (items !== undefined && (gaps[i] ?? "").split("\n").length === 2) {
      items.push(text);
    } else {
      items = [text];
      blocks.push({ type: "ul", items });
    }
  });
  return blocks;
}

/** Every token's text in order: one per paragraph, one per item. */
type TokenText = { kind: "p" | "li"; text: string };

function tokenTexts(blocks: readonly Block[]): TokenText[] {
  return blocks.flatMap((block): TokenText[] =>
    block.type === "p" ? [{ kind: "p", text: block.text }] : block.items.map((text) => ({ kind: "li", text })),
  );
}

// --- The fake document ---
//
// The unit project runs in Node, which has no DOM. Nodes and the document are frozen, and the module under test runs
// in strict mode, so setting innerHTML, outerHTML, textContent or any other property throws. The fake has no
// setAttribute, insertAdjacentHTML, append or other method, so calling one throws too. The only ways in are the three
// create methods and appendChild.

class FakeNode implements MarkdownNode {
  readonly name: string;
  readonly data: string | undefined;
  readonly children: FakeNode[] = [];

  constructor(name: string, data?: string) {
    this.name = name;
    this.data = data;
    Object.freeze(this);
  }

  appendChild(node: MarkdownNode): unknown {
    if (!(node instanceof FakeNode)) throw new Error("appendChild got a node that the fake document didn't make");
    if (this.name === "#text") throw new Error("appendChild on a text node");
    this.children.push(node);
    return node;
  }
}

class FakeDocument implements MarkdownDocument<FakeNode> {
  /** Every node the document made, in order. */
  readonly made: FakeNode[] = [];

  constructor() {
    Object.freeze(this);
  }

  createDocumentFragment(): FakeNode {
    return record(this, new FakeNode("#fragment"));
  }

  createElement(tagName: string): FakeNode {
    return record(this, new FakeNode(tagName));
  }

  createTextNode(data: string): FakeNode {
    return record(this, new FakeNode("#text", data));
  }
}

function record(doc: FakeDocument, node: FakeNode): FakeNode {
  doc.made.push(node);
  return node;
}

// --- The properties ---

describe("Property 26: rendered text can't become HTML", () => {
  it("returns only paragraph and list blocks whose text and items are plain strings", () => {
    fc.assert(
      fc.property(anyText, (input) => {
        for (const block of tokenize(input)) {
          expect(Object.getPrototypeOf(block)).toBe(Object.prototype);
          if (block.type === "p") {
            expect(Object.keys(block).sort()).toEqual(["text", "type"]);
            expect(typeof block.text).toBe("string");
          } else {
            expect(block.type).toBe("ul");
            expect(Object.keys(block).sort()).toEqual(["items", "type"]);
            expect(Array.isArray(block.items)).toBe(true);
            for (const item of block.items) expect(typeof item).toBe("string");
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("keeps the input exactly, apart from blank lines, item markers and the line breaks between blocks", () => {
    fc.assert(
      fc.property(anyText, (input) => {
        const oracle = split(input);
        const { normalized, pieces, gaps } = oracle;
        const blocks = tokenize(input);
        const texts = tokenTexts(blocks);

        // The equality: tokenTexts(tokenize(input)) equals, element by element, the oracle's pieces as
        // (kind, normalized.slice(start, end)). Each piece is a range of the normalized input, so a token text that
        // dropped, added, reordered or changed any character, or a token missing, added or swapped, fails here.
        const expected = pieces.map((piece) => ({ kind: piece.kind, text: normalized.slice(piece.start, piece.end) }));
        expect(texts).toEqual(expected);

        // The oracle removes only what the rule allows: blank lines, line breaks and item markers.
        pieces.forEach((piece, i) => expectRemovable(gaps[i] ?? "", piece, i > 0));
        expectRemovable(gaps[pieces.length] ?? "", undefined, pieces.length > 0);

        // So the normalized input is gaps[0] + text[0] + gaps[1] + ... + text[n - 1] + gaps[n], with the token texts
        // in place. This is also why every character of a token text sits at its own position in the input: none
        // is made up.
        expect(texts.map(({ text }, i) => (gaps[i] ?? "") + text).join("") + (gaps[texts.length] ?? "")).toBe(
          normalized,
        );

        // And the items are grouped into lists the same way.
        expect(blocks).toEqual(blocksOf(oracle));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("renders only p, ul, li and br elements, with the token texts as text nodes", () => {
    fc.assert(
      fc.property(anyText, (input) => {
        const blocks = tokenize(input);
        const doc = new FakeDocument();
        const fragment = renderMarkdown(input, doc);

        // The result is the fragment the document made first, and every node made is placed in it exactly once.
        expect(fragment).toBe(doc.made[0]);
        expect(fragment.name).toBe("#fragment");
        const placed = new Set<FakeNode>();
        const visit = (node: FakeNode): void => {
          expect(placed.has(node)).toBe(false);
          placed.add(node);
          node.children.forEach(visit);
        };
        visit(fragment);
        expect(placed.size).toBe(doc.made.length);

        for (const node of doc.made.slice(1)) {
          expect(["p", "ul", "li", "br", "#text"]).toContain(node.name);
          if (node.name === "#text") {
            expect(typeof node.data).toBe("string");
            // Line breaks become <br> elements, never text.
            expect(node.data).not.toContain("\n");
          } else {
            expect(node.data).toBeUndefined();
          }
          if (node.name === "br") expect(node.children).toEqual([]);
        }

        expect(fragment.children.length).toBe(blocks.length);
        blocks.forEach((block, i) => {
          const element = fragment.children[i];
          if (element === undefined) throw new Error(`no element for block ${i}`);
          if (block.type === "p") {
            expect(element.name).toBe("p");
            // Text nodes and <br> alternate, starting and ending with a text node.
            expect(element.children.length % 2).toBe(1);
            element.children.forEach((child, j) => expect(child.name).toBe(j % 2 === 0 ? "#text" : "br"));
            // The text nodes, with "\n" for each <br>, are the paragraph's text.
            expect(element.children.map((child) => (child.name === "br" ? "\n" : child.data)).join("")).toBe(
              block.text,
            );
          } else {
            expect(element.name).toBe("ul");
            const itemTexts = element.children.map((li) => {
              expect(li.name).toBe("li");
              expect(li.children.length).toBe(1);
              expect(li.children[0]?.name).toBe("#text");
              return li.children[0]?.data;
            });
            expect(itemTexts).toEqual(block.items);
          }
        });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("tokenizes deterministically and never throws", () => {
    fc.assert(
      fc.property(anyText, (input) => {
        const first = tokenize(input);
        const second = tokenize(input);
        expect(second).toEqual(first);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
