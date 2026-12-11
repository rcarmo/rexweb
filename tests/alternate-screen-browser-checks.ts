import assert from "node:assert/strict";
import type { Page, WebSocket } from "../web/node_modules/playwright";

/** A quiet TUI with an aged-out alternate-screen entry and an observable repaint. */
export async function checkAlternateScreen(page: Page, origin: string) {
  const headers = { Origin: origin, "Content-Type": "application/json" };
  const response = await fetch(origin + "/api/action", {
    method: "POST", headers, body: JSON.stringify({ op: "create", label: "alternate-screen-check" }),
  });
  assert(response.ok, "Could not create alternate-screen fixture");
  const { session_id: session } = await response.json();
  const url = origin + "/?" + new URLSearchParams({ session });
  let stdin = "";
  const onSocket = (socket: WebSocket) => {
    if (new URL(socket.url()).searchParams.get("session") !== session) return;
    socket.on("framesent", ({ payload }) => {
      if (typeof payload !== "string") return;
      const [kind, data] = JSON.parse(payload);
      if (kind === "stdin") stdin += data;
    });
  };
  page.on("websocket", onSocket);
  await page.addInitScript((target) => {
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (new URL(url, location.href).searchParams.get("session") === target)
          Reflect.set(window, "__alternateFixtureSocket", this);
      }
    };
  }, session);
  const waitForFrame = (previous: string | null = null) => page.waitForFunction((last) => {
    const label = document.querySelector(".pane-label")?.textContent;
    if (!label?.startsWith("REDRAW-") || label === last) return false;
    const canvas = document.querySelector<HTMLCanvasElement>(".webterm-terminal canvas");
    const pixel = canvas?.getContext("2d")?.getImageData(2, 2, 1, 1).data;
    if (!pixel) return false;
    // The foreground job alternates red and green in its top-left cell.
    return Number(label.slice(7)) % 2 ? pixel[1] > pixel[0] : pixel[0] > pixel[1];
  }, previous, { timeout: 5000 });
  try {
    await page.goto(url);
    const terminal = page.locator(".webterm-terminal.-connected");
    const label = page.locator(".pane-label");
    await terminal.click();
    const script = `i=0
trap 'i=$((i+1)); printf "\\033[2J\\033[H\\033[%sm \\033[0mFrame %s\\033]0;REDRAW-%s\\007" "$((41 + i % 2))" "$i" "$i"' WINCH
printf '\\033[?1049h'
head -c 600000 /dev/zero | tr '\\000' R
printf '\\033[2J\\033[HReady\\033]0;ALT-READY\\007'
while :; do sleep 0.05; done`;
    await page.keyboard.insertText(`sh -c '${script.replaceAll("'", "'\\''").replaceAll("\n", "; ")}'`);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector(".pane-label")?.textContent === "ALT-READY");

    // Switching workspace tabs destroys and rebuilds the original browser VT.
    await page.getByRole("button", { name: "New tab", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll(".window-tab").length === 2);
    await page.locator(".window-tab").first().click();
    await terminal.waitFor();
    await waitForFrame();
    stdin = "";
    await terminal.hover();
    await page.mouse.wheel(0, -99);
    for (let i = 0; i < 40 && !stdin.includes("\x1b[A"); i++) await Bun.sleep(50);
    assert(stdin.includes("\x1b[A"), "Restored TUI scrolled normal history instead of receiving alternate-screen wheel input");

    // A visible browser tab can have a perfectly healthy socket and stale
    // terminal content. Simulate returning to that tab without reconnecting.
    await Bun.sleep(300);
    const before = await label.textContent();
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
      Reflect.deleteProperty(document, "hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitForFrame(before);

    const beforeReconnect = await label.textContent();
    await page.evaluate(() => (Reflect.get(window, "__alternateFixtureSocket") as globalThis.WebSocket).close());
    await terminal.waitFor({ state: "hidden" });
    await terminal.waitFor({ state: "visible" });
    await waitForFrame(beforeReconnect);
    console.log("Alternate-screen checks passed: truncated remount, foreground repaint and reconnect.");
  } finally {
    page.off("websocket", onSocket);
    await fetch(origin + "/api/action", {
      method: "POST", headers, body: JSON.stringify({ op: "destroy", session }),
    });
  }
}
