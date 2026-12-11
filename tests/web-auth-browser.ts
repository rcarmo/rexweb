import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, webkit, type Browser, type BrowserType } from "../web/node_modules/playwright";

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
      "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key,
      "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
    ]);
    assert.equal(generated.exitCode, 0, "Could not generate test certificate");
    const child = server = Bun.spawn([
      resolve("bin/rexweb"), "-mode", "web", "-listen", "127.0.0.1:0", "-base-path", "/terminal/",
      "-tls-cert", cert, "-tls-key", key, "-password-file", passwordFile,
      "-session-socket", join(scratch, "run/session.sock"), "-workspace", join(scratch, "work"),
    ], { stdout: "pipe", stderr: "pipe" });
    let logs = "";
    void (async () => { for await (const chunk of child.stderr) logs += new TextDecoder().decode(chunk); })();
    for (let i = 0; i < 100 && !logs.includes("Ready:") && child.exitCode === null; i++) await Bun.sleep(50);
    const address = logs.match(/Web listener at (\S+)/)?.[1];
    assert(address, logs);
    const url = `https://${address}/terminal/`;
    browser = await engine.launch();
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    assert.equal((await context.request.get(url)).status(), 401, "HTTPS was accessible before login");

    // The request fixture shares the browser's cookie jar, but neither a saved
    // Basic login in the browser nor an Authorization header on page requests.
    const login = await context.request.get(url, { headers: { Authorization: `Basic ${btoa(`rexweb:${password}`)}` } });
    assert(login.ok(), "Initial Basic login failed");
    const session = (await context.cookies(url)).find(cookie => cookie.name === "__Secure-rexweb-session");
    assert(session?.secure && session.httpOnly && session.path === "/terminal/", "Browser has no secure session cookie");
    const page = await context.newPage();
    const challenged: string[] = [];
    const browserHeaders: Promise<Record<string, string>>[] = [];
    page.on("response", response => {
      if (response.status() === 401) challenged.push(new URL(response.url()).pathname);
    });
    page.on("request", request => {
      if (request.url().startsWith(url)) browserHeaders.push(request.allHeaders());
    });
    assert((await page.goto(url))?.ok());
    const terminal = page.locator(".webterm-terminal.-connected");
    await terminal.waitFor({ timeout: 10000 });
    const paneURL = page.url();
    await page.goto("about:blank");
    assert((await page.goto(paneURL))?.ok());
    await terminal.waitFor({ timeout: 10000 });
    assert.deepEqual(challenged, [], "Cookie-only page or reconnect triggered another challenge");
    assert((await Promise.all(browserHeaders)).every(headers => !headers.authorization), "Browser repeated Basic credentials");
    console.log(`${engine.name()}: HTTPS assets, API and terminal WebSockets authenticated on load and reconnect using only the cookie.`);
  } finally {
    await browser?.close();
    if (server) {
      server.kill();
      await server.exited;
    }
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) await checkWebAuth(Bun.argv[2] === "webkit" ? webkit : chromium);
