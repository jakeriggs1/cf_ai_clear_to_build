// The screenshot and accessibility script (Requirements 21.3 to 21.5 and 26.1).
//
// It opens the App in headless Microsoft Edge with a fresh browser profile, so no window opens and it starts as a new
// visitor. It clicks through the demo the way a reviewer does, then:
//
//   1. After demo step 4 (Load sample, Paste sample email, Send, Apply), when three Venlo builds are Short and the
//      change explanation has finished, it saves a 1440 x 1000 capture as <out>/screenshot.png for the README.
//   2. It opens the same plan in a 375 px wide page, checks that the page has no sideways scroll, and saves
//      <out>/screenshot-375.png.
//   3. It walks the wide page with Tab and prints each stop's role and name, and whether it shows a focus outline.
//      With --snapshot, it also writes the page's accessibility tree (Playwright's ARIA snapshot) to that file.
//   4. It checks that the page connected over its WebSocket and that the browser reported no Content-Security-Policy
//      violation or script error.
//   5. It resets the plan, unless --keep is given.
//
// Usage:
//   node scripts/screenshot.ts --url <base> [--out <dir>] [--snapshot <file>] [--keep]
//
//   --url       The App's base URL: http://127.0.0.1:8787 for `npm run dev`, or the workers.dev URL.
//   --out       Where the two PNG files go. Default: docs.
//   --snapshot  Also write the accessibility tree of the wide page to this file.
//   --keep      Skip the final Reset, so the plan stays.
//
// Exit code: 0 when every check passes, 1 when any check fails, 2 for a usage error.
//
// It needs Microsoft Edge installed (playwright-core drives the installed browser and downloads none). It uses two
// model turns: the sample email and the change explanation.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { Browser, Page } from "playwright-core";

// The functions passed to page.evaluate, waitForFunction and addInitScript run in the browser. This file is checked
// with the server's settings, which have no DOM library, so the few browser globals they use are declared here, for
// this file only.
interface BrowserElement {
  readonly id: string;
  readonly tagName: string;
  readonly textContent: string | null;
  readonly scrollWidth: number;
  getAttribute(name: string): string | null;
  blur?(): void;
}
interface BrowserDocument {
  readonly activeElement: BrowserElement | null;
  readonly body: BrowserElement;
  readonly documentElement: BrowserElement;
  querySelectorAll(selector: string): Iterable<BrowserElement>;
  addEventListener(
    type: "securitypolicyviolation",
    listener: (event: { violatedDirective: string; blockedURI: string }) => void,
  ): void;
}
declare const document: BrowserDocument;
declare const window: { readonly innerWidth: number; __csp?: string[] };
declare function getComputedStyle(el: BrowserElement): { outlineStyle: string; outlineWidth: string; boxShadow: string };

const USAGE = "Usage: node scripts/screenshot.ts --url <base> [--out <dir>] [--snapshot <file>] [--keep]";

/** The longest wait for one step that may call the model. */
const MODEL_STEP_MS = 90_000;
/** The longest wait for a step that doesn't call the model. */
const STEP_MS = 20_000;
/** The chat counts as finished when its text hasn't changed for this long. */
const QUIET_MS = 2_500;
/** The most Tab presses in the walk. */
const MAX_TABS = 80;
/** The one-column panel order below 960 px, from the design. */
const NARROW_ORDER = [
  "board-panel",
  "change-panel",
  "chat-panel",
  "since-panel",
  "detail-panel",
  "review-panel",
  "memory-panel",
];

interface Options {
  url: string;
  out: string;
  snapshot: string | null;
  keep: boolean;
}

function parseOptions(argv: readonly string[]): Options | string {
  let url: string | null = null;
  let out = "docs";
  let snapshot: string | null = null;
  let keep = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string | null => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) return null;
      i += 1;
      return next;
    };
    if (arg === "--url") url = value();
    else if (arg === "--out") out = value() ?? "";
    else if (arg === "--snapshot") snapshot = value();
    else if (arg === "--keep") keep = true;
    else if (arg === "--help" || arg === "-h") return USAGE;
    else return `Unknown option ${arg}.\n${USAGE}`;
  }
  if (url === null) return `--url is required.\n${USAGE}`;
  let base: URL;
  try {
    base = new URL(url);
  } catch {
    return `--url is not a URL: ${url}`;
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") return "--url must start with http:// or https://";
  if (out === "") return "--out needs a directory.";
  return { url: base.origin, out, snapshot, keep };
}

// ---------------------------------------------------------------------------------------------------------------
// Checks and output
// ---------------------------------------------------------------------------------------------------------------

let failed = 0;

function pass(text: string): void {
  console.log(`  pass   ${text}`);
}

function fail(text: string): void {
  failed += 1;
  console.log(`  FAIL   ${text}`);
}

function check(ok: boolean, text: string): void {
  if (ok) pass(text);
  else fail(text);
}

function step(title: string): void {
  console.log(title);
}

const key = (k: string): string => `[data-key="${k}"]`;

/** Waits until the chat panel's text has stopped changing for QUIET_MS. */
async function chatQuiet(page: Page): Promise<void> {
  const deadline = Date.now() + MODEL_STEP_MS;
  let last = "";
  let since = Date.now();
  while (Date.now() < deadline) {
    const now = await page.locator("#chat-panel").innerText();
    if (now !== last) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since >= QUIET_MS) {
      return;
    }
    await page.waitForTimeout(250);
  }
  throw new Error("the chat kept changing for 90 s");
}

/** The number of board rows whose status pill reads `label`. */
async function pills(page: Page, label: string): Promise<number> {
  return page.locator(".board-table tbody .pill").filter({ hasText: new RegExp(`^${label}$`) }).count();
}

// ---------------------------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------------------------

interface FocusStop {
  aria: string;
  dataKey: string | null;
  outline: boolean;
}

async function focusStop(page: Page): Promise<FocusStop | null> {
  const info = await page.evaluate(() => {
    const el = document.activeElement;
    if (el === null || el === document.body || el === document.documentElement) return null;
    const style = getComputedStyle(el);
    const outline = style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0;
    const shadow = style.boxShadow !== "none" && style.boxShadow !== "";
    return {
      dataKey: el.getAttribute("data-key"),
      outline: outline || shadow,
      tag: el.tagName,
      text: (el.textContent ?? "").replace(/\s+/g, " ").trim(),
    };
  });
  if (info === null) return null;
  let aria = (await page.locator(":focus").ariaSnapshot()).split("\n")[0]?.trim() ?? "";
  // A <summary> is a disclosure control named by its text, but Playwright's ARIA snapshot shows it as plain text.
  if (info.tag === "SUMMARY" && info.text !== "" && !/"[^"]+"/.test(aria)) aria = `- summary "${info.text}"`;
  return { aria, dataKey: info.dataKey, outline: info.outline };
}

async function run(options: Options, browser: Browser): Promise<void> {
  mkdirSync(options.out, { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });

  // Collect what the browser reports: CSP violations, script errors and the agent's WebSocket.
  await context.addInitScript(() => {
    const seen: string[] = [];
    window.__csp = seen;
    document.addEventListener("securitypolicyviolation", (e) => seen.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  const errors: string[] = [];
  const sockets: { url: string; frames: number }[] = [];
  const watch = (page: Page): void => {
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    page.on("websocket", (ws) => {
      const entry = { url: ws.url(), frames: 0 };
      sockets.push(entry);
      ws.on("framereceived", () => {
        entry.frames += 1;
      });
    });
  };

  const page = await context.newPage();
  watch(page);

  step("[1/5] Demo steps 1 to 4 in a 1440 px page");
  await page.goto(options.url, { waitUntil: "load" });
  await page.locator(`${key("empty:load")}:not([disabled])`).click({ timeout: STEP_MS });
  await page.locator(".board-table tbody tr").nth(7).waitFor({ timeout: STEP_MS });
  check((await page.locator(".board-table tbody tr").count()) === 8, "Load sample fills the board with 8 builds");
  check((await pills(page, "At risk")) === 1, "1 build is At risk");

  await page.locator(key("chat:paste")).click({ timeout: STEP_MS });
  check((await page.locator(key("chat:input")).inputValue()).includes("PO-4471"), "Paste sample email fills the box");
  await page.locator(key("chat:send")).click();
  await page.locator(`${key("card:apply")}:not([disabled])`).click({ timeout: MODEL_STEP_MS });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll(".board-table tbody .pill")].filter((p) => p.textContent?.trim() === "Short")
        .length === 3,
    undefined,
    { timeout: STEP_MS },
  );
  pass("After Apply, 3 builds are Short");
  await chatQuiet(page);
  pass("The change explanation has finished");

  await page.mouse.move(0, 0);
  const shot = join(options.out, "screenshot.png");
  await page.screenshot({ path: shot });
  pass(`Saved ${shot}`);

  step("[2/5] The same plan in a 375 px page");
  const narrow = await context.newPage();
  watch(narrow);
  await narrow.setViewportSize({ width: 375, height: 812 });
  await narrow.goto(options.url, { waitUntil: "load" });
  await narrow.locator(".board-table tbody tr").nth(7).waitFor({ timeout: STEP_MS });
  const widths = await narrow.evaluate(() => ({
    inner: window.innerWidth,
    doc: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  check(
    widths.doc <= widths.inner && widths.body <= widths.inner,
    `No sideways scroll at 375 px (page ${widths.doc} px, body ${widths.body} px, window ${widths.inner} px)`,
  );
  // Below 960 px the panels form one column in the design's order (client/main.ts, arrangePanels).
  const order = await narrow.evaluate(() =>
    [...document.querySelectorAll("main section:not([hidden])")].map((s) => s.id).filter((id) => id.endsWith("-panel")),
  );
  const designOrder = NARROW_ORDER.filter((id) => order.includes(id));
  check(
    order.join(",") === designOrder.join(","),
    `The panels at 375 px are in the design's one-column order: ${order.join(", ")}`,
  );
  const narrowShot = join(options.out, "screenshot-375.png");
  await narrow.screenshot({ path: narrowShot });
  pass(`Saved ${narrowShot}`);
  await narrow.close();

  step("[3/5] Tab walk in the 1440 px page");
  await page.locator("body").click({ position: { x: 1, y: 1 } });
  await page.evaluate(() => document.activeElement?.blur?.());
  const stops: FocusStop[] = [];
  for (let i = 0; i < MAX_TABS; i++) {
    await page.keyboard.press("Tab");
    const stop = await focusStop(page);
    if (stop === null) break;
    if (stops.length > 0 && stop.dataKey !== null && stop.dataKey === stops[0].dataKey) break;
    stops.push(stop);
  }
  stops.forEach((s, i) => {
    console.log(`  tab ${String(i + 1).padStart(2)}  ${s.outline ? "outline" : "NO OUTLINE"}  ${s.aria}`);
  });
  check(stops.length >= 10, `The walk reached ${stops.length} focus stops`);
  const unnamed = stops.filter((s) => !/"[^"]+"/.test(s.aria));
  check(unnamed.length === 0, `Every focus stop has an accessible name${unnamed.length > 0 ? `: ${unnamed.map((s) => s.aria).join("; ")}` : ""}`);
  const noOutline = stops.filter((s) => !s.outline);
  check(noOutline.length === 0, `Every focus stop shows a focus outline${noOutline.length > 0 ? `: ${noOutline.map((s) => s.aria).join("; ")}` : ""}`);
  if (options.snapshot !== null) {
    writeFileSync(options.snapshot, await page.locator("body").ariaSnapshot(), "utf8");
    pass(`Saved the accessibility tree to ${options.snapshot}`);
  }

  step("[4/5] What the browser reported");
  const csp = await page.evaluate(() => window.__csp ?? ["the CSP listener did not run"]);
  check(csp.length === 0, `No Content-Security-Policy violation${csp.length > 0 ? `: ${csp.join("; ")}` : ""}`);
  check(errors.length === 0, `No script errors${errors.length > 0 ? `: ${errors.join("; ")}` : ""}`);
  const agent = sockets.filter((s) => s.url.includes("/agents/plan-agent/"));
  check(agent.length >= 1 && agent.every((s) => s.frames > 0), "The page connected to its agent over a WebSocket and got messages");

  step("[5/5] Reset");
  if (options.keep) {
    console.log("  note   --keep: the plan stays.");
  } else {
    await page.locator(key("header:reset")).click();
    await page.locator("dialog[open] .btn-danger").click({ timeout: STEP_MS });
    await page.locator(key("empty:load")).waitFor({ timeout: STEP_MS });
    pass("Reset shows the empty state");
  }
  await context.close();
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  if (typeof options === "string") {
    console.error(options);
    return options === USAGE ? 0 : 2;
  }
  console.log(`Clear to Build screenshots and accessibility check\n  URL  ${options.url}\n  Out  ${options.out}`);
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    await run(options, browser);
  } catch (error) {
    fail(`The run stopped: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  } finally {
    await browser.close();
  }
  console.log(failed === 0 ? "Result: PASS" : `Result: FAIL (${failed} failed)`);
  return failed === 0 ? 0 : 1;
}

process.exitCode = await main();
