import assert from "node:assert/strict";
import type { Page } from "../web/node_modules/playwright";

const palette = [
  "#12171e",
  "#f85149",
  "#3fb950",
  "#d29922",
  "#58a6ff",
  "#bc8cff",
  "#58a6ff",
  "#8b949e",
  "#6e7681",
  "#f85149",
  "#3fb950",
  "#d29922",
  "#58a6ff",
  "#bc8cff",
  "#58a6ff",
  "#e6edf3",
];

export async function checkTerminalColors(page: Page, origin: string) {
  const previous = page.url();
  const headers = { Origin: origin, "Content-Type": "application/json" };
  const action = async (body: object) => {
    const response = await fetch(origin + "/api/action", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    assert(response.ok, await response.clone().text());
    return response.json();
  };
  const {
    session_id: session,
    initial_windows: [window],
  } = await action({
    op: "create",
    label: "Agent colours",
    window_label: "Pi",
  });
  const block = window.block_ids[0];
  const terminal = page.locator(`[data-block="${block}"] .webterm-terminal`);
  const themes: {
    foreground: string;
    background: string;
    palette: string[];
  }[] = [];
  const onSocket = (
    socket: import("../web/node_modules/playwright").WebSocket,
  ) => {
    if (new URL(socket.url()).searchParams.get("block") !== block) return;
    socket.on("framesent", (event) => {
      try {
        const [kind, data] = JSON.parse(String(event.payload));
        if (kind === "theme") themes.push(data);
      } catch {
        /* The canvas also sends binary terminal frames. */
      }
    });
  };
  page.on("websocket", onSocket);
  try {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(origin + "/?" + new URLSearchParams({ session }));
    await terminal.locator("canvas").first().waitFor();
    await page.waitForFunction(() =>
      document.querySelector(".webterm-terminal.-connected"),
    );
    const background = "#0d1117";
    for (
      let i = 0;
      i < 50 && !themes.some((theme) => theme.background === background);
      i++
    )
      await page.waitForTimeout(20);
    const dark = themes.at(-1);
    assert.deepEqual(
      dark?.palette,
      palette,
      "Browser terminal palette was not sent to the server VT state",
    );
    assert.equal(dark?.background, background);
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.theme),
      "midnight",
      "default dark Kintsugi theme was not applied",
    );

    const runQuery = async () => {
      await terminal.click();
      await page.keyboard.insertText(
        'python3 -c \'import os,tty,termios,select; old=termios.tcgetattr(0); tty.setraw(0); os.write(1,b"\\033]10;?\\007\\033]11;?\\007\\033]4;1;?\\007\\033[c"); r=os.read(0,4096) if select.select([0],[],[],1)[0] else b""; termios.tcsetattr(0,termios.TCSANOW,old); print("\\nRESP="+repr(r))\'',
      );
      await page.keyboard.press("Enter");
      await page.waitForTimeout(1400);
      const capture = await fetch(
        origin +
          "/api/capture?" +
          new URLSearchParams({
            session,
            block,
            format: "text",
            trim: "true",
            unwrap: "true",
          }),
      );
      assert(capture.ok);
      return capture.text();
    };
    const rgb = (hex: string) =>
      hex
        .slice(1)
        .match(/../g)!
        .map((pair) => pair + pair)
        .join("/");
    const firstReply = await runQuery();
    assert(
      firstReply.includes(`]10;rgb:${rgb(themes.at(-1)!.foreground)}`),
      "OSC 10 did not answer with the browser foreground",
    );
    assert(
      firstReply.includes(`]11;rgb:${rgb(background)}`),
      "OSC 11 did not answer with the browser background",
    );
    assert(
      firstReply.includes("]4;1;rgb:f8f8/5151/4949"),
      "OSC 4 did not answer with the browser palette",
    );

    // Pi-like panels use explicit true-colour backgrounds. Sample the renderer
    // itself so this catches a regression where strings are present but hidden.
    await terminal.click();
    await page.keyboard.insertText(
      "printf '\\033[2J\\033[H\\033[48;2;36;54;78m                     \\033[0m\\n\\033[48;2;30;69;51m                     \\033[0m\\n\\033[48;2;74;38;40m                     \\033[0m\\n'",
    );
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    const counts = await terminal
      .locator("canvas")
      .first()
      .evaluate((canvas) => {
        const element = canvas as HTMLCanvasElement;
        const data = element
          .getContext("2d")!
          .getImageData(0, 0, element.width, element.height).data;
        const expected = [
          [36, 54, 78],
          [30, 69, 51],
          [74, 38, 40],
        ];
        const counts = expected.map(() => 0);
        for (let i = 0; i < data.length; i += 4) {
          for (let j = 0; j < expected.length; j++) {
            const [r, g, b] = expected[j];
            if (
              data[i] === r &&
              data[i + 1] === g &&
              data[i + 2] === b &&
              data[i + 3] === 255
            )
              counts[j]++;
          }
        }
        return counts;
      });
    assert(
      counts.every((count) => count > 20),
      `agent panel backgrounds were not painted: ${counts}`,
    );

    await page.emulateMedia({ colorScheme: "light" });
    for (let i = 0; i < 50 && themes.at(-1)?.background !== "#f6f8fa"; i++)
      await page.waitForTimeout(20);
    assert.equal(
      themes.at(-1)?.background,
      "#f6f8fa",
      "theme change did not update server colours",
    );
    assert(
      (await runQuery()).includes("]11;rgb:f6f6/f8f8/fafa"),
      "theme change did not reach terminal query replies",
    );

    // Explicit Kintsugi palette selection (Monokai Pro ↔ Alucard complement)
    // updates chrome + terminal + server OSC replies and persists across reload.
    await page.locator("#theme-switcher").click();
    await page
      .locator("#chooser")
      .getByRole("button", { name: "Monokai Pro", exact: true })
      .click();
    for (let i = 0; i < 50 && themes.at(-1)?.background !== "#2d2a2e"; i++)
      await page.waitForTimeout(20);
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.theme),
      "monokai-pro",
      "Monokai Pro theme was not applied",
    );
    assert(
      (await runQuery()).includes("]11;rgb:2d2d/2a2a/2e2e"),
      "Monokai Pro did not reach server OSC 11 reply",
    );
    await page.getByRole("button", { name: "Command palette" }).click();
    await page
      .locator("#chooser")
      .getByRole("button", { name: "Switch to Alucard", exact: true })
      .click();
    for (let i = 0; i < 50 && themes.at(-1)?.background !== "#f7f2de"; i++)
      await page.waitForTimeout(20);
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.theme),
      "alucard",
      "complement switch did not apply Alucard",
    );

    // Transmit a PNG through the real PTY, server Ghostty parser and browser
    // renderer. Its 1x1 decoded pixel must survive reconnect replay.
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVQI12P4z8AAAAMBAQAY3Y2wAAAAAElFTkSuQmCC";
    await terminal.click();
    await page.keyboard.insertText(
      `printf '\\033[2J\\033[H\\033_Ga=T,f=100,s=1,v=1,i=19,c=2,r=2,C=1,z=1;${png}\\033\\\\'`,
    );
    await page.keyboard.press("Enter");
    const waitForImage = () =>
      page.waitForFunction(() => {
        const canvas = document.querySelector<HTMLCanvasElement>(
          ".webterm-terminal canvas",
        );
        if (!canvas) return false;
        const pixels = canvas
          .getContext("2d")!
          .getImageData(0, 0, canvas.width, canvas.height).data;
        let red = 0;
        for (let i = 0; i < pixels.length; i += 4)
          if (pixels[i] > 240 && pixels[i + 1] < 10 && pixels[i + 2] < 10)
            red++;
        return red > 20;
      });
    await waitForImage();

    await page.reload();
    await page.waitForFunction(() =>
      document.querySelector(".webterm-terminal.-connected"),
    );
    await waitForImage();
    for (let i = 0; i < 50 && themes.at(-1)?.background !== "#f7f2de"; i++)
      await page.waitForTimeout(20);
    assert.equal(
      themes.at(-1)?.background,
      "#f7f2de",
      "reconnect did not resynchronise persisted Kintsugi theme colours",
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.theme),
      "alucard",
      "persisted Kintsugi theme did not survive reload",
    );

    // Exercise a >8 MiB live burst (client write staging + live browser pacing),
    // multiple 1920x1080 f=100 PNGs (>24 MiB decoded RGBA across Pi-style a=d,d=a
    // + a=p cached redraws), history ring truncation, workspace tab switching,
    // viewer takeover, and placement-only SIGWINCH redraws.
    const greenPng =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC";
    let burstSocketCloses = 0;
    const onBurstSocket = (
      socket: import("../web/node_modules/playwright").WebSocket,
    ) => {
      if (new URL(socket.url()).searchParams.get("block") !== block) return;
      socket.on("close", () => burstSocketCloses++);
    };
    page.on("websocket", onBurstSocket);
    const pyProgram = Buffer.from(
      [
        "import base64, os, signal, struct, sys, zlib",
        `green = b"${greenPng}"`,
        "def make_png(w, h, r, g, b):",
        '    raw = (b"\\x00" + bytes([r, g, b]) * w) * h',
        "    def ck(t, d):",
        '        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)',
        '    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)',
        '    return base64.b64encode(b"\\x89PNG\\r\\n\\x1a\\n" + ck(b"IHDR", ihdr) + ck(b"IDAT", zlib.compress(raw, 1)) + ck(b"IEND", b""))',
        "def send_kitty(hdr, b64):",
        "    out = bytearray()",
        "    for off in range(0, len(b64), 4096):",
        "        part = b64[off:off+4096]",
        "        more = 1 if off + 4096 < len(b64) else 0",
        "        if off == 0:",
        '            out += b"\\033_G" + hdr + f",m={more};".encode() + part + b"\\033\\\\"',
        "        else:",
        '            out += f"\\033_Gm={more};".encode() + part + b"\\033\\\\"',
        "    mv = memoryview(out)",
        "    while mv:",
        "        mv = mv[os.write(1, mv):]",
        "def on_winch(sig, frame):",
        '    os.write(1, b"\\033[6;1H\\033_Ga=p,q=2,i=21,c=3,r=2,C=1,z=1\\033\\\\\\033]0;KITTY-WINCH\\007")',
        "signal.signal(signal.SIGWINCH, on_winch)",
        'os.write(1, b"\\033[?1049h\\033[?7l\\033[?25l\\033[2J\\033[H")',
        'os.write(1, b"\\033_Ga=t,f=100,q=2,i=21,m=1;" + green[:44] + b"\\033\\\\\\033_Gm=0;" + green[44:] + b"\\033\\\\")',
        'os.write(1, b"\\033[?2026h\\033[1;1H")',
        'send_kitty(b"a=T,f=100,q=2,i=101,c=3,r=2,C=1,z=1", make_png(1920, 1080, 255, 0, 0))',
        'os.write(1, b"\\033_Ga=d,d=a,q=2\\033\\\\\\033[1;1H")',
        'send_kitty(b"a=T,f=100,q=2,i=102,c=3,r=2,C=1,z=1", make_png(1920, 1080, 0, 0, 255))',
        'os.write(1, b"\\033_Ga=d,d=a,q=2\\033\\\\\\033[1;1H")',
        'send_kitty(b"a=T,f=100,q=2,i=103,c=3,r=2,C=1,z=1", make_png(1920, 1080, 255, 255, 0))',
        'os.write(1, b"\\033_Ga=d,d=a,q=2\\033\\\\\\033[1;1H\\033_Ga=p,q=2,i=101,c=3,r=2,C=1,z=1\\033\\\\\\033[?2026l")',
        'os.write(1, b"\\033[12;1H")',
        'chunk = b"." * 32768',
        "for _ in range(280):",
        "    os.write(1, chunk)",
        'os.write(1, b"\\033]0;KITTY-AGED\\007")',
        "for line in sys.stdin:",
        '    if line.strip() == "quit":',
        "        break",
        'os.write(1, b"\\033[?7h\\033[?25h\\033[?1049l\\033]0;\\007")',
      ].join("\n"),
    ).toString("base64");
    try {
      await terminal.click();
      await page.keyboard.press("Control+u");
      await page.keyboard.insertText(
        `python3 -c "import base64; exec(base64.b64decode('${pyProgram}'))"`,
      );
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        () =>
          document.querySelector(".pane-label")?.textContent === "KITTY-AGED",
        undefined,
        { timeout: 15000 },
      );
      await waitForImage();
      assert.equal(
        burstSocketCloses,
        0,
        "Live WebSocket dropped during >8 MiB output burst",
      );
    } finally {
      page.off("websocket", onBurstSocket);
    }

    // Switching workspace tabs unmounts and rebuilds WebTerminal; verify both
    // the 1080p i=101 placement (without SIGWINCH re-placing i=101) and cached
    // i=21 survive a tab round-trip.
    await page.getByRole("button", { name: "New tab", exact: true }).click();
    await page.waitForFunction(
      () => document.querySelectorAll(".window-tab").length === 2,
    );
    await page.locator(".window-tab").first().click();
    await page
      .locator(`[data-block="${block}"] .webterm-terminal.-connected`)
      .waitFor();
    await waitForImage();

    const peerContext = await page.context().browser()!.newContext();
    try {
      const peer = await peerContext.newPage();
      await peer.goto(page.url());
      await peer.getByRole("button", { name: "Take over here" }).click();
      await peer.waitForFunction(
        () => {
          if (
            document.querySelector(".pane-label")?.textContent !== "KITTY-WINCH"
          )
            return false;
          const canvas = document.querySelector<HTMLCanvasElement>(
            ".webterm-terminal canvas",
          );
          if (!canvas) return false;
          const pixels = canvas
            .getContext("2d")!
            .getImageData(0, 0, canvas.width, canvas.height).data;
          let red = 0;
          let green = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i] > 240 && pixels[i + 1] < 10 && pixels[i + 2] < 10)
              red++;
            if (pixels[i] < 10 && pixels[i + 1] > 240 && pixels[i + 2] < 10)
              green++;
          }
          return red > 20 && green > 20;
        },
        undefined,
        { timeout: 15000 },
      );
      await peer.locator(`[data-block="${block}"] .webterm-terminal`).click();
      await peer.keyboard.insertText("quit");
      await peer.keyboard.press("Enter");
    } finally {
      await peerContext.close();
    }

    // Unsupported legacy theme names in storage are rejected back to System.
    await page.evaluate(() => {
      const key = `rexweb:theme:${new URL(document.baseURI).pathname}`;
      localStorage.setItem(key, "tango");
    });
    await page.reload();
    await page.waitForFunction(() =>
      document.querySelector(".webterm-terminal.-connected"),
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.dataset.theme),
      "github-light",
      "unsupported stored theme was not rejected back to System",
    );
    await page.evaluate(() => {
      localStorage.removeItem(
        `rexweb:theme:${new URL(document.baseURI).pathname}`,
      );
    });
    await page.emulateMedia({ colorScheme: null });
    console.log(
      "Agent and image checks passed: OSC colour queries, Pi-like panels, theme changes, PNG rendering and reconnect replay stayed distinct.",
    );
  } finally {
    page.off("websocket", onSocket);
    await action({ op: "destroy", session });
    await page.goto(previous);
  }
}
