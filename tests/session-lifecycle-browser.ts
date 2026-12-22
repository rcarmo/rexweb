import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join, resolve } from "node:path";
import {
  chromium,
  firefox,
  webkit,
  type Browser,
  type BrowserType,
} from "../web/node_modules/playwright";
import { checkPaneMoves } from "./pane-move-browser";
import { checkTerminalColors } from "./terminal-colors-browser";
import { checkPaneZoom } from "./pane-zoom-browser";
import { checkSessionRecovery } from "./session-recovery-browser-checks";

// A viewer which accepts bytes but never replies to a WebSocket keepalive.
async function silentViewer(
  origin: string,
  session: string,
  block: string,
): Promise<Socket> {
  const url = new URL(
    "/api/terminal?" + new URLSearchParams({ session, block }),
    origin,
  );
  const socket = connect({ host: url.hostname, port: Number(url.port) });
  try {
    await new Promise<void>((ready, reject) => {
      let headers = "";
      const timeout = setTimeout(
        () => reject(new Error("Silent viewer did not attach")),
        5000,
      );
      socket.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      socket.once("connect", () =>
        socket.write(
          [
            `GET ${url.pathname}${url.search} HTTP/1.1`,
            `Host: ${url.host}`,
            `Origin: ${origin}`,
            "Connection: Upgrade",
            "Upgrade: websocket",
            "Sec-WebSocket-Version: 13",
            `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
            "",
            "",
          ].join("\r\n"),
        ),
      );
      const handshake = (data: Buffer) => {
        headers += data.toString("ascii");
        if (!headers.includes("\r\n\r\n")) return;
        clearTimeout(timeout);
        socket.off("data", handshake);
        socket.resume();
        if (headers.startsWith("HTTP/1.1 101 ")) ready();
        else
          reject(
            new Error(
              `Silent viewer upgrade failed: ${headers.split("\r\n")[0]}`,
            ),
          );
      };
      socket.on("data", handshake);
    });
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function checkSessionLifecycle(
  engine: BrowserType = chromium,
  alsoCheckSnapshots = false,
) {
  const scratch = await mkdtemp("/tmp/rexweb-session-lifecycle.");
  let server: ReturnType<typeof Bun.spawn> | undefined;
  let browser: Browser | undefined;
  let silent: Socket | undefined;
  async function start(listen = "127.0.0.1:0"): Promise<string> {
    const child = (server = Bun.spawn(
      [
        resolve("bin/rexweb"),
        "-mode",
        "web",
        "-listen",
        listen,
        "-session-socket",
        join(scratch, "run/session.sock"),
        "-workspace",
        join(scratch, "work"),
      ],
      { stdout: "pipe", stderr: "pipe" },
    ));
    let logs = "";
    void (async () => {
      for await (const chunk of child.stderr)
        logs += new TextDecoder().decode(chunk);
    })();
    for (
      let i = 0;
      i < 100 && !logs.includes("Ready:") && child.exitCode === null;
      i++
    )
      await Bun.sleep(50);
    const address = logs.match(/Web listener at (\S+)/)?.[1];
    assert(address, logs);
    return address;
  }
  try {
    const address = await start();
    const origin = `http://${address}`;
    const headers = { Origin: origin, "Content-Type": "application/json" };
    const create = async () => {
      const reply = await fetch(origin + "/api/action", {
        method: "POST",
        headers,
        body: JSON.stringify({
          op: "create",
          label: "Session lifecycle check",
        }),
      });
      assert(reply.ok);
      return reply.json();
    };
    browser = await engine.launch();
    await checkPaneZoom(browser, origin);
    await checkPaneMoves(browser, origin);
    const page = await browser.newPage();
    await checkTerminalColors(page, origin);
    if (alsoCheckSnapshots) await checkSessionRecovery(page, origin);
    const preReady = await create();
    await page.addInitScript((target) => {
      if (new URL(location.href).searchParams.get("session") !== target) return;
      let attempts = 0;
      const timer = window.setTimeout.bind(window);
      window.setTimeout = ((fn: () => void, delay?: number) =>
        timer(
          fn,
          attempts === 1 && delay === 25000 ? 500 : delay,
        )) as typeof window.setTimeout;
      const Native = window.WebSocket;
      window.WebSocket = class extends Native {
        private first: boolean;
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          this.first = ++attempts === 1;
          Reflect.set(window, "__readyAttempts", attempts);
        }
        addEventListener(
          type: string,
          listener: EventListenerOrEventListenerObject | null,
          options?: boolean | AddEventListenerOptions,
        ): void {
          if (this.first && type === "message" && listener) {
            super.addEventListener(
              type,
              (event) => {
                const data = (event as MessageEvent).data;
                if (typeof data === "string" && JSON.parse(data)[0] === "ready")
                  return;
                if (typeof listener === "function") listener.call(this, event);
                else listener.handleEvent(event);
              },
              options,
            );
          } else super.addEventListener(type, listener, options);
        }
      };
    }, preReady.session_id);
    await page.goto(
      origin + "/?" + new URLSearchParams({ session: preReady.session_id }),
    );
    await page
      .locator(".webterm-terminal.-connected")
      .waitFor({ timeout: 10000 });
    assert.equal(
      await page.evaluate(() => Reflect.get(window, "__readyAttempts")),
      2,
      "Open socket stalled before ready did not reconnect once",
    );
    console.log(
      `${engine.name()}: a socket which never finished replay timed out and reconnected.`,
    );

    const {
      session_id: session,
      initial_windows: [first],
    } = await create();
    const block = first.block_ids[0];
    const url = origin + "/?" + new URLSearchParams({ session });
    silent = await silentViewer(origin, session, block);
    const attachedAt = Date.now();
    await page.goto(url);
    await page
      .locator(".pane:has(.-viewer-busy):has(.-disconnected)")
      .waitFor();
    await page
      .locator(".webterm-terminal.-connected")
      .waitFor({ timeout: 62000 });
    assert(
      Date.now() - attachedAt >= 42000,
      "Reconnected before the stale peer expired",
    );
    assert(silent.destroyed, "Browser attached without stale peer reclamation");
    await page.locator(".webterm-terminal.-connected").click();
    await page.keyboard.insertText("printf '\\033]0;RETRY-SURVIVED\\007'");
    await page.keyboard.press("Enter");
    await page
      .locator(".pane-label")
      .filter({ hasText: "RETRY-SURVIVED" })
      .waitFor();
    console.log(
      `${engine.name()}: viewer reattached automatically after the real 45-second idle peer deadline.`,
    );

    const split = await fetch(origin + "/api/action", {
      method: "POST",
      headers,
      body: JSON.stringify({
        op: "split",
        session,
        block,
        direction: "horizontal",
      }),
    });
    assert(split.ok);
    await page.waitForFunction(
      () =>
        document.querySelectorAll(".webterm-terminal.-connected").length === 2,
    );
    const titleBeforeRestart = await page.title();
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    server!.kill("SIGTERM");
    assert.equal(await server!.exited, 0);
    assert.equal(await start(address), address);
    await page.evaluate(() => {
      Reflect.deleteProperty(document, "hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page
      .locator("#status")
      .filter({ hasText: "Connected to a different rexweb instance" })
      .waitFor();
    assert.equal(
      new URL(page.url()).searchParams.get("session"),
      session,
      "Restart silently selected another session",
    );
    assert.equal(
      await page.locator(".pane").count(),
      2,
      "Restart erased the last known layout",
    );
    assert.equal(
      await page.title(),
      titleBeforeRestart,
      "Restart erased the last verified title",
    );
    assert(
      await page
        .getByRole("button", { name: "Close pane", exact: true })
        .first()
        .isDisabled(),
    );
    await page
      .getByRole("button", { name: "Change session", exact: true })
      .click();
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await page.locator(".webterm-terminal.-connected").waitFor();
    assert.notEqual(new URL(page.url()).searchParams.get("session"), session);
    assert.equal(await page.locator(".pane").count(), 1);
    assert.equal(
      (await page.locator(".window-tab").first().textContent())?.trim(),
      "Group 1",
    );
    await page.waitForFunction(() => document.title === "Start · Shell");
    console.log(
      `${engine.name()}: a real restart preserved the old layout and warned about the new instance until the user chose its default session.`,
    );
  } finally {
    silent?.destroy();
    await browser?.close();
    if (server && server.exitCode === null) {
      server.kill();
      await server.exited;
    }
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main)
  await checkSessionLifecycle(
    Bun.argv[2] === "webkit"
      ? webkit
      : Bun.argv[2] === "firefox"
        ? firefox
        : chromium,
    true,
  );
