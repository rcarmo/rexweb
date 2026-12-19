import assert from "node:assert/strict";
import type { Page } from "../web/node_modules/playwright";

const palette = ["#2e3436", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf", "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec"];

export async function checkTerminalColors(page: Page, origin: string) {
  const previous = page.url();
  const headers = { Origin: origin, "Content-Type": "application/json" };
  const action = async (body: object) => {
    const response = await fetch(origin + "/api/action", { method: "POST", headers, body: JSON.stringify(body) });
    assert(response.ok, await response.clone().text());
    return response.json();
  };
  const { session_id: session, initial_windows: [window] } = await action({ op: "create", label: "Agent colours", window_label: "Pi" });
  const block = window.block_ids[0];
  const terminal = page.locator(`[data-block="${block}"] .webterm-terminal`);
  const themes: { foreground: string; background: string; palette: string[] }[] = [];
  const onSocket = (socket: import("../web/node_modules/playwright").WebSocket) => {
    if (new URL(socket.url()).searchParams.get("block") !== block) return;
    socket.on("framesent", event => {
      try {
        const [kind, data] = JSON.parse(String(event.payload));
        if (kind === "theme") themes.push(data);
      } catch { /* The canvas also sends binary terminal frames. */ }
    });
  };
  page.on("websocket", onSocket);
  try {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(origin + "/?" + new URLSearchParams({ session }));
    await terminal.locator("canvas").first().waitFor();
    await page.waitForFunction(() => document.querySelector(".webterm-terminal.-connected"));
    const background = "#28282c";
    for (let i = 0; i < 50 && !themes.some(theme => theme.background === background); i++) await page.waitForTimeout(20);
    const dark = themes.at(-1);
    assert.deepEqual(dark?.palette, palette, "Browser terminal palette was not sent to the server VT state");
    assert.equal(dark?.background, background);

    const runQuery = async () => {
      await terminal.click();
      await page.keyboard.insertText("python3 -c 'import os,tty,termios,select; old=termios.tcgetattr(0); tty.setraw(0); os.write(1,b\"\\033]10;?\\007\\033]11;?\\007\\033]4;1;?\\007\\033[c\"); r=os.read(0,4096) if select.select([0],[],[],1)[0] else b\"\"; termios.tcsetattr(0,termios.TCSANOW,old); print(\"\\nRESP=\"+repr(r))'");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(1400);
      const capture = await fetch(origin + "/api/capture?" + new URLSearchParams({ session, block, format: "text", trim: "true" }));
      assert(capture.ok);
      return capture.text();
    };
    const rgb = (hex: string) => hex.slice(1).match(/../g)!.map(pair => pair + pair).join("/");
    const firstReply = await runQuery();
    assert(firstReply.includes(`]10;rgb:${rgb(themes.at(-1)!.foreground)}`), "OSC 10 did not answer with the browser foreground");
    assert(firstReply.includes(`]11;rgb:${rgb(background)}`), "OSC 11 did not answer with the browser background");
    assert(firstReply.includes("]4;1;rgb:cccc/0000/0000"), "OSC 4 did not answer with the browser palette");

    // Pi-like panels use explicit true-colour backgrounds. Sample the renderer
    // itself so this catches a regression where strings are present but hidden.
    await terminal.click();
    await page.keyboard.insertText("printf '\\033[2J\\033[H\\033[48;2;36;54;78m                     \\033[0m\\n\\033[48;2;30;69;51m                     \\033[0m\\n\\033[48;2;74;38;40m                     \\033[0m\\n'");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    const counts = await terminal.locator("canvas").first().evaluate(canvas => {
      const element = canvas as HTMLCanvasElement;
      const data = element.getContext("2d")!.getImageData(0, 0, element.width, element.height).data;
      const expected = [[36, 54, 78], [30, 69, 51], [74, 38, 40]];
      const counts = expected.map(() => 0);
      for (let i = 0; i < data.length; i += 4) {
        for (let j = 0; j < expected.length; j++) {
          const [r, g, b] = expected[j];
          if (data[i] === r && data[i + 1] === g && data[i + 2] === b && data[i + 3] === 255) counts[j]++;
        }
      }
      return counts;
    });
    assert(counts.every(count => count > 20), `agent panel backgrounds were not painted: ${counts}`);

    await page.emulateMedia({ colorScheme: "light" });
    for (let i = 0; i < 50 && themes.at(-1)?.background !== "#f4f4f6"; i++) await page.waitForTimeout(20);
    assert.equal(themes.at(-1)?.background, "#f4f4f6", "theme change did not update server colours");
    assert((await runQuery()).includes("]11;rgb:f4f4/f4f4/f6f6"), "theme change did not reach terminal query replies");

    // Transmit a PNG through the real PTY, server Ghostty parser and browser
    // renderer. Its 1x1 decoded pixel must survive reconnect replay.
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVQI12P4z8AAAAMBAQAY3Y2wAAAAAElFTkSuQmCC";
    await terminal.click();
    await page.keyboard.insertText(`printf '\\033[2J\\033[H\\033_Ga=T,f=100,s=1,v=1,i=19,c=2,r=2,C=1,z=1;${png}\\033\\\\'`);
    await page.keyboard.press("Enter");
    const waitForImage = () => page.waitForFunction(() => {
      const canvas = document.querySelector<HTMLCanvasElement>(".webterm-terminal canvas");
      if (!canvas) return false;
      const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
      let red = 0;
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > 240 && pixels[i + 1] < 10 && pixels[i + 2] < 10) red++;
      return red > 20;
    });
    await waitForImage();

    await page.reload();
    await page.waitForFunction(() => document.querySelector(".webterm-terminal.-connected"));
    await waitForImage();
    for (let i = 0; i < 50 && themes.at(-1)?.background !== "#f4f4f6"; i++) await page.waitForTimeout(20);
    assert.equal(themes.at(-1)?.background, "#f4f4f6", "reconnect did not resynchronise server colours");
    await page.emulateMedia({ colorScheme: null });
    console.log("Agent and image checks passed: OSC colour queries, Pi-like panels, theme changes, PNG rendering and reconnect replay stayed distinct.");
  } finally {
    page.off("websocket", onSocket);
    await action({ op: "destroy", session });
    await page.goto(previous);
  }
}
