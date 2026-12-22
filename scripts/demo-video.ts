// Records the pane-layout walkthrough through Chromium's screencast.
// Usage: bun scripts/demo-video.ts ORIGIN WORKSPACE_TMP FRAMES_DIR [WIDTHxHEIGHT]
// Run scripts/demo-video.sh instead; it starts a disposable server and encodes MP4s.
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  chromium,
  type Locator,
  type Page,
} from "../web/node_modules/playwright";

const [origin, workTmp, frames, size = "1280x720"] = Bun.argv.slice(2);
const [W, H] = size.split("x").map(Number);
const K = H / 1080; // overlay scale relative to the 1080p design
const sleep = (ms: number) => Bun.sleep(ms);
const work = dirname(workTmp); // workspace root seen by the sandboxed shells
const version = (
  await readFile(new URL("../VERSION", import.meta.url), "utf8")
).trim();

// Binary STL of a 24-tooth spur gear with a bore: an extruded annulus, so no polygon triangulation is needed.
function gearStl(
  teeth = 24,
  steps = 8,
  outer = 30,
  root = 26,
  bore = 9,
  depth = 8,
) {
  const n = teeth * steps;
  const ring = (i: number, r: number) => {
    const a = (i / n) * Math.PI * 2;
    return [Math.cos(a) * r, Math.sin(a) * r] as const;
  };
  const tooth = (i: number) => {
    const t = (i % steps) / steps; // trapezoid: rise, crest, fall, root
    const k =
      t < 0.2 ? t / 0.2 : t < 0.5 ? 1 : t < 0.7 ? 1 - (t - 0.5) / 0.2 : 0;
    return root + (outer - root) * k;
  };
  const tris: number[][] = [];
  const quad = (a: number[], b: number[], c: number[], d: number[]) =>
    tris.push([...a, ...b, ...c], [...a, ...c, ...d]);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const [ox0, oy0] = ring(i, tooth(i)),
      [ox1, oy1] = ring(j, tooth(j));
    const [ix0, iy0] = ring(i, bore),
      [ix1, iy1] = ring(j, bore);
    quad(
      [ix0, iy0, depth],
      [ox0, oy0, depth],
      [ox1, oy1, depth],
      [ix1, iy1, depth],
    );
    quad([ix1, iy1, 0], [ox1, oy1, 0], [ox0, oy0, 0], [ix0, iy0, 0]);
    quad([ox0, oy0, 0], [ox1, oy1, 0], [ox1, oy1, depth], [ox0, oy0, depth]);
    quad([ix1, iy1, 0], [ix0, iy0, 0], [ix0, iy0, depth], [ix1, iy1, depth]);
  }
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.write("rexweb demo gear", 0);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach((v, t) => {
    const o = 84 + t * 50;
    const ux = v[3] - v[0],
      uy = v[4] - v[1],
      uz = v[5] - v[2];
    const wx = v[6] - v[0],
      wy = v[7] - v[1],
      wz = v[8] - v[2];
    const nx = uy * wz - uz * wy,
      ny = uz * wx - ux * wz,
      nz = ux * wy - uy * wx;
    const l = Math.hypot(nx, ny, nz) || 1;
    [nx / l, ny / l, nz / l, ...v].forEach((f, k) =>
      buf.writeFloatLE(f, o + k * 4),
    );
  });
  return buf;
}

// Agent-style HTML page using the Three.js build that rexweb serves under ./_vendor/three/.
const scene = (color: string, label: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Three.js scene</title>
<script type="importmap">{"imports":{"three":"./_vendor/three/three.module.js","three/addons":"./_vendor/three/addons.js"}}</script>
<style>body{margin:0;overflow:hidden;background:#11101b;font:600 22px system-ui,sans-serif;color:#e8e4ff}
#t{position:fixed;left:18px;top:14px}#t small{display:block;font-weight:400;font-size:15px;color:#a9a3c9}</style></head>
<body><div id="t">${label}<small>import * as THREE from "three"</small></div>
<script type="module">
import * as THREE from "three";
import { OrbitControls } from "three/addons";
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(1);
renderer.setSize(innerWidth, innerHeight);
document.body.append(renderer.domElement);
const scene = new THREE.Scene();
scene.add(new THREE.HemisphereLight(0xffffff, 0x302850, 2.2));
const key = new THREE.DirectionalLight(0xffffff, 2.4);
key.position.set(3, 4, 5);
scene.add(key);
const camera = new THREE.PerspectiveCamera(40, innerWidth / innerHeight, 0.1, 100);
camera.position.set(0, 0.6, 4.6);
const controls = new OrbitControls(camera, renderer.domElement);
const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(0.9, 0.3, 160, 20),
  new THREE.MeshStandardMaterial({ color: ${JSON.stringify(color)}, metalness: 0.3, roughness: 0.35 }));
scene.add(knot);
addEventListener("resize", () => { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); });
renderer.setAnimationLoop((t) => { knot.rotation.set(t / 2600, t / 1700, 0); controls.update(); renderer.render(scene, camera); });
</script></body></html>
`;
await writeFile(join(work, "gear.stl"), gearStl());
await writeFile(
  join(work, "scene.html"),
  scene("#7c6cf0", "Agent-written scene"),
);

async function action(payload: object) {
  const r = await fetch(origin + "/api/action", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert(r.ok, await r.clone().text());
  return r.json();
}

// Demo overlay: captions, a visible pointer, key badges and an outro card. All ignore pointer events.
const overlay = (k: number) => {
  const css = `
  #demo-cursor{position:fixed;z-index:99999;left:0;top:0;width:26px;height:26px;pointer-events:none;transform:translate(-3px,-2px);transition:opacity .2s}
  #demo-ring{position:fixed;z-index:99998;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;border:3px solid #a99bff;opacity:0;pointer-events:none}
  #demo-ring.on{animation:demo-ring .45s ease-out}
  @keyframes demo-ring{from{opacity:.9;transform:scale(.4)}to{opacity:0;transform:scale(1.4)}}
  #demo-caption{position:fixed;z-index:99997;left:50%;bottom:44px;transform:translateX(-50%);max-width:1300px;padding:18px 30px;border-radius:16px;
    background:rgba(24,21,40,.92);color:#f3f0ff;font:600 30px/1.25 system-ui,sans-serif;text-align:center;box-shadow:0 12px 40px #0008;pointer-events:none;
    border:1px solid #6d5fe0;opacity:0;transition:opacity .35s}
  #demo-caption small{display:block;margin-top:6px;font:400 22px/1.35 system-ui,sans-serif;color:#cfc7ff}
  #demo-caption kbd{display:inline-block;margin:0 3px;padding:1px 10px;border-radius:7px;background:#3a3166;border:1px solid #7f72e8;font:600 21px system-ui}
  #demo-caption.on{opacity:1}
  #demo-caption.top{bottom:auto;top:180px}
  #demo-title{position:fixed;z-index:99997;top:64px;left:50%;transform:translateX(-50%);padding:8px 18px;border-radius:10px;background:#f3f0ff;color:#241f3d;
    font:500 20px system-ui,sans-serif;box-shadow:0 6px 24px #0007;pointer-events:none;opacity:0;transition:opacity .3s}
  #demo-title.on{opacity:1}
  #demo-card{position:fixed;inset:0;z-index:99996;display:grid;place-content:center;justify-items:center;gap:18px;background:radial-gradient(circle at 50% 40%,#2c2450,#14121f);
    color:#f3f0ff;font:400 26px/1.4 system-ui,sans-serif;text-align:center;opacity:0;pointer-events:none;transition:opacity .6s}
  #demo-card.on{opacity:1}
  #demo-card img{width:150px;height:150px;border-radius:34px;box-shadow:0 12px 40px #0009}
  #demo-card h1{margin:4px 0 0;font:700 64px system-ui,sans-serif}
  #demo-card p{margin:0;color:#cfc7ff}
  #demo-card code{display:block;margin:2px 0;font:500 24px ui-monospace,monospace;color:#e6e0ff}`.replace(
    /(\d+(?:\.\d+)?)px/g,
    (_, n) => `${(+n * k).toFixed(1)}px`,
  );
  addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
    const cursor = document.createElement("div");
    cursor.id = "demo-cursor";
    cursor.innerHTML =
      '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M3 2l7 19 2.6-7.6L20 11z" fill="#fff" stroke="#1b1630" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    const ring = document.createElement("div");
    ring.id = "demo-ring";
    const caption = document.createElement("div");
    caption.id = "demo-caption";
    const title = document.createElement("div");
    title.id = "demo-title";
    const card = document.createElement("div");
    card.id = "demo-card";
    document.body.append(card, caption, title, ring, cursor);
    const move = (e: MouseEvent) => {
      cursor.style.left = e.clientX + "px";
      cursor.style.top = e.clientY + "px";
    };
    for (const type of ["mousemove", "pointermove"])
      document.addEventListener(type, move as EventListener, true);
    document.addEventListener(
      "pointerdown",
      (e) => {
        ring.style.left = e.clientX + "px";
        ring.style.top = e.clientY + "px";
        ring.classList.remove("on");
        void ring.offsetWidth;
        ring.classList.add("on");
      },
      true,
    );
    let watch: number | undefined;
    Object.assign(window, {
      __demo: {
        caption(text: string, sub = "", top = false) {
          caption.innerHTML = text + (sub ? `<small>${sub}</small>` : "");
          caption.classList.toggle("on", !!text);
          caption.classList.toggle("top", top);
        },
        title(on: boolean) {
          clearInterval(watch);
          title.classList.toggle("on", on);
          const paint = () => {
            title.textContent = "Browser tab title:  " + document.title;
          };
          if (on) {
            paint();
            watch = window.setInterval(paint, 200);
          }
        },
        card(html: string) {
          card.innerHTML = html;
          card.classList.toggle("on", !!html);
        },
      },
    });
  });
};

async function caption(page: Page, text: string, sub = "", top = false) {
  await page.evaluate(([t, s, p]) => (window as any).__demo.caption(t, s, p), [
    text,
    sub,
    top,
  ] as const);
}

let mouse = { x: W / 2, y: H / 2 };
async function moveTo(page: Page, x: number, y: number, steps = 28) {
  const from = { ...mouse };
  for (let i = 1; i <= steps; i++) {
    const t = i / steps,
      e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    await page.mouse.move(from.x + (x - from.x) * e, from.y + (y - from.y) * e);
    await sleep(14);
  }
  mouse = { x, y };
}
async function point(target: Locator, fx = 0.5, fy = 0.5) {
  const box = await target.boundingBox();
  assert(box, "missing target");
  return [box.x + box.width * fx, box.y + box.height * fy] as const;
}
async function click(page: Page, target: Locator, fx = 0.5, fy = 0.5) {
  const [x, y] = await point(target, fx, fy);
  await moveTo(page, x, y);
  await sleep(180);
  await page.mouse.down();
  await sleep(70);
  await page.mouse.up();
  await sleep(250);
}
async function drag(
  page: Page,
  from: Locator,
  to: [number, number],
  hold = 0,
  via?: [number, number],
) {
  const [x, y] = await point(from);
  await moveTo(page, x, y);
  await sleep(200);
  await page.mouse.down();
  await moveTo(page, x + 14, y + 10, 6);
  if (via) {
    await moveTo(page, ...via, 34);
    for (let i = 0; i < hold / 60; i++) {
      await page.mouse.move(via[0] + (i % 2), via[1]);
      await sleep(60);
    }
    // Leave the tab bar vertically so the pointer does not cross a tab gap.
    await moveTo(page, via[0], via[1] + 220, 18);
  }
  await moveTo(page, ...to, 34);
  await sleep(500);
  await page.mouse.up();
  await sleep(500);
}
async function palette(page: Page, query: string, choice: string) {
  await click(page, page.getByRole("button", { name: "Command palette" }));
  await sleep(250);
  await page.locator("#chooser-filter").pressSequentially(query, { delay: 55 });
  await sleep(600);
  await click(
    page,
    page.locator("#chooser").getByRole("button", { name: choice, exact: true }),
  );
}
async function type(page: Page, pane: Locator, text: string) {
  await pane.locator(".webterm-terminal").click();
  await page.keyboard.insertText(text);
  await page.keyboard.press("Enter");
}

// Workspace: Build tab with three panes, Notes tab with one.
const {
  session_id: session,
  initial_windows: [first],
} = await action({ op: "create", label: "Demo", window_label: "Build" });
const clock = first.block_ids[0];
const {
  block_ids: [build],
} = await action({
  op: "split",
  session,
  block: clock,
  direction: "horizontal",
  ratio: 0.48,
});
const {
  block_ids: [logs],
} = await action({
  op: "split",
  session,
  block: build,
  direction: "vertical",
  ratio: 0.52,
});
const {
  window_id: notesTab,
  block_ids: [notes],
} = await action({
  op: "new-window",
  session,
  window_label: "Notes",
  focus: false,
});
await action({ op: "focus-block", session, block: clock });

const scripts: Record<string, string> = {
  [clock]: `printf '\\033]0;Live shell\\007'; clear; s=0; while :; do printf '\\033[H\\033[J\\n  \\033[1;95mLIVE SHELL\\033[0m  \\033[2m/ keeps running through every move\\033[0m\\n\\n  \\033[1m%s\\033[0m\\n\\n  shell up for \\033[1;32m%ss\\033[0m\\n' "$(date +%T)" "$s"; s=$((s+1)); sleep 1; done`,
  [build]: `printf '\\033]0;Build\\007'; clear; printf '\\033[1;95mREXWEB\\033[0m \\033[2m/ v${version}\\033[0m\\n\\n$ make check\\n  \\033[32m✓\\033[0m TypeScript, Go vet, unit tests\\n$ make browser-smoke\\n  \\033[32m✓\\033[0m pane moves, zoom, takeover\\n'`,
  [logs]: `printf '\\033]0;Logs\\007'; clear; i=0; while :; do i=$((i+1)); printf '\\033[2m%s\\033[0m  \\033[32mINFO\\033[0m  request %d served\\n' "$(date +%T)" "$i"; sleep 1.5; done`,
};
const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: W, height: H },
  deviceScaleFactor: 1,
  colorScheme: "dark",
});
await context.addInitScript(overlay, K);
const page = await context.newPage();
const url = origin + "/?" + new URLSearchParams({ session });
await page.goto(url);
await page.waitForFunction(
  () => document.querySelectorAll(".webterm-terminal.-connected").length === 3,
);
const pane = (id: string) => page.locator(`[data-block="${id}"]`);
const tab = (id: string) => page.locator(`[data-window="${id}"]`);
const header = (id: string) => pane(id).locator(".pane-title");
for (const [id, text] of Object.entries(scripts))
  await type(page, pane(id), text);
await action({ op: "focus-window", session, window: notesTab });
await page
  .locator(`[data-block="${notes}"] .webterm-terminal.-connected`)
  .waitFor();
await type(
  page,
  pane(notes),
  `printf '\\033]0;Notes\\007'; clear; printf '\\033[1;95mNOTES\\033[0m\\n\\n- drag a pane header onto a tab\\n- or between tabs for a new one\\n'`,
);
await pane(notes).locator(".pane-label").filter({ hasText: "Notes" }).waitFor();
await action({ op: "focus-window", session, window: first.window_id });
await page.locator(".pane-label").filter({ hasText: "Logs" }).waitFor();
await header(clock).click();
await page.mouse.move(mouse.x, mouse.y);
await sleep(1500);

// Record.
await rm(frames, { recursive: true, force: true });
await mkdir(frames);
const cdp = await context.newCDPSession(page);
const list: { file: string; t: number }[] = [];
cdp.on("Page.screencastFrame", async ({ data, metadata, sessionId }) => {
  const file = `${frames}/f${String(list.length).padStart(5, "0")}.jpg`;
  list.push({ file, t: metadata.timestamp! });
  await writeFile(file, Buffer.from(data, "base64"));
  await cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
});
await cdp.send("Page.startScreencast", {
  format: "jpeg",
  quality: 94,
  maxWidth: W,
  maxHeight: H,
  everyNthFrame: 1,
});
const t0 = Date.now();
const mark = (name: string) =>
  console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s  ${name}`);

mark("intro");
await page.evaluate(() =>
  (window as any).__demo.card(
    `<img src="static/icon-512.png" alt=""><h1>rexweb</h1><p>Linux terminals in your browser, compatible with Rex</p><p>Panes you can move, swap and zoom, plus viewer panes for files</p>`,
  ),
);
await sleep(3200);
await page.evaluate(() => (window as any).__demo.card(""));
await caption(
  page,
  "Three live panes in one tab",
  "The clock shell keeps running through every change in this demo",
);
await sleep(3500);

mark("title");
await caption(
  page,
  "The tab title shows the session and focused pane",
  "A bell prefix appears only for unread terminal bells",
);
await page.evaluate(() => (window as any).__demo.title(true));
await sleep(1500);
await click(page, header(build));
await sleep(1300);
await click(page, header(clock));
await sleep(1400);
await page.evaluate(() => (window as any).__demo.title(false));

mark("zoom");
await caption(
  page,
  "Zoom Pane fills the tab",
  "Click the zoom button in the pane header, or press <kbd>⇧⌘↵</kbd>",
);
await click(
  page,
  pane(clock).getByRole("button", { name: "Zoom Pane", exact: true }),
);
await pane(clock)
  .getByRole("button", { name: "Restore Pane", exact: true })
  .waitFor({ timeout: 3000 });
await sleep(3200);
await caption(
  page,
  "Restore Pane brings back the same splits",
  "The other panes stayed mounted and running",
);
await page.keyboard.press("Meta+Shift+Enter");
await page.waitForFunction(
  () => !document.querySelector(".-zoom-hidden"),
  undefined,
  { timeout: 3000 },
);
await sleep(2800);

mark("swap");
await caption(
  page,
  "Move Pane Left/Right/Up/Down swaps with a neighbour",
  "From the command palette…",
);
await palette(page, "move pane r", "Move Pane Right");
await sleep(2200);
await caption(
  page,
  "…or with <kbd>⇧⌥⌘</kbd> + arrow",
  "Split sizes stay where they were",
);
await page.keyboard.press("Meta+Alt+Shift+ArrowLeft");
await sleep(2400);

mark("drag-edge");
await caption(
  page,
  "Drag a pane header to rearrange the tab",
  "Drop on a highlighted edge to split there",
);
await drag(
  page,
  header(logs),
  (await point(pane(clock), 0.5, 0.9)) as [number, number],
);
await sleep(2400);

mark("drag-tab");
await caption(
  page,
  "Drag a pane onto another tab",
  "Hover to preview that tab, then drop where you want it",
);
await click(page, pane(logs).locator(".pane-label"));
await drag(
  page,
  header(logs),
  (await point(page.locator("#workspace"), 0.85, 0.5)) as [number, number],
  1100,
  (await point(tab(notesTab))) as [number, number],
);
await page.waitForFunction(
  (id) =>
    document
      .querySelector(`[data-window="${id}"]`)
      ?.getAttribute("aria-current") === "true",
  notesTab,
  { timeout: 3000 },
);
await sleep(2600);

mark("move-to-tab");
await caption(
  page,
  "Or use Move Pane to Tab…",
  "Pick a destination; the pane joins it beside the focused pane",
);
await palette(page, "move pane to t", "Move Pane to Tab…");
await sleep(500);
await click(
  page,
  page.locator("#chooser").getByRole("button", { name: "Build", exact: true }),
);
await sleep(2600);

mark("new-tab");
await caption(
  page,
  "Move Pane to New Tab gives a pane a tab of its own",
  "Same shell, same output, no new process",
);
await pane(logs).locator(".pane-label").click();
await sleep(300);
await palette(page, "new tab", "Move Pane to New Tab");
await sleep(2600);

mark("tab-gap");
await click(page, tab(first.window_id));
await page
  .locator(`[data-window="${first.window_id}"][aria-current="true"]`)
  .waitFor();
await sleep(600);
await caption(page, "Drop between tabs to create a tab right there", "");
const [gx, gy] = await point(tab(notesTab), 0, 0.5);
await drag(page, header(build), [gx + 3, gy]);
await sleep(2600);

mark("takeover");
await click(page, tab(first.window_id));
await page
  .locator(`[data-window="${first.window_id}"][aria-current="true"]`)
  .waitFor();
await sleep(500);
await caption(
  page,
  "A pane has one live viewer",
  "Another browser or device can take it over…",
  true,
);
const remote = await browser.newContext({
  viewport: { width: 1280, height: 800 },
});
const other = await remote.newPage();
await other.goto(url);
const takeOther = other
  .locator(`[data-block="${clock}"]`)
  .getByRole("button", { name: "Take over here", exact: true });
await takeOther.waitFor();
await sleep(1200);
await takeOther.click();
const takeBack = pane(clock).getByRole("button", {
  name: "Take over here",
  exact: true,
});
await takeBack.waitFor();
await sleep(1800);
await caption(
  page,
  "…and you can take it back here",
  "The shell never stopped; retained output replays on reconnect",
  true,
);
await click(page, takeBack);
await pane(clock).locator(".webterm-terminal.-connected").waitFor();
await remote.close();
await sleep(3000);

mark("viewer-stl");
const { window_id: previewTab } = await action({
  op: "new-window",
  session,
  window_label: "Preview",
  focus: false,
});
await caption(
  page,
  "Viewer panes show files beside your shells",
  "Run <kbd>rexweb view FILE</kbd> in any shell: HTML, images, SVG, PDF, video, STL",
);
await click(page, tab(previewTab));
const previewShell = page.locator(
  `[data-window="${previewTab}"][aria-current="true"]`,
);
await previewShell.waitFor();
const shell = page
  .locator(".pane:not(.-viewer) .webterm-terminal.-connected")
  .first();
await shell.waitFor();
await sleep(600);
await shell.click();
await page.keyboard.insertText("clear; ls");
await page.keyboard.press("Enter");
await sleep(900);
await page.keyboard.insertText(
  `rexweb view gear.stl --split right --ratio 60 --label "Gear"`,
);
await sleep(700);
await page.keyboard.press("Enter");
const stl = page.locator(".pane.-viewer .viewer-stage.-stl");
await stl.waitFor();
await page.waitForFunction(() => {
  const el = document.querySelector<HTMLElement>(".viewer-stage.-stl");
  return (
    Number(el?.dataset.triangles ?? 0) > 0 &&
    Number(el?.dataset.renderedFrames ?? 0) > 0
  );
});
await sleep(1800);
await caption(
  page,
  "STL models open in a built-in 3D viewer",
  "Drag to orbit, scroll to zoom; the badge shows triangles and size",
);
const [sx, sy] = await point(stl, 0.5, 0.5);
await moveTo(page, sx, sy);
await page.mouse.down();
await moveTo(page, sx + 120, sy - 50, 40);
await moveTo(page, sx + 40, sy + 30, 30);
await page.mouse.up();
await sleep(1200);
await caption(
  page,
  "Spin and Wire for a quick look",
  "Rendering stops when the model is still",
);
await click(page, stl.getByRole("button", { name: "Spin", exact: true }));
await sleep(2600);
await click(page, stl.getByRole("button", { name: "Wire", exact: true }));
await sleep(2600);
await click(page, stl.getByRole("button", { name: "Wire", exact: true }));
await click(page, stl.getByRole("button", { name: "Spin", exact: true }));
await sleep(800);

mark("viewer-html");
await caption(
  page,
  "HTML pages can import a bundled Three.js",
  "Useful for agent-made charts, scenes and reports",
);
await shell.click();
await page.keyboard.insertText("rexweb view scene.html --reuse --no-focus");
await sleep(600);
await page.keyboard.press("Enter");
await page.locator(".pane.-viewer iframe.viewer-frame").waitFor();
await sleep(3800);

mark("viewer-reload");
await caption(
  page,
  "Edits reload the viewer automatically",
  "The pane watches the file; <kbd>rexweb reload</kbd> forces a refresh",
);
await sleep(1200);
await writeFile(
  join(work, "scene.html"),
  scene("#36c9a0", "Agent-written scene, v2"),
);
await sleep(4200);
await caption(
  page,
  "Shells and agents run in a sandbox",
  "Viewers can only open workspace files; an agent skill explains <kbd>rexweb view</kbd>",
);
await sleep(3800);

mark("outro");
await caption(page, "");
await page.evaluate(() =>
  (window as any).__demo
    .card(`<img src="static/icon-512.png" alt=""><h1>rexweb</h1>
  <p>Also works from the official Rex CLI:</p><code>rex move PANE right ANCHOR</code><code>rex swap PANE OTHER</code><code>rex zoom --on | --off</code>
  <p style="margin-top:10px">Open files from any shell:</p><code>rexweb view report.html | model.stl | clip.mp4</code>
  <p style="margin-top:10px">github.com/rcarmo/rexweb</p>`),
);
await sleep(5000);
mark("end");
await cdp.send("Page.stopScreencast");
await sleep(400);
const end = list.length ? list[list.length - 1].t + 1.2 : 0;
let concat = "";
list.forEach((frame, i) => {
  concat += `file '${frame.file}'\nduration ${((list[i + 1]?.t ?? end) - frame.t).toFixed(4)}\n`;
});
concat += `file '${list[list.length - 1].file}'\n`;
await writeFile(`${frames}/list.txt`, concat);
console.log(`${list.length} frames, ${(end - list[0].t).toFixed(1)}s`);
await browser.close();
