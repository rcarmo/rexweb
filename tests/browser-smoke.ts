import { checkUploads } from "./upload-browser-checks";
import { checkViewerPanes } from "./viewer-browser-checks";
import { checkWebAuth } from "./web-auth-browser";
import { checkBrowserClipboard } from "./clipboard-browser-checks";
import { checkTerminalColors } from "./terminal-colors-browser";
import { checkViewport } from "./viewport-browser-checks";
import { checkReplay } from "./replay-browser-checks";
import { checkAlternateScreen } from "./alternate-screen-browser-checks";
import { checkSessionRecovery } from "./session-recovery-browser-checks";
import { checkSessionLifecycle } from "./session-lifecycle-browser";
import { checkRenderer } from "./renderer-browser-checks";
import { checkGPU } from "./gpu-browser-checks";
import { checkBidi } from "./bidi-browser-checks";
import { chromium } from "../web/node_modules/playwright";
import { mkdtemp, rm } from "node:fs/promises";
import { resolve, join } from "node:path";

const scratch = await mkdtemp("/tmp/rexweb-browser.");
const server = Bun.spawn(
  [
    resolve("bin/rexweb"),
    "-mode",
    "web",
    "-listen",
    "127.0.0.1:0",
    "-session-socket",
    join(scratch, "run/session.sock"),
    "-workspace",
    join(scratch, "work"),
  ],
  { stdout: "pipe", stderr: "pipe" },
);
let logs = "";
void (async () => {
  for await (const data of server.stderr)
    logs += new TextDecoder().decode(data);
})();
const shared = Boolean(process.env.BROWSER_CDP_URL);
const browser = await (async () => {
  try {
    return shared
      ? await chromium.connectOverCDP(process.env.BROWSER_CDP_URL!)
      : await chromium.launch();
  } catch (error) {
    server.kill();
    await server.exited;
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
})();
const context = shared
  ? browser.contexts()[0]
  : await browser.newContext({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 800, height: 900 },
    });
const page = await context.newPage();
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const frames: { block: string; data: string }[] = [];
const dimensions = new Map<string, { width: number; height: number }>();
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("websocket", (socket) => {
  const block = new URL(socket.url()).searchParams.get("block") ?? "";
  socket.on("framesent", (e) => {
    try {
      const [kind, data] = JSON.parse(String(e.payload));
      if (kind === "stdin") frames.push({ block, data });
      else if (kind === "resize") dimensions.set(block, data);
    } catch {}
  });
});
async function helperCount(count = 1) {
  assert(
    (await page.locator(".mobile-keybar").count()) === count,
    "duplicate/missing keyboard toolbar",
  );
  assert(
    (await page.locator("[data-mobile-keyboard-input]").count()) === count,
    "duplicate/missing keyboard input",
  );
  assert(
    (await page.locator("style[data-mobile-keyboard-style]").count()) === count,
    "duplicate/missing keyboard stylesheet",
  );
}
async function typeMobile(data: string) {
  await page.locator("[data-mobile-keyboard-input]").evaluate(
    (input, data) =>
      input.dispatchEvent(
        new InputEvent("beforeinput", {
          inputType: "insertText",
          data,
          bubbles: true,
          cancelable: true,
        }),
      ),
    data,
  );
  await page.waitForTimeout(100);
}
try {
  for (let i = 0; i < 100 && !logs.includes("Ready:"); i++) {
    assert(server.exitCode === null, "server exited: " + logs);
    await Bun.sleep(50);
  }
  const address = logs.match(/Web listener at (\S+)/)?.[1];
  assert(address, "no listener: " + logs);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setTouchEmulationEnabled", {
    enabled: true,
    maxTouchPoints: 1,
  });
  await page.goto(`http://${address}`);
  await page.waitForSelector(".webterm-terminal.-connected");
  await helperCount();
  await checkViewport(page);
  await page.locator(".mobile-keybar").evaluate((el) => {
    el.dataset.testIdentity = "original";
  });
  await page
    .getByRole("button", { name: "Split right", exact: true })
    .first()
    .click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".webterm-terminal.-connected").length === 2,
  );
  await helperCount();
  const panes = page.locator(".pane");
  // Search belongs to the focused pane, not every mounted renderer.
  await panes.nth(0).locator(".webterm-terminal").click();
  await typeMobile("printf 'SEARCH-%s\\n' LEFTONLY\r");
  await panes.nth(1).locator(".webterm-terminal").click();
  await typeMobile("printf 'SEARCH-%s\\n' RIGHTONLY\r");
  await page.getByRole("button", { name: "Find in pane", exact: true }).click();
  await page
    .getByRole("searchbox", { name: "Find in focused pane", exact: true })
    .fill("SEARCH-LEFTONLY");
  await page.waitForTimeout(200);
  assert(
    (await page.locator("#search-results").textContent()) === "0 matches",
    "search leaked from the other pane",
  );
  await panes.nth(0).locator(".webterm-terminal").click();
  await page.waitForFunction(
    () => document.querySelector("#search-results")?.textContent === "1 / 1",
  );
  await page.locator("#search-case").check();
  await page.locator("#search-text").fill("search-leftonly");
  await page.waitForFunction(
    () =>
      document.querySelector("#search-results")?.textContent === "0 matches",
  );
  await page.locator("#search-case").uncheck();
  await page.locator("#search-regex").check();
  await page.locator("#search-text").fill("SEARCH-(LEFT|RIGHT)ONLY");
  await page.waitForFunction(
    () => document.querySelector("#search-results")?.textContent === "1 / 1",
  );
  await page.locator("#search-text").fill("(a)\\1");
  await page.waitForFunction(
    () =>
      document.querySelector("#search-results")?.textContent ===
      "Invalid expression",
  );
  await page.locator("#search-regex").uncheck();
  await page.locator("#search-word").check();
  await page.locator("#search-text").fill("LEFT");
  await page.waitForFunction(
    () =>
      document.querySelector("#search-results")?.textContent === "0 matches",
  );
  await page.locator("#search-word").uncheck();
  await page.locator("#search-text").fill("SEARCH-LEFTONLY");
  await page.waitForFunction(
    () => document.querySelector("#search-results")?.textContent === "1 / 1",
  );
  await page
    .getByRole("searchbox", { name: "Find in focused pane", exact: true })
    .focus();
  await page.keyboard.press("Escape");
  assert(
    await page.locator("#search-bar").isHidden(),
    "Escape did not close search",
  );
  await page.keyboard.press("Control+f");
  assert(
    await page
      .locator("#search-text")
      .evaluate((el) => document.activeElement === el),
    "Ctrl+F did not focus terminal search",
  );
  await page.keyboard.press("Escape");
  // The singleton input moves between panes rather than leaving IME at (0,0).
  await panes.nth(1).locator(".webterm-terminal").click();
  const anchored = await page
    .locator("[data-mobile-keyboard-input]")
    .boundingBox();
  const targetBox = await panes
    .nth(1)
    .locator(".webterm-terminal")
    .boundingBox();
  assert(
    anchored &&
      targetBox &&
      anchored.x >= targetBox.x &&
      anchored.x < targetBox.x + targetBox.width &&
      anchored.y >= targetBox.y &&
      anchored.y < targetBox.y + targetBox.height,
    "shared IME input is outside the focused pane",
  );
  // iPadOS Safari may send Backspace as keydown without beforeinput because
  // the shared textarea is empty. The terminal must still receive DEL once.
  const ipadKeyStart = frames.length;
  await page.locator("[data-mobile-keyboard-input]").evaluate((input) => {
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Backspace",
        code: "Backspace",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await page.waitForTimeout(100);
  assert(
    frames
      .slice(ipadKeyStart)
      .map((frame) => frame.data)
      .join("") === "\x7f",
    "iPad Backspace keydown did not send exactly one DEL: " +
      JSON.stringify(frames.slice(ipadKeyStart)),
  );
  // Native Copy stages only the current selection in the one shared input.
  // Stub clipboard writers during selection so the test never replaces the
  // operator's system clipboard; inspect the native copy event's payload.
  await panes.nth(0).locator(".webterm-terminal").click();
  const copyBlock = frames.find((f) => f.data.includes("LEFTONLY"))?.block;
  const cells = copyBlock ? dimensions.get(copyBlock) : undefined;
  const copyCanvas = panes.nth(0).locator(".webterm-terminal canvas").first();
  const copyBox = await copyCanvas.boundingBox();
  assert(cells && copyBox, "missing terminal cell dimensions");
  await copyCanvas.evaluate(
    (canvas, point) => {
      const clipboard = navigator.clipboard;
      const write = clipboard?.write,
        writeText = clipboard?.writeText;
      try {
        if (clipboard) {
          clipboard.write = async () => {};
          clipboard.writeText = async () => {};
        }
        canvas.dispatchEvent(
          new MouseEvent("click", {
            detail: 2,
            clientX: point.x,
            clientY: point.y,
            bubbles: true,
            cancelable: true,
          }),
        );
      } finally {
        if (clipboard) {
          clipboard.write = write;
          clipboard.writeText = writeText;
        }
      }
    },
    {
      x: copyBox.x + (copyBox.width / cells.width) * 5.5,
      y: copyBox.y + (copyBox.height / cells.height) * 1.5,
    },
  );
  await panes.nth(0).locator(".webterm-terminal").dispatchEvent("contextmenu");
  const copyInput = page.locator("[data-mobile-keyboard-input]");
  const staged = await copyInput.inputValue();
  assert(
    staged === "SEARCH-LEFTONLY",
    "native Copy did not stage the terminal selection: " +
      JSON.stringify(staged),
  );
  const copied = await copyInput.evaluate((input) => {
    const data = new DataTransfer();
    input.dispatchEvent(
      new ClipboardEvent("copy", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
    return data.getData("text/plain");
  });
  assert(
    copied === staged && (await copyInput.inputValue()) === "",
    "native Copy lost or retained staged clipboard text",
  );
  await panes.nth(0).locator(".webterm-terminal").click();
  const beforeInput = await copyInput.boundingBox();
  await typeMobile("LEFT-TOKEN");
  const afterInput = await copyInput.boundingBox();
  assert(
    beforeInput && afterInput && afterInput.x > beforeInput.x,
    "IME did not follow horizontal cursor movement",
  );

  const left = frames.find((f) => f.data === "LEFT-TOKEN")?.block;
  assert(left, "left pane received no input");
  await panes.nth(1).locator(".webterm-terminal").click();
  await page.locator('[data-modifier="ctrl"]').dispatchEvent("pointerdown");
  const ctrlStart = frames.length;
  await typeMobile("c");
  // The socket frame can arrive after the input batching delay on a busy CI runner.
  const ctrlFrame = () =>
    frames.slice(ctrlStart).find((f) => f.data === "\x03");
  const ctrlDeadline = Date.now() + 2500;
  while (!ctrlFrame() && Date.now() < ctrlDeadline) await Bun.sleep(20);
  const right = ctrlFrame()?.block;
  assert(
    right && right !== left,
    "Ctrl input was not routed to the right pane",
  );
  assert(
    (await page.locator('[data-modifier="ctrl"]').getAttribute("class")) !==
      "active",
    "modifier did not reset",
  );
  // A modifier selected on one pane must not leak to another pane.
  await page.locator('[data-modifier="ctrl"]').dispatchEvent("pointerdown");
  await panes.nth(0).locator(".webterm-terminal").click();
  await typeMobile("x");
  assert(
    frames.some((f) => f.block === left && f.data === "x"),
    "modifier leaked across focus change",
  );
  // Paste must use Ghostty's sanitisation and bracketed-paste mode, and
  // duplicate paste/beforeinput notifications must not type text twice.
  await typeMobile("\x03");
  await typeMobile("printf '\\033[?2004h'\r");
  await page.waitForTimeout(300);
  const pasted = "paste-λ\nsecond\x1b[201~";
  let from = frames.length;
  await page.locator("[data-mobile-keyboard-input]").evaluate((input, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    input.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
    input.dispatchEvent(
      new InputEvent("beforeinput", {
        inputType: "insertFromPaste",
        data: text,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, pasted);
  await page.waitForTimeout(100);
  let sent = frames.slice(from);
  assert(
    sent.length === 1 &&
      sent[0].block === left &&
      sent[0].data === "\x1b[200~paste-λ\nsecond [201~\x1b[201~",
    "mobile bracketed paste was corrupted or duplicated: " +
      JSON.stringify(sent),
  );
  // The beforeinput-only path is used by some mobile browsers.
  from = frames.length;
  await page.locator("[data-mobile-keyboard-input]").evaluate((input) =>
    input.dispatchEvent(
      new InputEvent("beforeinput", {
        inputType: "insertFromPaste",
        data: "fallback-paste",
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  await page.waitForTimeout(100);
  assert(
    frames
      .slice(from)
      .map((f) => f.data)
      .join("") === "\x1b[200~fallback-paste\x1b[201~",
    "mobile paste fallback failed: " + JSON.stringify(frames.slice(from)),
  );
  // Large Unicode pastes remain ordered and below the server's message limit.
  const large = "a".repeat(8191) + "😀" + "λ".repeat(70000);
  const wrapped = "\x1b[200~" + large + "\x1b[201~";
  const bytes = new TextEncoder().encode(wrapped).length;
  await panes.nth(1).locator(".webterm-terminal").click();
  await typeMobile(
    `printf '\\033[?2004h'; stty -echo -icanon min 1 time 0; head -c ${bytes} > "$TMPDIR/paste-check"; stty echo icanon; printf '\\033[?2004l'\r`,
  );
  await page.waitForTimeout(300);
  from = frames.length;
  await page.locator("[data-mobile-keyboard-input]").evaluate((input, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    input.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, large);
  await page.waitForTimeout(500);
  sent = frames.slice(from);
  assert(
    sent.map((f) => f.data).join("") === wrapped,
    "large Unicode paste lost bytes",
  );
  for (let i = 0; i < 100; i++) {
    if ((await Bun.file(join(scratch, "work/.tmp/paste-check")).size) === bytes)
      break;
    await page.waitForTimeout(50);
  }
  assert(
    (await Bun.file(join(scratch, "work/.tmp/paste-check")).text()) === wrapped,
    "PTY received corrupt large paste",
  );
  assert(
    sent.every(
      (f) =>
        new TextEncoder().encode(JSON.stringify(["stdin", f.data])).length <
        65536,
    ),
    "oversized stdin frame",
  );
  assert(
    (await page.locator(".webterm-terminal.-connected").count()) === 2,
    "large paste disconnected terminal",
  );
  // IME must send the committed result, never intermediate composition text.
  await panes.nth(0).locator(".webterm-terminal").click();
  from = frames.length;
  await page.locator("[data-mobile-keyboard-input]").evaluate((input) => {
    input.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true }),
    );
    input.dispatchEvent(
      new InputEvent("beforeinput", {
        inputType: "insertCompositionText",
        data: "ni",
        isComposing: true,
        bubbles: true,
      }),
    );
    (input as HTMLTextAreaElement).value = "ni";
    input.dispatchEvent(
      new InputEvent("input", {
        inputType: "insertCompositionText",
        data: "ni",
        isComposing: true,
        bubbles: true,
      }),
    );
    input.dispatchEvent(
      new CompositionEvent("compositionend", { data: "你", bubbles: true }),
    );
    input.dispatchEvent(
      new InputEvent("beforeinput", {
        inputType: "insertText",
        data: "你",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await page.waitForTimeout(100);
  assert(
    frames
      .slice(from)
      .map((f) => f.data)
      .join("") === "你",
    "IME committed text was lost or duplicated",
  );
  await panes
    .nth(1)
    .getByRole("button", { name: "Close pane", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Close pane", exact: true })
    .last()
    .click();
  await page.waitForFunction(
    () => document.querySelectorAll(".pane").length === 1,
  );
  await helperCount();
  assert(
    (await page
      .locator(".mobile-keybar")
      .getAttribute("data-test-identity")) === "original",
    "closing a pane replaced the shared helper",
  );
  await panes.nth(0).locator(".webterm-terminal").click();
  await typeMobile("SURVIVOR");
  assert(
    frames.some((f) => f.block === left && f.data === "SURVIVOR"),
    "surviving pane lost keyboard input",
  );
  // Closing the final pane disposes the document helper; a new tab recreates one.
  await page
    .getByRole("button", { name: "Close pane", exact: true })
    .first()
    .click();
  await page
    .getByRole("button", { name: "Close pane", exact: true })
    .last()
    .click();
  await page.waitForFunction(
    () => document.querySelectorAll(".pane").length === 0,
  );
  await helperCount(0);
  await page
    .getByRole("button", { name: "New tab", exact: true })
    .first()
    .click();
  await page.waitForSelector(".webterm-terminal.-connected");
  await helperCount();
  assert(!errors.length, "browser exceptions: " + errors.join("; "));
  // Desktop clipboard events use the renderer's input handler as well.
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await page.reload();
  await page.waitForSelector(".webterm-terminal.-connected");
  await helperCount(0);
  const desktop = page.locator(".webterm-terminal").first();
  await desktop.click();
  from = frames.length;
  await desktop.evaluate((input) => {
    const data = new DataTransfer();
    data.setData("text/plain", "desktop-λ\ntext\x1b");
    input.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await page.waitForTimeout(100);
  assert(
    frames
      .slice(from)
      .map((f) => f.data)
      .join("") === "desktop-λ\ntext ",
    "desktop paste failed",
  );
  // The renderer-owned desktop input uses the same native-copy contract.
  await desktop.click();
  await page.keyboard.press("Control+c");
  await page.keyboard.type("printf '\\033[2J\\033[HCOPY-%s\\n' DESKTOP");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  const desktopCanvas = desktop.locator("canvas").first();
  const desktopBox = await desktopCanvas.boundingBox();
  const desktopCells = [...dimensions.values()].at(-1);
  assert(desktopBox && desktopCells, "missing desktop metrics");
  await desktopCanvas.evaluate(
    (canvas, point) => {
      const clipboard = navigator.clipboard;
      const write = clipboard?.write,
        writeText = clipboard?.writeText;
      try {
        if (clipboard) {
          clipboard.write = async () => {};
          clipboard.writeText = async () => {};
        }
        canvas.dispatchEvent(
          new MouseEvent("click", {
            detail: 2,
            clientX: point.x,
            clientY: point.y,
            bubbles: true,
            cancelable: true,
          }),
        );
      } finally {
        if (clipboard) {
          clipboard.write = write;
          clipboard.writeText = writeText;
        }
      }
    },
    {
      x: desktopBox.x + (desktopBox.width / desktopCells.width) * 4.5,
      y: desktopBox.y + (desktopBox.height / desktopCells.height) * 0.5,
    },
  );
  await desktop.dispatchEvent("contextmenu");
  const desktopInput = desktop.locator("textarea").first();
  assert(
    (await desktopInput.inputValue()) === "COPY-DESKTOP",
    "desktop native copy did not stage selection",
  );
  const desktopCopied = await desktopInput.evaluate((input) => {
    const data = new DataTransfer();
    input.dispatchEvent(
      new ClipboardEvent("copy", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
    return data.getData("text/plain");
  });
  assert(
    desktopCopied === "COPY-DESKTOP" &&
      (await desktopInput.inputValue()) === "",
    "desktop native copy payload failed",
  );
  const exportResponse = page.waitForResponse(
    (response) =>
      response.url().includes("/api/capture?") &&
      response.request().method() === "GET",
  );
  await page
    .getByRole("button", { name: "Command palette", exact: true })
    .click();
  await page.locator("#chooser-filter").fill("Export terminal as text");
  await page
    .getByRole("button", { name: "Export terminal as text", exact: true })
    .click();
  const exported = await exportResponse;
  assert(
    exported.ok() && (await exported.text()).includes("COPY-DESKTOP"),
    "command-palette export did not read the focused server terminal",
  );
  // Program reports are authoritative server metadata, not inferred from output.
  await desktop.click();
  await page.keyboard.type(
    "printf '\\033]7501;state=working:progress=42:app=test-agent\\007'; printf '\\033]0;status-pane\\007'",
  );
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => document.querySelector(".pane-status")?.textContent === "working 42%",
  );
  assert(
    (await page.locator(".pane-label").first().textContent()) === "status-pane",
    "title metadata did not reach the pane header",
  );
  // Default supported shells emit OSC 133 marks. Navigation is client-side and
  // must not type arrows or commands into the running shell.
  await desktop.click();
  await page.keyboard.type(
    "printf '\\033[?25l'; i=0; while [ $i -lt 80 ]; do printf 'ROW-%s\\n' $i; i=$((i+1)); done",
  );
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  const promptCanvas = desktop.locator("canvas").first();
  const beforePrompt = await promptCanvas.evaluate((canvas) =>
    (canvas as HTMLCanvasElement).toDataURL(),
  );
  const beforeNavigation = frames.length;
  await page
    .getByRole("button", { name: "Command palette", exact: true })
    .click();
  await page.locator("#chooser-filter").fill("Previous prompt");
  await page
    .getByRole("button", { name: "Previous prompt", exact: true })
    .click();
  await page.waitForTimeout(100);
  const afterPrompt = await promptCanvas.evaluate((canvas) =>
    (canvas as HTMLCanvasElement).toDataURL(),
  );
  assert(
    afterPrompt !== beforePrompt,
    "prompt navigation did not move the visible terminal",
  );
  assert(
    frames.length === beforeNavigation,
    "prompt navigation sent shell input",
  );
  // Rendering preferences reload/reconnect the same server session.
  const sameSession = new URL(page.url()).searchParams.get("session");
  await page
    .getByRole("button", { name: "Command palette", exact: true })
    .click();
  await page.locator("#chooser-filter").fill("Enable RTL/BiDi (reload)");
  await page
    .getByRole("button", { name: "Enable RTL/BiDi (reload)", exact: true })
    .click();
  await page.waitForURL((url) => url.searchParams.get("bidi") === "1");
  await page.waitForSelector(".webterm-terminal.-connected");
  await helperCount(0);
  assert(
    new URL(page.url()).searchParams.get("session") === sameSession,
    "BiDi reload switched sessions",
  );
  await page
    .getByRole("button", { name: "Command palette", exact: true })
    .click();
  await page.locator("#chooser-filter").fill("Try WebGPU compositor (reload)");
  await page
    .getByRole("button", {
      name: "Try WebGPU compositor (reload)",
      exact: true,
    })
    .click();
  await page.waitForURL((url) => url.searchParams.get("renderer") === "webgpu");
  await page.waitForSelector(".webterm-terminal.-connected");
  await helperCount(0);
  assert(
    new URL(page.url()).searchParams.get("session") === sameSession,
    "renderer reload switched sessions",
  );
  assert(
    (await page.locator(".pane-label").first().textContent()) === "status-pane",
    "reload lost server terminal metadata",
  );
  await cdp.send("Emulation.setTouchEmulationEnabled", {
    enabled: true,
    maxTouchPoints: 1,
  });
  await page.reload();
  await page.waitForSelector(".webterm-terminal.-connected");
  await helperCount();
  // Keep naming/bell output after fixed-row selection checks above.
  await page.locator(".window-tab").first().dblclick();
  await page.locator("#action-name").fill("Named tab");
  await page.getByRole("button", { name: "Save name", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".window-tab")?.textContent === "Named tab",
  );
  await page
    .getByRole("button", { name: "Split right", exact: true })
    .first()
    .click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".webterm-terminal.-connected").length === 2,
  );
  const leftHeader = panes.nth(0).locator(".pane-header");
  const rightHeader = panes.nth(1).locator(".pane-header");
  const leftBell = leftHeader.locator(".pane-bell");
  const rightBell = rightHeader.locator(".pane-bell");
  await rightHeader.locator(".pane-label").click();
  await leftHeader.locator(".pane-label").click();
  await typeMobile(
    "sleep 1.2; printf '\\033]0;bell-check-title\\007\\033]7501;state=working:id=bell-check\\007'\r",
  );
  await page.waitForFunction(
    () =>
      document.querySelector(".pane-label")?.textContent === "bell-check-title",
  );
  assert(
    (await leftBell.isHidden()) &&
      (await rightBell.isHidden()) &&
      !(await page.title()).startsWith("🔔"),
    "BEL-terminated title/status updates rang a bell",
  );

  await typeMobile("printf '\\007'\r");
  await leftBell.waitFor({ state: "visible" });
  const sessionTitle = (await page
    .locator("#session-label")
    .textContent())!.trim();
  assert(
    (await rightBell.isHidden()) &&
      (await page.title()) === `🔔 ${sessionTitle} · bell-check-title`,
    "left bell did not prefix the active session and pane title",
  );
  await rightHeader.locator(".pane-label").click();
  assert(
    await leftBell.isVisible(),
    "clicking another pane cleared the left bell",
  );
  await typeMobile("printf '\\007'\r");
  await rightBell.waitFor({ state: "visible" });
  await leftHeader.locator(".pane-label").click();
  assert(
    (await leftBell.isHidden()) &&
      (await rightBell.isVisible()) &&
      (await page.title()).startsWith("🔔"),
    "acknowledging the left bell cleared the right bell or title",
  );
  await rightHeader.locator(".pane-label").click();
  assert(
    (await rightBell.isHidden()) && !(await page.title()).startsWith("🔔"),
    "last acknowledgement did not clear the title",
  );

  // Ring with no browser connected, then verify the bell survives replay and
  // that acknowledgement survives a reload in the same browser tab.
  await leftHeader.locator(".pane-label").click();
  const workspaceURL = page.url();
  const metadataURL = new URL("api/sessions", workspaceURL);
  metadataURL.searchParams.set(
    "session",
    new URL(workspaceURL).searchParams.get("session")!,
  );
  async function countLeftBells() {
    const { view } = await (await fetch(metadataURL)).json();
    const pane = Object.values(
      view.terminal_metadata as Record<
        string,
        { title: string; bell_count?: number }
      >,
    ).find((pane) => pane.title === "bell-check-title");
    assert(pane, "missing metadata for left bell pane");
    return pane.bell_count ?? 0;
  }
  const previousBells = await countLeftBells();
  await typeMobile(
    'touch "$TMPDIR/bell-armed"; while [ ! -f "$TMPDIR/bell-trigger" ]; do sleep 0.05; done; printf \'\\007\'\r',
  );
  const armed = Bun.file(join(scratch, "work/.tmp/bell-armed"));
  for (let i = 0; i < 100 && !(await armed.exists()); i++) await Bun.sleep(50);
  assert(await armed.exists(), "detached bell command was not armed");
  await page.goto("about:blank");
  await Bun.write(join(scratch, "work/.tmp/bell-trigger"), "");
  for (let i = 0; i < 100 && (await countLeftBells()) === previousBells; i++)
    await Bun.sleep(50);
  assert(
    (await countLeftBells()) === previousBells + 1,
    "bell did not ring while disconnected",
  );
  await page.goto(workspaceURL);
  await leftBell.waitFor({ state: "visible" });
  assert(
    (await rightBell.isHidden()) && (await page.title()).startsWith("🔔"),
    "missed bell was not restored to its pane",
  );
  await leftHeader.locator(".pane-label").click();
  await page.reload();
  await page.waitForFunction(
    () =>
      document.querySelector(".pane-label")?.textContent === "bell-check-title",
  );
  assert(
    (await leftBell.isHidden()) &&
      (await rightBell.isHidden()) &&
      !(await page.title()).startsWith("🔔"),
    "reloading restored an acknowledged bell",
  );
  const reopened = await page.context().newPage();
  try {
    await reopened.goto(workspaceURL);
    await reopened.waitForFunction(
      () =>
        document.querySelector(".pane-label")?.textContent ===
        "bell-check-title",
    );
    assert(
      (await reopened.locator(".pane-bell:not([hidden])").count()) === 0 &&
        !(await reopened.title()).startsWith("🔔"),
      "reopening the workspace in a fresh tab restored an acknowledged bell",
    );
  } finally {
    await reopened.close();
  }
  console.log(
    "Bell checks passed: OSC terminators stay silent, missed bells survive disconnect, and acknowledged bells stay cleared in new tabs.",
  );
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  await checkReplay(page, `http://${address}`);
  await checkAlternateScreen(page, `http://${address}`);
  await checkSessionRecovery(page, `http://${address}`);
  await checkTerminalColors(page, `http://${address}`);
  await checkRenderer(page);
  await checkGPU(page);
  await checkBidi(page);
  await checkWebAuth();
  await checkBrowserClipboard(browser, `http://${address}`);
  await checkUploads();
  await checkViewerPanes();
  await checkSessionLifecycle();
  assert(!errors.length, "browser exceptions: " + errors.join("; "));
  console.log(
    "Browser smoke passed: mobile/desktop paste, bracketed paste, Unicode chunking, IME, focused-pane routing; one shared keyboard; no page exceptions.",
  );
} finally {
  await page.close();
  if (!shared) await browser.close();
  server.kill();
  await server.exited;
  await rm(scratch, { recursive: true, force: true });
}
// Do not close the managed browser/context; disconnect this automation client.
if (shared) process.exit(0);
