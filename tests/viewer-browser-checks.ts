import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  chromium,
  firefox,
  webkit,
  type Browser,
  type BrowserType,
} from "../web/node_modules/playwright";

const ONE_BY_ONE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const MINIMAL_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 200 200]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000052 00000 n \n0000000101 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n164\n%%EOF\n",
);

export async function checkViewerPanes(engine: BrowserType = chromium) {
  const scratch = await mkdtemp("/tmp/rexweb-viewer-browser.");
  const work = join(scratch, "work");
  const runDir = join(scratch, "run");
  await mkdir(runDir, { mode: 0o700 });
  await mkdir(work, { mode: 0o700 });

  const cert = join(scratch, "cert.pem");
  const key = join(scratch, "key.pem");
  const passwordFile = join(scratch, "password");
  const password = "viewer-test-password-012345";
  await writeFile(passwordFile, password, { mode: 0o600 });

  const certgen = Bun.spawnSync(
    [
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
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  assert.equal(certgen.exitCode, 0, "TLS cert generation failed");

  await mkdir(join(work, "site", "assets"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(work, "site", "assets", "style.css"),
    "body { background: rgb(18, 52, 86); color: #fff; }",
  );
  await writeFile(join(work, "site", "assets", "pixel.png"), ONE_BY_ONE_PNG);
  await writeFile(
    join(work, "site", "assets", "shape.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"><rect width="32" height="24" fill="#3fb950"/></svg>',
  );
  await writeFile(
    join(work, "site", "assets", "app.js"),
    `window.addEventListener("load", async () => {
      let parentBlocked = false;
      try { void window.parent.document.title; } catch { parentBlocked = true; }
      let cookieBlocked = false;
      try { void document.cookie; } catch { cookieBlocked = true; }
      let apiBlocked = false;
      try {
        const res = await fetch("/rex/api/sessions", { method: "POST" });
        apiBlocked = !res.ok;
      } catch {
        apiBlocked = true;
      }
      const img = document.getElementById("px");
      const svg = document.getElementById("sv");
      if (img && img.decode) await img.decode().catch(() => {});
      if (svg && svg.decode) await svg.decode().catch(() => {});
      document.body.dataset.probe = JSON.stringify({
        version: document.body.dataset.ver,
        origin: window.origin,
        parentBlocked,
        cookieBlocked,
        apiBlocked,
        bg: getComputedStyle(document.body).backgroundColor,
        imgW: img ? img.naturalWidth : 0,
        svgW: svg ? svg.naturalWidth : 0,
      });
    });`,
  );
  await writeFile(
    join(work, "site", "index.html"),
    '<!doctype html><html><head><link rel="stylesheet" href="./assets/style.css"><script defer src="./assets/app.js"></script></head><body data-ver="v1"><img id="px" src="./assets/pixel.png"><img id="sv" src="./assets/shape.svg"><h1>Report v1</h1></body></html>',
  );
  await writeFile(join(work, "doc.pdf"), MINIMAL_PDF);
  await writeFile(
    join(work, "clip.mp4"),
    Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex"),
  );
  await writeFile(
    join(work, "tetra.stl"),
    [
      "solid tetra",
      "facet normal 0 0 -1",
      "  outer loop",
      "    vertex 0 0 0",
      "    vertex 10 0 0",
      "    vertex 0 20 0",
      "  endloop",
      "endfacet",
      "facet normal 0 -1 0",
      "  outer loop",
      "    vertex 0 0 0",
      "    vertex 0 0 15",
      "    vertex 10 0 0",
      "  endloop",
      "endfacet",
      "facet normal -1 0 0",
      "  outer loop",
      "    vertex 0 0 0",
      "    vertex 0 20 0",
      "    vertex 0 0 15",
      "  endloop",
      "endfacet",
      "facet normal 0.6 0.3 0.4",
      "  outer loop",
      "    vertex 10 0 0",
      "    vertex 0 0 15",
      "    vertex 0 20 0",
      "  endloop",
      "endfacet",
      "endsolid tetra",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(work, "pin.step"),
    `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('Test Cylinder'),'2;1');
FILE_NAME('pin.step','2026-12-23T00:00:00',(''),(''),'rexweb','rexweb','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
#1 = APPLICATION_CONTEXT('automotive design');
#2 = APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,#1);
#3 = PRODUCT_CONTEXT('',#1,'mechanical');
#4 = PRODUCT('Pin','Pin','',(#3));
#5 = PRODUCT_DEFINITION_FORMATION('','',#4);
#6 = PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');
#7 = PRODUCT_DEFINITION('design','',#5,#6);
#8 = PRODUCT_DEFINITION_SHAPE('','',#7);
#9 = ( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) );
#10 = ( NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.) );
#11 = ( NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT() );
#12 = UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-05),#9,'distance_accuracy_value','');
#13 = ( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#12)) GLOBAL_UNIT_ASSIGNED_CONTEXT((#9,#10,#11)) REPRESENTATION_CONTEXT('','3D') );
#20 = CARTESIAN_POINT('',(0.,0.,0.));
#21 = CARTESIAN_POINT('',(0.,0.,30.));
#22 = CARTESIAN_POINT('',(10.,0.,0.));
#23 = CARTESIAN_POINT('',(10.,0.,30.));
#24 = DIRECTION('',(0.,0.,1.));
#25 = DIRECTION('',(0.,0.,-1.));
#26 = DIRECTION('',(1.,0.,0.));
#27 = AXIS2_PLACEMENT_3D('',#20,#24,#26);
#28 = AXIS2_PLACEMENT_3D('',#21,#24,#26);
#29 = VERTEX_POINT('',#22);
#30 = VERTEX_POINT('',#23);
#31 = CIRCLE('',#27,10.);
#32 = CIRCLE('',#28,10.);
#33 = VECTOR('',#24,1.);
#34 = LINE('',#22,#33);
#35 = EDGE_CURVE('',#29,#29,#31,.T.);
#36 = EDGE_CURVE('',#30,#30,#32,.T.);
#37 = EDGE_CURVE('',#29,#30,#34,.T.);
#38 = ORIENTED_EDGE('',*,*,#35,.F.);
#39 = ORIENTED_EDGE('',*,*,#37,.T.);
#40 = ORIENTED_EDGE('',*,*,#36,.T.);
#41 = ORIENTED_EDGE('',*,*,#37,.F.);
#42 = ORIENTED_EDGE('',*,*,#35,.T.);
#43 = ORIENTED_EDGE('',*,*,#36,.F.);
#44 = EDGE_LOOP('',(#42));
#45 = EDGE_LOOP('',(#43));
#46 = EDGE_LOOP('',(#38,#39,#40,#41));
#47 = FACE_OUTER_BOUND('',#44,.T.);
#48 = FACE_OUTER_BOUND('',#45,.T.);
#49 = FACE_OUTER_BOUND('',#46,.T.);
#50 = PLANE('',#27);
#51 = PLANE('',#28);
#52 = CYLINDRICAL_SURFACE('',#27,10.);
#53 = ADVANCED_FACE('',(#47),#50,.F.);
#54 = ADVANCED_FACE('',(#48),#51,.T.);
#55 = ADVANCED_FACE('',(#49),#52,.T.);
#56 = CLOSED_SHELL('',(#53,#54,#55));
#57 = MANIFOLD_SOLID_BREP('PinBody',#56);
#58 = ADVANCED_BREP_SHAPE_REPRESENTATION('',(#57),#13);
#60 = SHAPE_DEFINITION_REPRESENTATION(#8,#58);
#61 = COLOUR_RGB('coral',0.9,0.35,0.2);
#62 = FILL_AREA_STYLE_COLOUR('',#61);
#63 = FILL_AREA_STYLE('',(#62));
#64 = SURFACE_SIDE_STYLE('',(#63));
#65 = SURFACE_STYLE_USAGE(.BOTH.,#64);
#66 = PRESENTATION_STYLE_ASSIGNMENT((#65));
#67 = STYLED_ITEM('',(#66),#57);
ENDSEC;
END-ISO-10303-21;
`,
  );
  await mkdir(join(work, "docs"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(work, "docs", "guide.md"),
    [
      "# Architecture Guide",
      "",
      "![Shape](../site/assets/shape.svg)",
      "",
      "```ts",
      "export const listenPort: number = 8080;",
      "```",
      "",
      "```mermaid",
      "flowchart LR",
      "  Tree[File Tree] --> Preview[Sibling Viewer]",
      "```",
      "",
    ].join("\n"),
  );
  await mkdir(join(work, "cad", "scene"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(work, "cad", "scene", "index.html"),
    `<!doctype html><html><head>
      <script type="importmap">{"imports":{"three":"./_vendor/three/three.module.js","three/addons":"./_vendor/three/addons.js"}}</script>
    </head><body><script type="module">
      import * as THREE from "three";
      import { OrbitControls, STLLoader } from "three/addons";
      const geom = new STLLoader().parse("solid t\\nfacet normal 0 0 1\\nouter loop\\nvertex 0 0 0\\nvertex 2 0 0\\nvertex 0 3 0\\nendloop\\nendfacet\\nendsolid t");
      document.body.dataset.threeProbe = JSON.stringify({
        rev: THREE.REVISION,
        singleton: geom instanceof THREE.BufferGeometry,
        verts: geom.getAttribute("position").count,
        orbit: typeof OrbitControls === "function",
      });
    </script></body></html>`,
  );

  // Bind to port 0 first to discover the ephemeral port? No: -public-url needs exact host:port,
  // or loopbackHost allows https://127.0.0.1:<port> when -public-url is omitted on loopback!
  const server = Bun.spawn(
    [
      resolve("bin/rexweb"),
      "-mode",
      "web",
      "-listen",
      "127.0.0.1:0",
      "-base-path",
      "/rex/",
      "-password-file",
      passwordFile,
      "-tls-cert",
      cert,
      "-tls-key",
      key,
      "-session-socket",
      join(runDir, "session.sock"),
      "-workspace",
      work,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  let logs = "";
  void (async () => {
    for await (const chunk of server.stderr)
      logs += new TextDecoder().decode(chunk);
  })();

  let browser: Browser | undefined;
  try {
    for (let i = 0; i < 100 && !logs.includes("Ready:"); i++) {
      assert(server.exitCode === null, logs);
      await Bun.sleep(50);
    }
    const addr = logs.match(/Web listener at (\S+)/)?.[1];
    assert(addr, "missing listener address: " + logs);
    const origin = `https://${addr}`;

    browser = await engine.launch();
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      httpCredentials: { username: "rexweb", password },
      viewport: { width: 1180, height: 760 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    const recordError = (err: unknown) => {
      const text = String(err);
      if (!text.includes("/rex/api/sessions")) errors.push(text);
    };
    page.on("pageerror", recordError);

    await page.goto(`${origin}/rex/`);
    await page.locator(".webterm-terminal.-connected").waitFor();

    // Clear HTTP Basic credentials on a fresh context sharing only the HTTPS session cookie
    // to prove opaque-origin iframe subresources work under SameSite=Lax cookie auth.
    const cookies = await context.cookies();
    assert(
      cookies.some((c) => c.name === "__Secure-rexweb-session"),
      "missing HTTPS session cookie",
    );
    const cookieOnly = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 1180, height: 760 },
    });
    await cookieOnly.addCookies(cookies);
    await page.close();
    await context.close();

    const viewerPage = await cookieOnly.newPage();
    viewerPage.on("pageerror", recordError);
    let terminalSocketOpens = 0;
    viewerPage.on("websocket", (ws) => {
      if (ws.url().includes("/api/terminal")) terminalSocketOpens++;
    });
    await viewerPage.goto(`${origin}/rex/`);
    await viewerPage.locator(".webterm-terminal.-connected").waitFor();

    // 1. Open HTML viewer from inside the sandboxed terminal shell via `rexweb view`.
    await viewerPage.locator(".webterm-terminal").click();
    await viewerPage.keyboard.insertText("rexweb view site/index.html");
    await viewerPage.keyboard.press("Enter");

    await viewerPage.locator(".pane.-viewer iframe.viewer-frame").waitFor();
    assert.equal(
      await viewerPage
        .locator(".pane.-viewer iframe.viewer-frame")
        .getAttribute("allow"),
      null,
      "workspace HTML viewer must not delegate local-network-access",
    );
    let probe: Record<string, unknown> | null = null;
    for (let i = 0; i < 80; i++) {
      const htmlFrame = viewerPage
        .frames()
        .find(
          (f) =>
            f.url().includes("/rex/viewer/") &&
            f.url().includes("site/index.html"),
        );
      if (htmlFrame) {
        const raw = await htmlFrame
          .evaluate(() => document.body?.dataset?.probe ?? "")
          .catch(() => "");
        if (raw) {
          probe = JSON.parse(raw);
          break;
        }
      }
      await viewerPage.waitForTimeout(50);
    }
    assert(probe, "sandboxed HTML viewer iframe did not finish probe");
    assert.equal(probe.version, "v1");
    assert.equal(
      probe.origin,
      "null",
      "viewer HTML was not opaque-origin sandboxed",
    );
    assert.equal(probe.parentBlocked, true, "viewer HTML accessed parent DOM");
    assert.equal(probe.cookieBlocked, true, "viewer HTML accessed cookies");
    assert.equal(probe.apiBlocked, true, "viewer HTML accessed /api/sessions");
    assert.equal(
      probe.bg,
      "rgb(18, 52, 86)",
      "relative CSS subresource failed",
    );
    assert.equal(probe.imgW, 1, "relative PNG subresource failed");
    assert.equal(probe.svgW, 32, "relative SVG subresource failed");

    // 2. Live file-watch auto-reload updates the iframe when site/index.html changes.
    await writeFile(
      join(work, "site", "index.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="./assets/style.css"><script defer src="./assets/app.js"></script></head><body data-ver="v2"><img id="px" src="./assets/pixel.png"><img id="sv" src="./assets/shape.svg"><h1>Report v2</h1></body></html>',
    );
    let reloadedVersion = "";
    for (let i = 0; i < 80; i++) {
      const htmlFrame = viewerPage
        .frames()
        .find(
          (f) =>
            f.url().includes("/rex/viewer/") &&
            f.url().includes("site/index.html"),
        );
      if (htmlFrame) {
        const raw = await htmlFrame
          .evaluate(() => document.body?.dataset?.probe ?? "")
          .catch(() => "");
        if (raw) {
          reloadedVersion = JSON.parse(raw).version;
          if (reloadedVersion === "v2") break;
        }
      }
      await viewerPage.waitForTimeout(60);
    }
    assert.equal(
      reloadedVersion,
      "v2",
      "viewer did not auto-reload modified HTML",
    );

    // 3. Switch the same viewer pane in place to an SVG image and test Fit <-> 1:1 toggle.
    await viewerPage.locator(".webterm-terminal").click();
    await viewerPage.keyboard.insertText(
      "rexweb view site/assets/shape.svg --reuse --no-focus",
    );
    await viewerPage.keyboard.press("Enter");
    await viewerPage.locator(".pane.-viewer img.viewer-image").waitFor();
    await viewerPage.waitForFunction(() =>
      document
        .querySelector(".pane.-viewer .pane-status")
        ?.textContent?.includes("32×24"),
    );
    const fitBtn = viewerPage.locator(".pane.-viewer .viewer-fit-button");
    assert.equal(await fitBtn.textContent(), "Fit");
    await fitBtn.click();
    assert.equal(await fitBtn.textContent(), "1:1");
    assert.equal(
      await viewerPage
        .locator(".pane.-viewer .viewer-stage.-image")
        .getAttribute("data-zoom"),
      "actual",
    );

    // 4. Switch in place to PDF and verify unsandboxed PDF frame + capability URL Range support.
    await viewerPage.locator(".webterm-terminal").click();
    await viewerPage.keyboard.insertText(
      "rexweb view doc.pdf --reuse --no-focus",
    );
    await viewerPage.keyboard.press("Enter");
    await viewerPage.waitForFunction(() => {
      const f = document.querySelector<HTMLIFrameElement>(
        ".pane.-viewer iframe.viewer-frame",
      );
      return !!f && f.src.includes("doc.pdf") && !f.hasAttribute("sandbox");
    });
    const pdfSrc = await viewerPage
      .locator(".pane.-viewer iframe.viewer-frame")
      .getAttribute("src");
    assert(pdfSrc, "missing PDF iframe src");

    // 5. Switch in place to MP4 video and verify <video> stage + HTTP 206 Range streaming.
    await viewerPage.locator(".webterm-terminal").click();
    await viewerPage.keyboard.insertText(
      "rexweb view clip.mp4 --reuse --no-focus",
    );
    await viewerPage.keyboard.press("Enter");
    const videoEl = viewerPage.locator(".pane.-viewer video.viewer-video");
    await videoEl.waitFor();
    const videoSrc = await videoEl.getAttribute("src");
    assert(videoSrc, "missing video src");
    const rangeRes = await fetch(videoSrc, {
      headers: { Range: "bytes=0-7" },
      tls: { rejectUnauthorized: false },
    });
    assert.equal(
      rangeRes.status,
      206,
      "video endpoint did not return 206 Partial Content",
    );
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 8);

    // 5b. Switch in place to 3D STL model and verify Three.js mesh rendering + Wire toggle.
    await viewerPage.locator(".webterm-terminal").click();
    await viewerPage.keyboard.insertText(
      "rexweb view tetra.stl --reuse --no-focus",
    );
    await viewerPage.keyboard.press("Enter");
    const stlStage = viewerPage.locator(".pane.-viewer .viewer-stage.-stl");
    await stlStage.waitFor();
    await viewerPage.waitForFunction(() => {
      const el = document.querySelector<HTMLElement>(
        ".pane.-viewer .viewer-stage.-stl",
      );
      return (
        el?.dataset.triangles === "4" &&
        Number(el?.dataset.renderedFrames ?? "0") >= 1
      );
    });
    const badgeText = await viewerPage
      .locator(".pane.-viewer .pane-status")
      .textContent();
    assert(
      badgeText?.includes("STL") &&
        badgeText?.includes("4 tris") &&
        badgeText?.includes("10×20×15"),
      `unexpected STL badge: ${JSON.stringify(badgeText)}`,
    );
    const wireBtn = stlStage.getByRole("button", { name: "Wire", exact: true });
    await wireBtn.click();
    assert.equal(await wireBtn.getAttribute("aria-pressed"), "true");

    // Verify Spin stays bounded (~25fps, no exponential rAF fork-bomb) and stops when toggled off.
    const spinBtn = stlStage.getByRole("button", { name: "Spin", exact: true });
    const framesBeforeSpin = Number(
      (await stlStage.getAttribute("data-rendered-frames")) ?? "0",
    );
    await spinBtn.click();
    assert.equal(await spinBtn.getAttribute("aria-pressed"), "true");
    await viewerPage.waitForTimeout(320);
    const framesAfterSpin = Number(
      (await stlStage.getAttribute("data-rendered-frames")) ?? "0",
    );
    const spinDelta = framesAfterSpin - framesBeforeSpin;
    assert(
      spinDelta >= 2 && spinDelta <= 16,
      `STL Spin rendered ${spinDelta} frames in 320ms (expected bounded ~8 frames)`,
    );
    await spinBtn.click();
    assert.equal(await spinBtn.getAttribute("aria-pressed"), "false");
    await viewerPage.waitForTimeout(60);
    const framesSettled = Number(
      (await stlStage.getAttribute("data-rendered-frames")) ?? "0",
    );
    await viewerPage.waitForTimeout(180);
    const framesIdle = Number(
      (await stlStage.getAttribute("data-rendered-frames")) ?? "0",
    );
    assert(
      framesIdle - framesSettled <= 1,
      "STL viewer kept rendering frames while idle",
    );

    // 5b-step. Switch in place to an AP214 STEP B-Rep model and verify lazy WASM worker tessellation.
    await viewerPage.locator(".webterm-terminal").click();
    await viewerPage.keyboard.insertText(
      "rexweb view pin.step --reuse --no-focus",
    );
    await viewerPage.keyboard.press("Enter");
    await viewerPage.waitForFunction(() => {
      const el = document.querySelector<HTMLElement>(
        ".pane.-viewer .viewer-stage.-stl",
      );
      return (
        el?.dataset.solids === "1" &&
        Number(el?.dataset.triangles ?? "0") >= 100 &&
        Number(el?.dataset.renderedFrames ?? "0") >= 1
      );
    });
    const stepBadge = await viewerPage
      .locator(".pane.-viewer .pane-status")
      .textContent();
    assert(
      stepBadge?.includes("STEP") &&
        stepBadge?.includes("1 solid") &&
        stepBadge?.includes("×30×"),
      `unexpected STEP badge: ${JSON.stringify(stepBadge)}`,
    );

    // 5c. Switch to nested agent HTML importing vendored Three.js + addons via importmap.
    await viewerPage.locator(".webterm-terminal").click();
    await viewerPage.keyboard.insertText(
      "rexweb view cad/scene/index.html --reuse --no-focus",
    );
    await viewerPage.keyboard.press("Enter");
    let threeProbe: Record<string, unknown> | null = null;
    for (let i = 0; i < 80; i++) {
      const f = viewerPage
        .frames()
        .find(
          (fr) =>
            fr.url().includes("/rex/viewer/") &&
            fr.url().includes("cad/scene/index.html"),
        );
      if (f) {
        const raw = await f
          .evaluate(() => document.body?.dataset?.threeProbe ?? "")
          .catch(() => "");
        if (raw) {
          threeProbe = JSON.parse(raw);
          break;
        }
      }
      await viewerPage.waitForTimeout(50);
    }
    assert(threeProbe, "agent HTML did not load vendored Three.js");
    assert.equal(threeProbe.rev, "188");
    assert.equal(
      threeProbe.singleton,
      true,
      "addons.js and three.module.js did not share singleton THREE instance",
    );
    assert.equal(threeProbe.verts, 3);
    assert.equal(threeProbe.orbit, true);

    // 6. Default trusted-url policy rejects external URLs from inside the sandboxed shell.
    await viewerPage.locator(".webterm-terminal").click();
    await viewerPage.keyboard.insertText(
      "rexweb view https://example.com --reuse || printf 'POLICY-DENIED\\n'",
    );
    await viewerPage.keyboard.press("Enter");
    await viewerPage.waitForTimeout(250);
    assert(
      (await viewerPage
        .locator(".pane.-viewer iframe.viewer-frame")
        .count()) === 1,
      "denied URL replaced existing viewer",
    );

    // 6b. Authenticated browser UI URL viewers keep same-origin URLs opaque and
    // grant cross-origin URLs allow-same-origin + allow="local-network-access".
    const lanApp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(cert), key: Bun.file(key) },
      fetch: () =>
        new Response(
          "<!doctype html><body><h1 id='lan-ok'>LAN App</h1></body>",
          {
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        ),
    });
    try {
      const openViewerURL = async (targetURL: string) => {
        await viewerPage.evaluate(async (url) => {
          const snap = await (await fetch("/rex/api/sessions")).json();
          const sid = snap.sessions[0].session_id;
          const iid = snap.instance_id;
          const vblock = document
            .querySelector<HTMLElement>(".pane.-viewer")
            ?.getAttribute("data-block");
          const res = await fetch("/rex/api/action", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              op: "open-viewer",
              session: sid,
              instance_id: iid,
              block: vblock,
              url,
              focus: false,
            }),
          });
          if (!res.ok) throw new Error(`open-viewer failed: ${res.status}`);
        }, targetURL);
      };

      await openViewerURL(`${origin}/rex/static/manifest.json`);
      await viewerPage.waitForFunction(() =>
        document
          .querySelector<HTMLIFrameElement>(".pane.-viewer iframe.viewer-frame")
          ?.src.endsWith("/rex/static/manifest.json"),
      );
      assert.equal(
        await viewerPage
          .locator(".pane.-viewer iframe.viewer-frame")
          .getAttribute("sandbox"),
        "allow-scripts allow-forms allow-downloads",
      );
      assert.equal(
        await viewerPage
          .locator(".pane.-viewer iframe.viewer-frame")
          .getAttribute("allow"),
        null,
        "same-origin URL viewer must not delegate local-network-access",
      );

      const crossOriginURL = `https://127.0.0.1:${lanApp.port}/`;
      await openViewerURL(crossOriginURL);
      await viewerPage.waitForFunction(
        (expected) =>
          document.querySelector<HTMLIFrameElement>(
            ".pane.-viewer iframe.viewer-frame",
          )?.src === expected,
        crossOriginURL,
      );
      assert.equal(
        await viewerPage
          .locator(".pane.-viewer iframe.viewer-frame")
          .getAttribute("sandbox"),
        "allow-scripts allow-forms allow-same-origin allow-popups allow-downloads",
      );
      assert.equal(
        await viewerPage
          .locator(".pane.-viewer iframe.viewer-frame")
          .getAttribute("allow"),
        "local-network-access",
      );
    } finally {
      await lanApp.stop(true);
    }

    // 6c. Agent-parameterized `rexweb files` starts at the shell's cwd (not workspace root),
    // applies --filter and --target, shows kind-specific pane icons (#icon-folder-tree, #icon-markdown, #icon-cube),
    // navigates up via Parent directory, and opens/reuses a sibling viewer block.
    await viewerPage.locator(".webterm-terminal").click();
    await viewerPage.keyboard.insertText(
      "(cd docs && rexweb files --reuse --target split --filter guide --no-focus)",
    );
    await viewerPage.keyboard.press("Enter");
    const treeBlockId = await viewerPage
      .locator(".pane.-viewer")
      .first()
      .getAttribute("data-block");
    assert(treeBlockId, "missing file browser block ID");

    await viewerPage.waitForFunction((tid) => {
      const paneEl = document.querySelector(`[data-block="${tid}"]`);
      const iconHref = paneEl
        ?.querySelector(".pane-title svg.icon > use")
        ?.getAttribute("href");
      const crumb =
        paneEl?.querySelector<HTMLButtonElement>(".pierre-tree-crumb");
      const visibleInputs = Array.from(
        paneEl?.querySelectorAll<HTMLInputElement>(
          ".viewer-stage.-tree input",
        ) ?? [],
      ).filter((el) => !el.closest("[hidden]") && !el.hidden);
      const searchInput = paneEl?.querySelector<HTMLInputElement>(
        ".pierre-tree-search",
      );
      const targetSelect = paneEl?.querySelector<HTMLSelectElement>(
        ".pierre-tree-target",
      );
      const host = paneEl?.querySelector(
        ".viewer-stage.-tree file-tree-container",
      );
      const hasContextTrigger = !!host?.shadowRoot?.querySelector(
        '[data-type="context-menu-trigger"]',
      );
      const hasContextSlot = !!host?.querySelector('[slot="context-menu"]');
      return (
        iconHref === "#icon-folder-tree" &&
        crumb?.dataset.path === "docs" &&
        visibleInputs.length === 1 &&
        visibleInputs[0] === searchInput &&
        searchInput?.value === "guide" &&
        targetSelect?.value === "split" &&
        !hasContextTrigger &&
        !hasContextSlot &&
        !!host?.shadowRoot?.querySelector(
          'button[data-type="item"][data-item-path="guide.md"]',
        )
      );
    }, treeBlockId);

    // Real pointer click on filter input keeps focus (no focus stealing) and updates filter live.
    await viewerPage
      .locator(`[data-block="${treeBlockId}"] .pierre-tree-clear`)
      .click();
    await viewerPage
      .locator(`[data-block="${treeBlockId}"] .pierre-tree-search`)
      .click();
    await viewerPage.keyboard.type("guide");
    const filterStayedFocused = await viewerPage.evaluate((tid) => {
      const search = document.querySelector<HTMLInputElement>(
        `[data-block="${tid}"] .pierre-tree-search`,
      );
      return document.activeElement === search && search?.value === "guide";
    }, treeBlockId);
    assert.equal(
      filterStayedFocused,
      true,
      "clicking and typing in file browser filter input lost focus",
    );

    // Click guide.md inside `docs` -> splits a sibling viewer block with #icon-markdown!
    await viewerPage.evaluate(() => {
      const host = document.querySelector(
        ".viewer-stage.-tree file-tree-container",
      )!;
      host
        .shadowRoot!.querySelector<HTMLButtonElement>(
          'button[data-type="item"][data-item-path="guide.md"]',
        )!
        .click();
    });

    await viewerPage.waitForFunction((tid) => {
      const panes = Array.from(document.querySelectorAll(".pane.-viewer"));
      if (panes.length !== 2) return false;
      const sibling = panes.find((p) => p.getAttribute("data-block") !== tid);
      const sibIcon = sibling
        ?.querySelector(".pane-title svg.icon > use")
        ?.getAttribute("href");
      const mdDoc = sibling?.querySelector(".markdown-document");
      const mermaidSvg = mdDoc?.querySelector('[data-markdown="mermaid"] svg');
      const codeSpan = mdDoc?.querySelector(
        '[data-markdown="code-block"] code [style]',
      );
      const img = mdDoc?.querySelector<HTMLImageElement>("img");
      return (
        sibIcon === "#icon-markdown" &&
        !!mermaidSvg &&
        !!codeSpan &&
        !!img &&
        img.naturalWidth === 32
      );
    }, treeBlockId);

    // Navigate up (`docs` -> `.`) via `[↑]`, then click the directory path pill to jump
    // into `docs` via real keyboard typing, then `[↑]` back to `.`.
    await viewerPage
      .locator(`[data-block="${treeBlockId}"] .pierre-tree-up`)
      .click();
    await viewerPage.waitForFunction(
      (tid) =>
        document.querySelector<HTMLButtonElement>(
          `[data-block="${tid}"] .pierre-tree-crumb`,
        )?.dataset.path === ".",
      treeBlockId,
    );

    await viewerPage
      .locator(`[data-block="${treeBlockId}"] .pierre-tree-crumb`)
      .click();
    const pathEditorFocused = await viewerPage.evaluate((tid) => {
      const input = document.querySelector<HTMLInputElement>(
        `[data-block="${tid}"] .pierre-tree-path`,
      );
      return (
        !!input &&
        !input.closest("[hidden]") &&
        document.activeElement === input
      );
    }, treeBlockId);
    assert.equal(
      pathEditorFocused,
      true,
      "clicking directory path pill did not focus inline path input",
    );
    await viewerPage.keyboard.type("docs");
    await viewerPage.keyboard.press("Enter");
    await viewerPage.waitForFunction(
      (tid) =>
        document.querySelector<HTMLButtonElement>(
          `[data-block="${tid}"] .pierre-tree-crumb`,
        )?.dataset.path === "docs",
      treeBlockId,
    );

    await viewerPage
      .locator(`[data-block="${treeBlockId}"] .pierre-tree-up`)
      .click();
    await viewerPage.waitForFunction((tid) => {
      const paneEl = document.querySelector(`[data-block="${tid}"]`);
      const crumb =
        paneEl?.querySelector<HTMLButtonElement>(".pierre-tree-crumb");
      const host = paneEl?.querySelector(
        ".viewer-stage.-tree file-tree-container",
      );
      return (
        crumb?.dataset.path === "." &&
        !crumb.hidden &&
        !!host?.shadowRoot?.querySelector(
          'button[data-type="item"][data-item-path="pin.step"]',
        )
      );
    }, treeBlockId);

    // Verify full theme compliance across File Tree, Markdown + Mermaid +
    // fenced code syntax, and standalone Code viewer across multiple themes
    // (`midnight`, `gruvbox-dark`, `monokai-pro`, `cappuccino`, and `solarized-light`).
    const themeAudit = await viewerPage.evaluate((tid) => {
      const setTheme = (themeId: string) => {
        const key = `rexweb:theme:${new URL(document.baseURI).pathname}`;
        localStorage.setItem(key, themeId);
        window.dispatchEvent(
          new StorageEvent("storage", {
            key,
            newValue: themeId,
          }),
        );
      };
      const sample = () => {
        const host = document.querySelector<HTMLElement>(
          `[data-block="${tid}"] file-tree-container`,
        )!;
        const shadow = host.shadowRoot!;
        const folderSvg = shadow.querySelector<SVGElement>(
          '[data-rex-kind="folder"] [data-item-section="icon"] svg',
        )!;
        const stepSvg = shadow.querySelector<SVGElement>(
          '[data-item-path="pin.step"] [data-item-section="icon"] svg',
        )!;
        const sibling = Array.from(
          document.querySelectorAll<HTMLElement>(".pane.-viewer"),
        ).find((p) => p.getAttribute("data-block") !== tid)!;
        const mdStage = sibling.querySelector<HTMLElement>(
          ".viewer-stage.-markdown",
        )!;
        const mdPre = sibling.querySelector<HTMLElement>(
          '[data-markdown="code-block"] pre',
        )!;
        const mdKeyword = Array.from(
          sibling.querySelectorAll<HTMLElement>(
            '[data-markdown="code-block"] code span',
          ),
        ).find((el) => el.textContent?.includes("export"))!;
        const mermaidRect = sibling.querySelector<SVGElement>(
          '[data-markdown="mermaid"] svg rect',
        )!;
        const hostStyle = getComputedStyle(host);
        const folderStyle = getComputedStyle(folderSvg);
        const stepStyle = getComputedStyle(stepSvg);
        return {
          bg: hostStyle.backgroundColor,
          folderFill: folderStyle.fill,
          folderStroke: folderStyle.stroke,
          stepFill: stepStyle.fill,
          stepStroke: stepStyle.stroke,
          mdBg: getComputedStyle(mdStage).backgroundColor,
          mdCodeBg: getComputedStyle(mdPre).backgroundColor,
          mdKeywordColor: getComputedStyle(mdKeyword).color,
          mermaidFill: getComputedStyle(mermaidRect).fill,
        };
      };
      setTheme("midnight");
      const midnight = sample();
      setTheme("gruvbox-dark");
      const gruvboxDark = sample();
      setTheme("monokai-pro");
      const monokai = sample();
      setTheme("cappuccino");
      const cappuccino = sample();
      setTheme("solarized-light");
      const solarizedLight = sample();
      return { midnight, gruvboxDark, monokai, cappuccino, solarizedLight };
    }, treeBlockId);
    assert.equal(themeAudit.midnight.folderFill, "none");
    assert.equal(themeAudit.midnight.stepFill, "none");
    assert.equal(themeAudit.gruvboxDark.folderFill, "none");
    assert.equal(themeAudit.solarizedLight.folderFill, "none");
    assert.equal(themeAudit.solarizedLight.stepFill, "none");
    assert.notEqual(
      themeAudit.midnight.bg,
      themeAudit.solarizedLight.bg,
      "file tree background did not update across themes",
    );
    assert.notEqual(
      themeAudit.midnight.folderStroke,
      themeAudit.solarizedLight.folderStroke,
      "folder outline stroke did not update across themes",
    );
    assert.notEqual(
      themeAudit.midnight.stepStroke,
      themeAudit.solarizedLight.stepStroke,
      "CAD file outline stroke did not update across themes",
    );
    assert.notEqual(
      themeAudit.solarizedLight.folderStroke,
      themeAudit.solarizedLight.stepStroke,
      "folder and CAD icons did not resolve distinct theme tokens",
    );
    // Markdown surface, code-block surface, Mermaid node fill, and syntax keyword colours
    // must track EVERY theme (not merely binary dark vs light).
    assert.equal(
      new Set([
        themeAudit.midnight.mdBg,
        themeAudit.gruvboxDark.mdBg,
        themeAudit.monokai.mdBg,
        themeAudit.cappuccino.mdBg,
        themeAudit.solarizedLight.mdBg,
      ]).size,
      5,
      "Markdown stage background did not follow all 5 themes",
    );
    assert.equal(
      new Set([
        themeAudit.midnight.mdCodeBg,
        themeAudit.gruvboxDark.mdCodeBg,
        themeAudit.monokai.mdCodeBg,
        themeAudit.cappuccino.mdCodeBg,
        themeAudit.solarizedLight.mdCodeBg,
      ]).size,
      5,
      "Markdown fenced code surface did not follow all 5 themes",
    );
    assert.equal(
      new Set([
        themeAudit.midnight.mdKeywordColor,
        themeAudit.gruvboxDark.mdKeywordColor,
        themeAudit.monokai.mdKeywordColor,
        themeAudit.cappuccino.mdKeywordColor,
        themeAudit.solarizedLight.mdKeywordColor,
      ]).size,
      5,
      "Markdown fenced code syntax keywords did not follow all 5 themes",
    );
    assert.equal(
      new Set([
        themeAudit.midnight.mermaidFill,
        themeAudit.gruvboxDark.mermaidFill,
        themeAudit.monokai.mermaidFill,
        themeAudit.cappuccino.mermaidFill,
        themeAudit.solarizedLight.mermaidFill,
      ]).size,
      5,
      "Mermaid node surface fill did not follow all 5 themes",
    );

    const targetOptionTexts = await viewerPage.evaluate(
      (tid) =>
        Array.from(
          document.querySelectorAll<HTMLOptionElement>(
            `[data-block="${tid}"] .pierre-tree-target option`,
          ),
        ).map((o) => o.textContent ?? ""),
      treeBlockId,
    );
    assert.deepEqual(
      targetOptionTexts,
      ["→ guide.md", "New split", "New tab"],
      "target dropdown should list the single sibling pane once without duplicate Open in:/Pane: entries",
    );
    await viewerPage
      .locator(`[data-block="${treeBlockId}"] .pierre-tree-target`)
      .selectOption("auto");

    // Open a source code file (`site/assets/app.js`) into the sibling viewer and verify
    // standalone syntax colours + surface follow the active theme.
    await viewerPage.locator(".webterm-terminal").click();
    await viewerPage.keyboard.insertText(
      "rexweb view site/assets/app.js --reuse --no-focus",
    );
    await viewerPage.keyboard.press("Enter");
    await viewerPage.waitForFunction((tid) => {
      const sibling = Array.from(
        document.querySelectorAll(".pane.-viewer"),
      ).find((p) => p.getAttribute("data-block") !== tid);
      const sibIcon = sibling
        ?.querySelector(".pane-title svg.icon > use")
        ?.getAttribute("href");
      return (
        sibIcon === "#icon-code" &&
        !!sibling?.querySelector(".pierre-code-body span[style]")
      );
    }, treeBlockId);
    const codeThemeAudit = await viewerPage.evaluate((tid) => {
      const setTheme = (themeId: string) => {
        const key = `rexweb:theme:${new URL(document.baseURI).pathname}`;
        localStorage.setItem(key, themeId);
        window.dispatchEvent(
          new StorageEvent("storage", { key, newValue: themeId }),
        );
      };
      const sample = () => {
        const sibling = Array.from(
          document.querySelectorAll<HTMLElement>(".pane.-viewer"),
        ).find((p) => p.getAttribute("data-block") !== tid)!;
        const surface = sibling.querySelector<HTMLElement>(
          ".pierre-code-surface",
        )!;
        const kw = Array.from(
          sibling.querySelectorAll<HTMLElement>(".pierre-code-body span"),
        ).find((el) => el.textContent?.includes("const"))!;
        return {
          bg: getComputedStyle(surface).backgroundColor,
          kwColor: getComputedStyle(kw).color,
        };
      };
      setTheme("midnight");
      const midnight = sample();
      setTheme("gruvbox-dark");
      const gruvboxDark = sample();
      setTheme("monokai-pro");
      const monokai = sample();
      setTheme("solarized-light");
      const solarized = sample();
      return { midnight, gruvboxDark, monokai, solarized };
    }, treeBlockId);
    assert.equal(
      new Set([
        codeThemeAudit.midnight.bg,
        codeThemeAudit.gruvboxDark.bg,
        codeThemeAudit.monokai.bg,
        codeThemeAudit.solarized.bg,
      ]).size,
      4,
      "standalone code viewer surface did not follow themes",
    );
    assert.equal(
      new Set([
        codeThemeAudit.midnight.kwColor,
        codeThemeAudit.gruvboxDark.kwColor,
        codeThemeAudit.monokai.kwColor,
        codeThemeAudit.solarized.kwColor,
      ]).size,
      4,
      "standalone code viewer syntax keywords did not follow themes",
    );
    await viewerPage.evaluate(() => {
      const host = document.querySelector(
        ".viewer-stage.-tree file-tree-container",
      )!;
      host
        .shadowRoot!.querySelector<HTMLButtonElement>(
          'button[data-type="item"][data-item-path="pin.step"]',
        )!
        .click();
    });
    await viewerPage.waitForFunction((tid) => {
      const panes = Array.from(document.querySelectorAll(".pane.-viewer"));
      const sibling = panes.find((p) => p.getAttribute("data-block") !== tid);
      const sibIcon = sibling
        ?.querySelector(".pane-title svg.icon > use")
        ?.getAttribute("href");
      const stage = sibling?.querySelector<HTMLElement>(".viewer-stage.-stl");
      return (
        panes.length === 2 &&
        sibIcon === "#icon-cube" &&
        stage?.dataset.solids === "1" &&
        Number(stage.dataset.renderedFrames ?? "0") >= 1
      );
    }, treeBlockId);

    // Close the sibling preview pane so only the original viewer block remains for step 7.
    const siblingCloseBtn = viewerPage.locator(
      `.pane.-viewer:not([data-block="${treeBlockId}"]) [aria-label="Close pane"]`,
    );
    await siblingCloseBtn.click();
    await viewerPage.locator("#action-submit").click();
    await viewerPage.waitForFunction(
      () => document.querySelectorAll(".pane.-viewer").length === 1,
    );

    // 7. Closing the viewer pane revokes its capability URL immediately (404).
    await viewerPage.locator('.pane.-viewer [aria-label="Close pane"]').click();
    assert.equal(
      await viewerPage.locator("#action-suggestions").isHidden(),
      true,
      "close-pane confirmation dialog unexpectedly showed directory suggestions",
    );
    await viewerPage.locator("#action-submit").click();
    await viewerPage.waitForFunction(
      () => document.querySelectorAll(".pane.-viewer").length === 0,
    );
    const afterClose = await fetch(videoSrc, {
      tls: { rejectUnauthorized: false },
    });
    assert.equal(
      afterClose.status,
      404,
      "closed viewer capability URL remained accessible",
    );

    // 7b. Opening a file browser from the Command Palette quick action provides
    // live directory typeahead find, Tab drill-down, keyboard selection, and Enter open.
    await viewerPage.locator("#command-palette").click();
    await viewerPage
      .locator("#chooser .chooser-item")
      .filter({ hasText: "Open file browser…" })
      .click();
    await viewerPage.locator("#action-dialog[open]").waitFor();
    assert.equal(
      await viewerPage.locator("#action-name").getAttribute("role"),
      "combobox",
    );
    await viewerPage.waitForFunction(() => {
      const items = Array.from(
        document.querySelectorAll<HTMLElement>(
          "#action-suggestions:not([hidden]) .path-suggestion",
        ),
      ).map((el) => el.dataset.path);
      return (
        items.includes(".") &&
        items.includes("cad/scene") &&
        items.includes("site/assets") &&
        !items.some((p) => p?.startsWith(".home") || p?.startsWith(".tmp"))
      );
    });

    // Typeahead find matches nested subdirectories ("scene" -> "cad/scene") with <mark> highlight.
    await viewerPage.locator("#action-name").fill("scene");
    await viewerPage.waitForFunction(() => {
      const first = document.querySelector<HTMLElement>(
        '#action-suggestions .path-suggestion[aria-selected="true"]',
      );
      const mark = first?.querySelector("mark")?.textContent;
      return first?.dataset.path === "cad/scene" && mark === "scene";
    });

    // Tab drills into a parent directory ("si" -> Tab -> "site/") and ArrowDown selects "site/assets".
    await viewerPage.locator("#action-name").fill("si");
    await viewerPage.waitForFunction(() => {
      const first = document.querySelector<HTMLElement>(
        '#action-suggestions .path-suggestion[aria-selected="true"]',
      );
      return first?.dataset.path === "site";
    });
    await viewerPage.keyboard.press("Tab");
    assert.equal(
      await viewerPage.locator("#action-name").inputValue(),
      "site/",
    );
    await viewerPage.waitForFunction(() => {
      const list = document.querySelector("#action-suggestions");
      if (!list || list.hasAttribute("aria-busy")) return false;
      const items = Array.from(
        list.querySelectorAll<HTMLElement>(".path-suggestion"),
      ).map((el) => el.dataset.path);
      return items[0] === "site" && items[1] === "site/assets";
    });
    await viewerPage.keyboard.press("ArrowDown");
    assert.equal(
      await viewerPage
        .locator('#action-suggestions .path-suggestion[aria-selected="true"]')
        .getAttribute("data-path"),
      "site/assets",
    );
    await viewerPage.keyboard.press("Enter");

    await viewerPage.waitForFunction(() => {
      const paneEl = document.querySelector(".pane.-viewer");
      const crumb =
        paneEl?.querySelector<HTMLButtonElement>(".pierre-tree-crumb");
      const host = paneEl?.querySelector(
        ".viewer-stage.-tree file-tree-container",
      );
      return (
        crumb?.dataset.path === "site/assets" &&
        !!host?.shadowRoot?.querySelector(
          'button[data-type="item"][data-item-path="shape.svg"]',
        )
      );
    });
    await viewerPage.locator('.pane.-viewer [aria-label="Close pane"]').click();
    await viewerPage.locator("#action-submit").click();
    await viewerPage.waitForFunction(
      () => document.querySelectorAll(".pane.-viewer").length === 0,
    );

    // 8. Switching back to a tab with >200 KiB of scrollback suspends rendering
    // during replay so intermediate history chunks never scroll past on canvas.
    await viewerPage.locator(".webterm-terminal").click();
    await viewerPage.keyboard.insertText(
      "seq 1 6000 | awk '{printf \"HIST-LINE-%06d-padding-text-to-fill-replay-buffer\\n\", $1}'; printf '\\033]0;REPLAY-DONE\\007'",
    );
    await viewerPage.keyboard.press("Enter");
    await viewerPage.waitForFunction(
      () =>
        document.querySelector(".pane-label")?.textContent === "REPLAY-DONE",
    );
    await viewerPage
      .getByRole("button", { name: "New tab", exact: true })
      .click();
    await viewerPage.waitForFunction(
      () => document.querySelectorAll(".window-tab").length === 2,
    );
    await viewerPage.locator(".webterm-terminal.-connected").waitFor();

    await viewerPage.evaluate(() => {
      let nonBlankDrawsBeforeReady = 0;
      let visibleDrawsBeforeReady = 0;
      const origFillText = CanvasRenderingContext2D.prototype.fillText;
      CanvasRenderingContext2D.prototype.fillText = function (...args) {
        const term = (this.canvas as HTMLCanvasElement)?.closest(
          ".webterm-terminal",
        );
        if (term && !term.classList.contains("-connected")) {
          if (String(args[0]).trim() !== "") nonBlankDrawsBeforeReady++;
          if (!term.classList.contains("-replaying")) visibleDrawsBeforeReady++;
        }
        return origFillText.apply(this, args);
      };
      (window as unknown as Record<string, unknown>).__checkReplayDraws =
        () => {
          CanvasRenderingContext2D.prototype.fillText = origFillText;
          return { nonBlankDrawsBeforeReady, visibleDrawsBeforeReady };
        };
    });
    await viewerPage.locator(".window-tab").first().click();
    await viewerPage
      .locator('.window-tab[aria-current="true"]')
      .filter({ hasText: "Group 1" })
      .waitFor();
    await viewerPage.locator(".webterm-terminal.-connected").waitFor();
    const replayDrawInfo = await viewerPage.evaluate(() =>
      (
        window as unknown as {
          __checkReplayDraws: () => {
            nonBlankDrawsBeforeReady: number;
            visibleDrawsBeforeReady: number;
          };
        }
      ).__checkReplayDraws(),
    );
    assert.equal(
      replayDrawInfo.nonBlankDrawsBeforeReady,
      0,
      `terminal rendered ${replayDrawInfo.nonBlankDrawsBeforeReady} historical text draws during stream replay before ready`,
    );
    assert.equal(
      replayDrawInfo.visibleDrawsBeforeReady,
      0,
      `terminal rendered ${replayDrawInfo.visibleDrawsBeforeReady} visible draws before ready`,
    );

    // 9. Returning to a browser tab after >45s idle on a standard terminal must
    // NOT drop the healthy WebSocket or replay history, and must synchronously
    // restore a discarded/reset 2D canvas backing surface.
    const socketsBeforeHide = terminalSocketOpens;
    const wakeRepaint = await viewerPage.evaluate(() => {
      const term = document.querySelector<HTMLElement>(
        ".webterm-terminal.-connected",
      )!;
      const canvas = term.querySelector("canvas")!;
      const ctx = canvas.getContext("2d")!;
      const realNow = Date.now;

      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));

      // Simulate browser GPU 2D backing-store discard + context state reset + 120s idle sleep.
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      Date.now = () => realNow() + 120_000;
      try {
        Reflect.deleteProperty(document, "hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      } finally {
        Date.now = realNow;
      }

      const stayedConnected = term.classList.contains("-connected");
      const data = ctx.getImageData(
        0,
        0,
        Math.min(canvas.width, 320),
        Math.min(canvas.height, 240),
      ).data;
      const r0 = data[0],
        g0 = data[1],
        b0 = data[2],
        a0 = data[3];
      let hasDistinctGlyphPixels = false;
      for (let i = 4; i < data.length; i += 4) {
        if (
          data[i] !== r0 ||
          data[i + 1] !== g0 ||
          data[i + 2] !== b0 ||
          data[i + 3] !== a0
        ) {
          hasDistinctGlyphPixels = true;
          break;
        }
      }
      return { stayedConnected, alpha: a0, hasDistinctGlyphPixels };
    });
    assert.equal(
      terminalSocketOpens,
      socketsBeforeHide,
      "standard terminal dropped its WebSocket and replayed on >45s tab return",
    );
    assert.equal(
      wakeRepaint.stayedConnected,
      true,
      "standard terminal lost -connected class on tab return",
    );
    assert.equal(
      wakeRepaint.alpha,
      255,
      "standard terminal canvas remained transparent after backing-store wipe",
    );
    assert.equal(
      wakeRepaint.hasDistinctGlyphPixels,
      true,
      "standard terminal did not repaint glyphs after backing-store wipe",
    );

    assert.equal(errors.length, 0, "viewer page errors: " + errors.join("\n"));
    await cookieOnly.close();
    console.log(
      `${engine.name()}: Viewer block passed: sandboxed CLI open/reuse, opaque HTML+subresources, STL 3D + vendored Three.js, live reload, SVG zoom, PDF, 206 Range video, policy denial, and token revocation.`,
    );
  } finally {
    await browser?.close();
    server.kill();
    await server.exited;
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const name =
    (process.env.VIEWER_BROWSER as "chromium" | "webkit" | "firefox") ||
    "chromium";
  const engine = ({ chromium, webkit, firefox } as const)[name];
  if (!engine) throw new Error(`Unknown VIEWER_BROWSER: ${name}`);
  await checkViewerPanes(engine);
}
