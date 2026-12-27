import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  chromium,
  devices,
  webkit,
  type Browser,
  type BrowserType,
} from "../web/node_modules/playwright";

// Model a browser which stops sending Basic credentials after the first page.
export async function checkWebAuth(engine: BrowserType = chromium) {
  const scratch = await mkdtemp("/tmp/rexweb-web-auth.");
  const cert = join(scratch, "cert.pem");
  const key = join(scratch, "key.pem");
  const passwordFile = join(scratch, "password");
  const password = "synthetic-browser-auth-password";
  let server: ReturnType<typeof Bun.spawn> | undefined;
  let browser: Browser | undefined;
  try {
    await writeFile(passwordFile, password, { mode: 0o600 });
    const generated = Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ]);
    assert.equal(generated.exitCode, 0, "Could not generate test certificate");
    const child = (server = Bun.spawn(
      [
        resolve("bin/rexweb"),
        "-mode",
        "web",
        "-listen",
        "127.0.0.1:0",
        "-base-path",
        "/terminal/",
        "-tls-cert",
        cert,
        "-tls-key",
        key,
        "-password-file",
        passwordFile,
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
    const url = `https://${address}/terminal/`;
    browser = await engine.launch();
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    assert.equal(
      (await context.request.get(url)).status(),
      401,
      "HTTPS was accessible before login",
    );

    // The request fixture shares the browser's cookie jar, but neither a saved
    // Basic login in the browser nor an Authorization header on page requests.
    const login = await context.request.get(url, {
      headers: { Authorization: `Basic ${btoa(`rexweb:${password}`)}` },
    });
    assert(login.ok(), "Initial Basic login failed");
    const session = (await context.cookies(url)).find(
      (cookie) => cookie.name === "__Secure-rexweb-session",
    );
    assert(
      session?.secure && session.httpOnly && session.path === "/terminal/",
      "Browser has no secure session cookie",
    );
    const page = await context.newPage();
    const challenged: string[] = [];
    const browserHeaders: Promise<Record<string, string>>[] = [];
    page.on("response", (response) => {
      if (response.status() === 401)
        challenged.push(new URL(response.url()).pathname);
    });
    page.on("request", (request) => {
      if (request.url().startsWith(url))
        browserHeaders.push(request.allHeaders());
    });
    assert((await page.goto(url))?.ok());
    const terminal = page.locator(".webterm-terminal.-connected");
    await terminal.waitFor({ timeout: 10000 });
    const paneURL = page.url();
    await page.goto("about:blank");
    assert((await page.goto(paneURL))?.ok());
    await terminal.waitFor({ timeout: 10000 });
    assert.deepEqual(
      challenged,
      [],
      "Cookie-only page or reconnect triggered another challenge",
    );
    assert(
      (await Promise.all(browserHeaders)).every(
        (headers) => !headers.authorization,
      ),
      "Browser repeated Basic credentials",
    );
    console.log(
      `${engine.name()}: HTTPS assets, API and terminal WebSockets authenticated on load and reconnect using only the cookie.`,
    );

    const write = async (target: typeof page, command: string) => {
      await target.locator(".webterm-terminal.-connected").click();
      await target.keyboard.insertText(command);
      await target.keyboard.press("Enter");
    };
    await write(
      page,
      "handoff=RETAINED; printf '\\nHANDOFF-%s\\n' \"$handoff\"; printf '\\033]0;HANDOFF-READY\\007'",
    );
    await page
      .locator(".pane-label")
      .filter({ hasText: "HANDOFF-READY" })
      .waitFor();
    const api = new URL("api/sessions", paneURL);
    api.search = new URL(paneURL).search;
    const { view } = await (await context.request.get(api.href)).json();
    const block = Object.keys(view.terminal_metadata)[0];
    const attach = new URL("api/terminal", paneURL);
    attach.search = new URLSearchParams({
      session: view.session_id,
      block,
      takeover: "1",
    }).toString();
    const otherContext = await browser.newContext({ ignoreHTTPSErrors: true });
    const origin = new URL(paneURL).origin;
    assert.equal(
      (
        await otherContext.request.get(attach.href, {
          headers: { Origin: origin },
        })
      ).status(),
      401,
    );
    assert.equal(
      (
        await context.request.get(attach.href, {
          headers: { Origin: "https://invalid.example" },
        })
      ).status(),
      403,
    );
    assert.equal((await context.request.get(attach.href)).status(), 403);
    assert.equal(
      (
        await context.request.get(attach.href, { headers: { Origin: origin } })
      ).status(),
      400,
    );
    assert(
      await terminal.isVisible(),
      "A rejected takeover disconnected the active viewer",
    );

    const secondLogin = await otherContext.request.get(url, {
      headers: { Authorization: `Basic ${btoa(`rexweb:${password}`)}` },
    });
    assert(secondLogin.ok());
    const otherPage = await otherContext.newPage();
    let replay = "";
    let takeovers = 0;
    otherPage.on("websocket", (socket) => {
      if (new URL(socket.url()).searchParams.get("takeover") !== "1") return;
      ++takeovers;
      socket.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string") replay += payload.toString();
      });
    });
    assert((await otherPage.goto(paneURL))?.ok());
    const takeOver = otherPage.getByRole("button", {
      name: "Take over here",
      exact: true,
    });
    await takeOver.waitFor({ timeout: 10000 });
    assert.equal(
      takeovers,
      0,
      "Ordinary reconnect tried to replace an active viewer",
    );
    assert(
      await terminal.isVisible(),
      "Opening another browser disconnected the first viewer",
    );
    await takeOver.click();
    await otherPage
      .locator(".webterm-terminal.-connected")
      .waitFor({ timeout: 10000 });
    assert.equal(takeovers, 1);
    assert(
      replay.includes("HANDOFF-RETAINED"),
      "Replacement browser did not replay retained output",
    );
    await terminal.waitFor({ state: "hidden" });
    await page
      .getByRole("button", { name: "Take over here", exact: true })
      .waitFor();
    await write(otherPage, "printf '\\033]0;STILL-%s\\007' \"$handoff\"");
    await otherPage
      .locator(".pane-label")
      .filter({ hasText: "STILL-RETAINED" })
      .waitFor();
    await otherContext.close();
    const reconnect = page.getByRole("button", {
      name: "Reconnect here",
      exact: true,
    });
    await reconnect.waitFor({ timeout: 10000 });
    assert(
      await terminal.isHidden(),
      "Replaced viewer automatically took back the pane",
    );
    await reconnect.click();
    await terminal.waitFor({ timeout: 10000 });

    // iPadOS Safari regression: rotated/stale session cookie + UIKit software
    // keyboard shrinking visualViewport on touchend must still complete Take over here
    // on a single tap without waiting for the next workspace poll.
    const ipadProfile =
      engine.name() === "webkit"
        ? devices["iPad Pro 11"]
        : {
            viewport: { width: 834, height: 1194 },
            hasTouch: true,
            isMobile: true,
          };
    const ipadContext = await browser.newContext({
      ...ipadProfile,
      ignoreHTTPSErrors: true,
      httpCredentials: { username: "rexweb", password },
    });
    try {
      const ipadPage = await ipadContext.newPage();
      await ipadPage.addInitScript(() => {
        let inUserGesture = false;
        window.addEventListener(
          "touchend",
          () => {
            inUserGesture = true;
            setTimeout(() => {
              inUserGesture = false;
            }, 0);
          },
          true,
        );
        const origFocus = HTMLTextAreaElement.prototype.focus;
        HTMLTextAreaElement.prototype.focus = function (...args) {
          origFocus.apply(this, args);
          if (
            inUserGesture &&
            this.hasAttribute("data-mobile-keyboard-input") &&
            window.visualViewport
          ) {
            Object.defineProperty(window.visualViewport, "height", {
              configurable: true,
              get: () => 500,
            });
            window.visualViewport.dispatchEvent(new Event("resize"));
          }
        };
      });
      assert((await ipadPage.goto(paneURL))?.ok());
      const ipadTakeOver = ipadPage.getByRole("button", {
        name: "Take over here",
        exact: true,
      });
      await ipadTakeOver.waitFor({ timeout: 10000 });
      await ipadContext.addCookies([
        {
          name: "__Secure-rexweb-session",
          value: "stale-rotated-cookie",
          url,
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
        },
      ]);
      const box = await ipadTakeOver.boundingBox();
      assert(box, "missing iPad Take over here bounding box");
      await ipadPage.evaluate(
        async ({ x, y }) => {
          const btn = document.querySelector(".terminal-resume")!;
          const touchObj = {
            clientX: x,
            clientY: y,
            identifier: 1,
            target: btn,
          };
          const startEv = new Event("touchstart", {
            bubbles: true,
            cancelable: true,
          });
          Object.defineProperty(startEv, "touches", { value: [touchObj] });
          btn.dispatchEvent(startEv);
          const endEv = new Event("touchend", {
            bubbles: true,
            cancelable: true,
          });
          Object.defineProperty(endEv, "changedTouches", {
            value: [touchObj],
          });
          const notCancelled = btn.dispatchEvent(endEv);
          await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          );
          if (notCancelled) {
            const hit = document.elementFromPoint(x, y);
            if (hit) (hit as HTMLElement).click?.();
          }
        },
        { x: box.x + box.width / 2, y: box.y + box.height / 2 },
      );
      await ipadPage
        .locator(".webterm-terminal.-connected")
        .waitFor({ timeout: 10000 });
      await terminal.waitFor({ state: "hidden" });
    } finally {
      await ipadContext.close();
    }
    await reconnect.waitFor({ timeout: 10000 });
    await reconnect.click();
    await terminal.waitFor({ timeout: 10000 });

    console.log(
      `${engine.name()}: authenticated separate browser profile (including iPad touch + rotated-cookie handoff) took over explicitly, retained shell and replay, and did not auto-claim back.`,
    );
  } finally {
    await browser?.close();
    if (server) {
      server.kill();
      await server.exited;
    }
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main)
  await checkWebAuth(Bun.argv[2] === "webkit" ? webkit : chromium);
