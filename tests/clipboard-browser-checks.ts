import assert from "node:assert/strict";
import type { Browser } from "../web/node_modules/playwright";

export async function checkBrowserClipboard(browser: Browser, origin: string) {
  assert.equal(
    browser.browserType().name(),
    "chromium",
    "system clipboard check requires Chromium clipboard permissions",
  );
  const context = await browser.newContext({
    viewport: { width: 1000, height: 720 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const page = await context.newPage();
  const action = async (body: object) => {
    const response = await fetch(origin + "/api/action", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert(response.ok, await response.clone().text());
    return response.json();
  };
  const { session_id: session } = await action({
    op: "create",
    label: "Clipboard check",
    window_label: "Pi-style TUI",
  });
  try {
    const sent: string[] = [];
    page.on("websocket", (socket) =>
      socket.on("framesent", (event) => {
        try {
          const [kind, data] = JSON.parse(String(event.payload));
          if (kind === "stdin") sent.push(data);
        } catch {
          /* Binary and resize frames are ignored here. */
        }
      }),
    );
    await page.goto(origin + "/?" + new URLSearchParams({ session }));
    await page.bringToFront();
    await page.locator(".webterm-terminal.-connected").waitFor();

    // 1. Browser native selection highlights are disabled on workspace chrome
    // and terminal surfaces, while text inputs remain selectable.
    const selectionStyles = await page.evaluate(() => {
      const body = getComputedStyle(document.body).userSelect;
      const terminal = getComputedStyle(
        document.querySelector(".webterm-terminal")!,
      ).userSelect;
      const search = getComputedStyle(
        document.querySelector("#search-text")!,
      ).userSelect;
      return { body, terminal, search };
    });
    assert.equal(selectionStyles.body, "none", "body allowed native selection");
    assert.equal(
      selectionStyles.terminal,
      "none",
      "terminal allowed native selection",
    );
    assert.equal(
      selectionStyles.search,
      "text",
      "search input lost text selection",
    );

    // 2. Shift+drag and Alt+drag copy to the real clipboard on mouse release in
    // a repainting, mouse-reporting TUI; right-click and keyboard copy work too.
    await page.locator(".webterm-terminal").click();
    await page.keyboard.insertText(
      "printf '\\033[?1049h\\033[?1002h\\033[?1006h\\033[?25l\\033[2J\\033[HCOPYCLIPBOARD\\033[2;1HSHIFTSELECT\\033]0;CLIP-READY\\007'; i=0; while :; do printf '\\033[4;1Hframe %06d' $((i++)); sleep 0.02; done",
    );
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => document.querySelector(".pane-label")?.textContent === "CLIP-READY",
    );
    await page.evaluate(() =>
      navigator.clipboard.writeText("clipboard-was-not-written"),
    );

    const canvas = page.locator(".webterm-terminal canvas").first();
    const box = await canvas.boundingBox();
    assert(box, "missing terminal canvas");

    // Shift+drag linear selection auto-copies on mouseup.
    await page.keyboard.down("Shift");
    await page.mouse.move(box.x + 2, box.y + 26);
    await page.mouse.down();
    await page.mouse.move(box.x + 125, box.y + 26, { steps: 10 });
    await page.mouse.up();
    await page.keyboard.up("Shift");
    const hasFixtureText = (text: string) =>
      text.startsWith("COPYCLIPBOARD") || text.startsWith("SHIFTSELECT");
    for (
      let i = 0;
      i < 40 &&
      !hasFixtureText(
        await page.evaluate(() => navigator.clipboard.readText()),
      );
      i++
    ) {
      await page.waitForTimeout(20);
    }
    const shiftClipboard = await page.evaluate(() =>
      navigator.clipboard.readText(),
    );
    assert(
      hasFixtureText(shiftClipboard),
      `Shift+drag selection did not copy fixture text to the system clipboard on release (got ${JSON.stringify(shiftClipboard)})`,
    );
    assert.equal(
      await page.evaluate(() => window.getSelection()?.toString() ?? ""),
      "",
      "mouse drag created a native browser DOM selection",
    );

    // Right-click (button 2 mousedown + contextmenu) must preserve staged text.
    await page.mouse.click(box.x + 30, box.y + 26, { button: "right" });
    const rightClickStaged = await page
      .locator(".webterm-terminal textarea")
      .first()
      .inputValue();
    assert.equal(
      rightClickStaged,
      shiftClipboard,
      "right-click cleared staged selection before contextmenu",
    );

    // Alt+drag rectangular selection + Ctrl+C copies once, then second Ctrl+C interrupts.
    await page.evaluate(() =>
      navigator.clipboard.writeText("before-ctrl-c-copy"),
    );
    await page.keyboard.down("Alt");
    await page.mouse.move(box.x + 2, box.y + 9);
    await page.mouse.down();
    await page.mouse.move(box.x + 125, box.y + 9, { steps: 10 });
    await page.mouse.up();
    await page.keyboard.up("Alt");

    for (
      let i = 0;
      i < 40 &&
      !(await page.evaluate(() => navigator.clipboard.readText())).startsWith(
        "COPYCLIPBOARD",
      );
      i++
    ) {
      await page.waitForTimeout(20);
    }
    const staged = await page.evaluate(() => navigator.clipboard.readText());
    assert(
      hasFixtureText(staged),
      `Alt+drag did not stage/copy terminal fixture text (got ${JSON.stringify(staged)})`,
    );
    await page.evaluate(() =>
      navigator.clipboard.writeText("awaiting-explicit-ctrl-c"),
    );
    const beforeCopy = sent.length;
    await page.keyboard.press("Control+c");
    for (
      let i = 0;
      i < 40 &&
      (await page.evaluate(() => navigator.clipboard.readText())) !== staged;
      i++
    ) {
      await page.waitForTimeout(20);
    }
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      staged,
      "Ctrl+C did not copy active selection to the system clipboard",
    );
    assert.equal(
      sent.slice(beforeCopy).join(""),
      "",
      "Ctrl+C sent SIGINT while copying active selection",
    );

    // Ctrl+Shift+C with no selection must never send SIGINT (\x03).
    await page.keyboard.press("Control+Shift+C");
    await page.waitForTimeout(50);
    assert.equal(
      sent.slice(beforeCopy).join(""),
      "",
      "Ctrl+Shift+C with no selection sent SIGINT",
    );

    // Second Ctrl+C (after first Ctrl+C cleared selection) interrupts the loop!
    await page.keyboard.press("Control+c");
    for (let i = 0; i < 40 && !sent.slice(beforeCopy).includes("\x03"); i++) {
      await page.waitForTimeout(25);
    }
    assert(
      sent.slice(beforeCopy).includes("\x03"),
      "second Ctrl+C did not send SIGINT after selection was cleared",
    );
    await page.keyboard.insertText(
      "printf '\\033[?1002l\\033[?1006l\\033[?1049l\\033[?25h'",
    );
    await page.keyboard.press("Enter");
    await page.waitForTimeout(150);

    // 3. Rich-text paste (text/plain + text/html + preview image.png) pastes
    // plain text rather than failing file upload when -uploads is disabled.
    const beforeRichPaste = sent.length;
    await page
      .locator(".webterm-terminal textarea")
      .first()
      .evaluate((input) => {
        const data = new DataTransfer();
        data.setData("text/plain", "rich-paste-ok");
        data.setData("text/html", "<b>rich-paste-ok</b>");
        data.items.add(
          new File([new Uint8Array([137, 80, 78, 71])], "preview.png", {
            type: "image/png",
          }),
        );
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
      sent.slice(beforeRichPaste).join("").includes("rich-paste-ok"),
      "rich-text paste with image preview did not paste text/plain",
    );
    await page.keyboard.press("Control+c");
    await page.waitForTimeout(100);

    // 4. Pi-like mouse-tracking TUI: plain mouse drag (including outside-canvas
    // edge drag), live OSC 52 copy, OSC 52 "?" read-query denial, >512 KiB
    // tab-return repaint without SIGWINCH, and hidden-cursor (?25l) retention.
    const osc52Payload = Buffer.from("pi-osc52-λ-copied").toString("base64");
    await page.keyboard.insertText(
      `python3 -c '
import base64, os, select, sys, tty, termios
fd = sys.stdin.fileno()
old = termios.tcgetattr(fd)
tty.setraw(fd)
cols, rows = os.get_terminal_size()
# Enter alt screen, disable autowrap, enable button-motion SGR mouse + bracketed paste, hide cursor.
sys.stdout.write("\\033[?1049h\\033[?7l\\033[?1000h\\033[?1002h\\033[?1006h\\033[?2004h\\033[?25l\\033[2J")
# Paint top header, coloured panel row, and bottom prompt once (like Pi).
sys.stdout.write("\\033[1;1H\\033[48;2;28;64;96m" + "PI-HEADER".ljust(cols) + "\\033[0m")
sys.stdout.write("\\033[6;1H\\033[48;2;34;85;51m" + "PI-PANEL-ROW".ljust(cols) + "\\033[0m")
sys.stdout.write(f"\\033[{rows};1H\\033[48;2;92;42;58m" + "PI-BOTTOM-PROMPT".ljust(cols) + "\\033[0m")
# Stream >550 KiB of differential updates ONLY on row 10 so startup bytes age out of the 512 KiB ring!
chunk = "\\033[?2026h\\033[10;1H" + ("STREAM-" * 12) + "\\033[?2026l"
for _ in range((560000 // len(chunk)) + 1):
    sys.stdout.write(chunk)
# Emit OSC 52 copy + OSC 52 ? query (which must be ignored) and park cursor on row 1 col 12.
sys.stdout.write("\\033]52;c;${osc52Payload}\\007\\033]52;c;?\\007\\033[1;12H")
sys.stdout.flush()
buf = b""
while True:
    r, _, _ = select.select([fd], [], [], 30)
    if not r:
        break
    d = os.read(fd, 1024)
    if not d or b"QUIT" in d:
        break
    buf += d
    if b"<32;" in buf and b"m" in buf:
        msg = base64.b64encode(b"PI-MOUSE-DRAG-COPIED").decode()
        sys.stdout.write(f"\\033]52;c;{msg}\\033\\\\")
        sys.stdout.flush()
        buf = b""
termios.tcsetattr(fd, termios.TCSADRAIN, old)
'`,
    );
    await page.keyboard.press("Enter");

    for (
      let i = 0;
      i < 80 &&
      (await page.evaluate(() => navigator.clipboard.readText())) !==
        "pi-osc52-λ-copied";
      i++
    ) {
      await page.waitForTimeout(25);
    }
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      "pi-osc52-λ-copied",
      "live OSC 52 write did not reach the browser clipboard",
    );
    assert(
      !sent.some((chunk) => chunk.includes("\x1b]52;")),
      "OSC 52 ? query leaked clipboard contents to PTY",
    );

    // Plain mouse drag inside Pi (crossing above the canvas top edge) forwards
    // clamped SGR motion and copies Pi's OSC 52 selection on release.
    const piBox = await canvas.boundingBox();
    assert(piBox, "missing Pi canvas");
    await page.mouse.move(piBox.x + 30, piBox.y + 40);
    await page.mouse.down();
    await page.mouse.move(piBox.x + 160, Math.max(2, piBox.y - 12), {
      steps: 8,
    });
    await page.mouse.up();
    for (
      let i = 0;
      i < 60 &&
      (await page.evaluate(() => navigator.clipboard.readText())) !==
        "PI-MOUSE-DRAG-COPIED";
      i++
    ) {
      await page.waitForTimeout(25);
    }
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      "PI-MOUSE-DRAG-COPIED",
      "plain mouse drag inside Pi did not copy via OSC 52",
    );

    // Put a sentinel on the clipboard; replaying historical output when
    // switching tabs must NOT re-execute old OSC 52 writes!
    await page.evaluate(() =>
      navigator.clipboard.writeText("keep-user-clipboard"),
    );

    // Switch to a new workspace tab and return: Pi ignores same-size SIGWINCH,
    // yet all aged-out rows (header, panel, bottom prompt) must repaint and
    // hidden cursor (?25l, as in btop/pi) must NOT paint a cursor block!
    await page.getByRole("button", { name: "New tab", exact: true }).click();
    await page.waitForFunction(
      () => document.querySelectorAll(".window-tab").length === 2,
    );
    await page.locator(".window-tab").first().click();
    await page.locator(".webterm-terminal.-connected").waitFor();
    await page.waitForTimeout(250);

    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      "keep-user-clipboard",
      "historical OSC 52 replay overwrote user clipboard on tab return",
    );

    const repainted = await canvas.evaluate((el) => {
      const c = el as HTMLCanvasElement;
      const ctx = c.getContext("2d")!;
      const img = ctx.getImageData(0, 0, c.width, c.height).data;
      const countColor = (r: number, g: number, b: number) => {
        let n = 0;
        for (let i = 0; i < img.length; i += 4) {
          if (
            Math.abs(img[i] - r) <= 2 &&
            Math.abs(img[i + 1] - g) <= 2 &&
            Math.abs(img[i + 2] - b) <= 2 &&
            img[i + 3] === 255
          ) {
            n++;
          }
        }
        return n;
      };
      return {
        headerBlue: countColor(28, 64, 96),
        panelGreen: countColor(34, 85, 51),
        bottomRed: countColor(92, 42, 58),
        // Theme cursor colours (#7568ef light / #b4aaff dark) must be absent when ?25l is active!
        lightCursor: countColor(0x75, 0x68, 0xef),
        darkCursor: countColor(0xb4, 0xaa, 0xff),
      };
    });
    assert(
      repainted.headerBlue > 200 &&
        repainted.panelGreen > 200 &&
        repainted.bottomRed > 200,
      `returning to Pi tab after >512 KiB did not repaint aged-out rows: ${JSON.stringify(repainted)}`,
    );
    assert.equal(
      repainted.lightCursor + repainted.darkCursor,
      0,
      `errant cursor rendered despite ?25l after >512 KiB tab return: ${JSON.stringify(repainted)}`,
    );

    // Bracketed paste (?2004h) must also survive >512 KiB tab return.
    const beforeBracketPaste = sent.length;
    await page
      .locator(".webterm-terminal textarea")
      .first()
      .evaluate((input) => {
        const data = new DataTransfer();
        data.setData("text/plain", "QUIT");
        input.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData: data,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    await page.waitForTimeout(150);
    assert.equal(
      sent.slice(beforeBracketPaste).join(""),
      "\x1b[200~QUIT\x1b[201~",
      "bracketed paste mode (?2004h) was lost after >512 KiB tab return",
    );

    console.log(
      "Browser clipboard & TUI checks passed: mouse/Shift/Alt/OSC 52 copy, rich paste, native selection suppression, hidden cursor, and >512 KiB Pi tab-return repaint.",
    );
  } finally {
    await context.close();
    await action({ op: "destroy", session });
  }
}
