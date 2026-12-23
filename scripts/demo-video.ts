// Records the 0.7.0 workspace walkthrough through Chromium's screencast.
// Usage: bun scripts/demo-video.ts ORIGIN WORKSPACE_TMP FRAMES_DIR [WIDTHxHEIGHT]
// Run scripts/demo-video.sh instead; it starts a disposable server and encodes MP4 + GIF.
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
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

const VIEWER_FLAVOR = "io.github.rcarmo.rexweb.viewer.view";

// Valid RGBA PNG sparkline for inline Kitty graphics (`a=T,f=100`) in the live shell.
function sparklinePng(width = 256, height = 44): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++)
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, "ascii");
    Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };

  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const u = x / (width - 1);
      const wave =
        height *
        (0.56 -
          0.26 * Math.sin(u * Math.PI * 3.6) -
          0.11 * Math.cos(u * Math.PI * 8.2));
      const d = Math.abs(y - wave);
      let r = 22,
        g = 30,
        b = 44,
        a = 235;
      if (y > wave) {
        const fill = Math.max(0, 1 - (y - wave) / (height * 0.75)) * 0.42;
        r = Math.round(r + (72 - r) * fill);
        g = Math.round(g + (168 - g) * fill);
        b = Math.round(b + (248 - b) * fill);
      }
      if (d < 2.2) {
        const k = Math.max(0, 1 - d / 2.2);
        const cr = Math.round(88 + 90 * u);
        const cg = Math.round(196 - 30 * u);
        const cb = 255;
        r = Math.round(r + (cr - r) * k);
        g = Math.round(g + (cg - g) * k);
        b = Math.round(b + (cb - b) * k);
        a = 255;
      }
      if (x === 0 || x === width - 1 || y === 0 || y === height - 1) {
        r = 52;
        g = 68;
        b = 92;
      }
      const p = row + 1 + x * 4;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
      raw[p + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

function kittyApcPng(png: Buffer, cols = 28, rows = 3): string {
  const b64 = png.toString("base64");
  const chunkSize = 2048;
  let out = "";
  for (let off = 0; off < b64.length; off += chunkSize) {
    const slice = b64.slice(off, off + chunkSize);
    const more = off + chunkSize < b64.length ? 1 : 0;
    const head =
      off === 0
        ? `a=T,f=100,q=2,i=7,c=${cols},r=${rows},m=${more}`
        : `m=${more}`;
    out += `\x1b_G${head};${slice}\x1b\\`;
  }
  return out;
}
// Multi-solid coloured ISO 10303-21 STEP B-Rep flanged coupling (8 solids with analytical cylindrical/planar surfaces).
function assemblyStep(): string {
  const parts: {
    name: string;
    x: number;
    y: number;
    z0: number;
    z1: number;
    r: number;
    rgb: [number, number, number];
  }[] = [
    {
      name: "BaseFlange",
      x: 0,
      y: 0,
      z0: 0,
      z1: 7,
      r: 30,
      rgb: [0.24, 0.56, 0.88],
    },
    {
      name: "MainShaft",
      x: 0,
      y: 0,
      z0: 7,
      z1: 38,
      r: 10,
      rgb: [0.84, 0.87, 0.92],
    },
    {
      name: "BrassCollar",
      x: 0,
      y: 0,
      z0: 15,
      z1: 25,
      r: 17,
      rgb: [0.92, 0.72, 0.25],
    },
    {
      name: "TopCap",
      x: 0,
      y: 0,
      z0: 38,
      z1: 44,
      r: 14,
      rgb: [0.92, 0.39, 0.36],
    },
  ];
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2 + Math.PI / 4;
    parts.push({
      name: `Lug${i + 1}`,
      x: Number((Math.cos(a) * 21).toFixed(4)),
      y: Number((Math.sin(a) * 21).toFixed(4)),
      z0: 7,
      z1: 14,
      r: 4.5,
      rgb: [0.28, 0.78, 0.56],
    });
  }
  let id = 20;
  const lines = [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('Flanged Coupling Assembly'),'2;1');",
    "FILE_NAME('assembly.step','2026-12-23T00:00:00',(''),(''),'rexweb','rexweb','');",
    "FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));",
    "ENDSEC;",
    "DATA;",
    "#1 = APPLICATION_CONTEXT('automotive design');",
    "#2 = APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,#1);",
    "#3 = PRODUCT_CONTEXT('',#1,'mechanical');",
    "#4 = PRODUCT('Coupling','Coupling','',(#3));",
    "#5 = PRODUCT_DEFINITION_FORMATION('','',#4);",
    "#6 = PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');",
    "#7 = PRODUCT_DEFINITION('design','',#5,#6);",
    "#8 = PRODUCT_DEFINITION_SHAPE('','',#7);",
    "#9 = ( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) );",
    "#10 = ( NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.) );",
    "#11 = ( NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT() );",
    "#12 = UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-05),#9,'distance_accuracy_value','');",
    "#13 = ( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#12)) GLOBAL_UNIT_ASSIGNED_CONTEXT((#9,#10,#11)) REPRESENTATION_CONTEXT('','3D') );",
    "#14 = DIRECTION('',(0.,0.,1.));",
    "#15 = DIRECTION('',(1.,0.,0.));",
  ];
  const solids: number[] = [];
  for (const p of parts) {
    const c0 = id++,
      c1 = id++,
      p0 = id++,
      p1 = id++,
      ax0 = id++,
      ax1 = id++;
    const v0 = id++,
      v1 = id++,
      cir0 = id++,
      cir1 = id++,
      ln = id++,
      vec = id++;
    const ec0 = id++,
      ec1 = id++,
      ec2 = id++;
    const oe0 = id++,
      oe1 = id++,
      oe2 = id++,
      oe3 = id++,
      oe4 = id++,
      oe5 = id++;
    const el0 = id++,
      el1 = id++,
      el2 = id++;
    const fb0 = id++,
      fb1 = id++,
      fb2 = id++;
    const pl0 = id++,
      pl1 = id++,
      cyl = id++;
    const af0 = id++,
      af1 = id++,
      af2 = id++;
    const sh = id++,
      brep = id++;
    const col = id++,
      fac = id++,
      fas = id++,
      sss = id++,
      ssu = id++,
      psa = id++,
      si = id++;
    solids.push(brep);
    const xr = Number((p.x + p.r).toFixed(4));
    lines.push(
      `#${c0} = CARTESIAN_POINT('',(${p.x},${p.y},${p.z0}.));`,
      `#${c1} = CARTESIAN_POINT('',(${p.x},${p.y},${p.z1}.));`,
      `#${p0} = CARTESIAN_POINT('',(${xr},${p.y},${p.z0}.));`,
      `#${p1} = CARTESIAN_POINT('',(${xr},${p.y},${p.z1}.));`,
      `#${ax0} = AXIS2_PLACEMENT_3D('',#${c0},#14,#15);`,
      `#${ax1} = AXIS2_PLACEMENT_3D('',#${c1},#14,#15);`,
      `#${v0} = VERTEX_POINT('',#${p0});`,
      `#${v1} = VERTEX_POINT('',#${p1});`,
      `#${cir0} = CIRCLE('',#${ax0},${p.r});`,
      `#${cir1} = CIRCLE('',#${ax1},${p.r});`,
      `#${vec} = VECTOR('',#14,1.);`,
      `#${ln} = LINE('',#${p0},#${vec});`,
      `#${ec0} = EDGE_CURVE('',#${v0},#${v0},#${cir0},.T.);`,
      `#${ec1} = EDGE_CURVE('',#${v1},#${v1},#${cir1},.T.);`,
      `#${ec2} = EDGE_CURVE('',#${v0},#${v1},#${ln},.T.);`,
      `#${oe0} = ORIENTED_EDGE('',*,*,#${ec0},.T.);`,
      `#${oe1} = ORIENTED_EDGE('',*,*,#${ec1},.T.);`,
      `#${oe2} = ORIENTED_EDGE('',*,*,#${ec0},.F.);`,
      `#${oe3} = ORIENTED_EDGE('',*,*,#${ec2},.T.);`,
      `#${oe4} = ORIENTED_EDGE('',*,*,#${ec1},.T.);`,
      `#${oe5} = ORIENTED_EDGE('',*,*,#${ec2},.F.);`,
      `#${el0} = EDGE_LOOP('',(#${oe0}));`,
      `#${el1} = EDGE_LOOP('',(#${oe1}));`,
      `#${el2} = EDGE_LOOP('',(#${oe2},#${oe3},#${oe4},#${oe5}));`,
      `#${fb0} = FACE_OUTER_BOUND('',#${el0},.T.);`,
      `#${fb1} = FACE_OUTER_BOUND('',#${el1},.T.);`,
      `#${fb2} = FACE_OUTER_BOUND('',#${el2},.T.);`,
      `#${pl0} = PLANE('',#${ax0});`,
      `#${pl1} = PLANE('',#${ax1});`,
      `#${cyl} = CYLINDRICAL_SURFACE('',#${ax0},${p.r});`,
      `#${af0} = ADVANCED_FACE('',(#${fb0}),#${pl0},.F.);`,
      `#${af1} = ADVANCED_FACE('',(#${fb1}),#${pl1},.T.);`,
      `#${af2} = ADVANCED_FACE('',(#${fb2}),#${cyl},.T.);`,
      `#${sh} = CLOSED_SHELL('',(#${af0},#${af1},#${af2}));`,
      `#${brep} = MANIFOLD_SOLID_BREP('${p.name}',#${sh});`,
      `#${col} = COLOUR_RGB('${p.name}',${p.rgb[0]},${p.rgb[1]},${p.rgb[2]});`,
      `#${fac} = FILL_AREA_STYLE_COLOUR('',#${col});`,
      `#${fas} = FILL_AREA_STYLE('',(#${fac}));`,
      `#${sss} = SURFACE_SIDE_STYLE('',(#${fas}));`,
      `#${ssu} = SURFACE_STYLE_USAGE(.BOTH.,#${sss});`,
      `#${psa} = PRESENTATION_STYLE_ASSIGNMENT((#${ssu}));`,
      `#${si} = STYLED_ITEM('',(#${psa}),#${brep});`,
    );
  }
  const rep = id++,
    sdr = id++;
  lines.push(
    `#${rep} = ADVANCED_BREP_SHAPE_REPRESENTATION('',(${solids.map((s) => `#${s}`).join(",")}),#13);`,
    `#${sdr} = SHAPE_DEFINITION_REPRESENTATION(#8,#${rep});`,
    "ENDSEC;",
    "END-ISO-10303-21;",
  );
  return lines.join("\n");
}

// Binary STL of a 24-tooth spur gear with a bore.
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
    const t = (i % steps) / steps;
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

// Agent-style HTML page using the Three.js build that rexweb serves under /_vendor/three/.
const sceneHtml = (color: string, label: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Three.js scene</title>
<script type="importmap">{"imports":{"three":"../_vendor/three/three.module.js","three/addons":"../_vendor/three/addons.js"}}</script>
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
renderer.setAnimationLoop((t) => { knot.rotation.set(t / 2200, t / 1500, 0); controls.update(); renderer.render(scene, camera); });
</script></body></html>
`;

const architectureMd = [
  "# Workspace Viewers",
  "",
  "Browse with `rexweb files` or preview CAD ($\\tau = I\\alpha$), docs and code:",
  "",
  "```mermaid",
  "flowchart LR",
  "  Shell[Shell & Agents] -->|rexweb files| Tree[File Tree]",
  "  Tree --> CAD[STEP & STL 3D]",
  "  Tree --> Docs[Markdown & Code]",
  "```",
  "",
  "```ts",
  "export async function openPart(path: string): Promise<boolean> {",
  '  const res = await fetch("/api/action", { method: "POST" });',
  "  return res.ok;",
  "}",
  "```",
  "",
].join("\n");

const serverGo = [
  "package main",
  "",
  "import (",
  '\t"log"',
  '\t"net/http"',
  ")",
  "",
  "func main() {",
  "\tmux := http.NewServeMux()",
  '\tmux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {',
  "\t\tw.WriteHeader(http.StatusOK)",
  "\t})",
  '\tlog.Fatal(http.ListenAndServe("127.0.0.1:8080", mux))',
  "}",
  "",
].join("\n");

await mkdir(join(work, "cad"), { recursive: true });
await mkdir(join(work, "docs"), { recursive: true });
await mkdir(join(work, "src"), { recursive: true });
await mkdir(join(work, "web"), { recursive: true });
await mkdir(workTmp, { recursive: true });
await writeFile(join(work, "cad", "assembly.step"), assemblyStep());
await writeFile(join(work, "cad", "gear.stl"), gearStl());
await writeFile(join(work, "docs", "architecture.md"), architectureMd);
await writeFile(join(work, "src", "server.go"), serverGo);
await writeFile(
  join(work, "web", "scene.html"),
  sceneHtml("#7c6cf0", "Agent-written Three.js scene"),
);
await writeFile(join(workTmp, "spark.apc"), kittyApcPng(sparklinePng(), 28, 3));

async function action(payload: object) {
  const r = await fetch(origin + "/api/action", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert(r.ok, await r.clone().text());
  return r.json();
}

// Demo overlay: captions, a visible pointer, click rings and title/outro cards.
const overlay = (k: number) => {
  if (window !== window.top) return;
  const css = `
  #demo-cursor{position:fixed;z-index:99999;left:0;top:0;width:26px;height:26px;pointer-events:none;transform:translate(-3px,-2px);transition:opacity .2s}
  #demo-ring{position:fixed;z-index:99998;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;border:3px solid #a99bff;opacity:0;pointer-events:none}
  #demo-ring.on{animation:demo-ring .45s ease-out}
  @keyframes demo-ring{from{opacity:.9;transform:scale(.4)}to{opacity:0;transform:scale(1.4)}}
  #demo-caption{position:fixed;z-index:99997;left:50%;bottom:38px;transform:translateX(-50%);max-width:1320px;padding:16px 28px;border-radius:16px;
    background:rgba(18,21,32,.92);color:#f3f0ff;font:600 29px/1.25 system-ui,sans-serif;text-align:center;box-shadow:0 12px 40px #0008;pointer-events:none;
    border:1px solid #58a6ff88;opacity:0;transition:opacity .32s}
  #demo-caption small{display:block;margin-top:6px;font:400 21px/1.35 system-ui,sans-serif;color:#c9d8f4}
  #demo-caption kbd{display:inline-block;margin:0 3px;padding:1px 9px;border-radius:7px;background:#243148;border:1px solid #58a6ff99;font:600 20px system-ui}
  #demo-caption.on{opacity:1}
  #demo-caption.right{left:auto;right:38px;transform:none;max-width:780px}
  #demo-caption.top{top:30px;bottom:auto}
  #demo-card{position:fixed;inset:0;z-index:99996;display:grid;place-content:center;justify-items:center;gap:16px;background:radial-gradient(circle at 50% 38%,#1d2b44,#0d1117);
    color:#e6edf3;font:400 26px/1.4 system-ui,sans-serif;text-align:center;opacity:0;pointer-events:none;transition:opacity .45s}
  #demo-card.on{opacity:1}
  #demo-card.on~#demo-cursor,#demo-card.on~#demo-ring{opacity:0!important}
  #demo-card img{width:142px;height:142px;border-radius:32px;box-shadow:0 12px 40px #0009}
  #demo-card h1{margin:4px 0 0;font:700 62px system-ui,sans-serif;letter-spacing:-.02em}
  #demo-card h1 span{font-weight:500;color:#58a6ff;font-size:.68em;margin-left:8px}
  #demo-card p{margin:0;color:#9fb1c9}
  #demo-card code{display:block;margin:2px 0;font:500 23px ui-monospace,monospace;color:#d2e4ff}`.replace(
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
      '<svg viewBox="0 0 24 24" width="26" height="26"><path d="M3 2l7 19 2.6-7.6L20 11z" fill="#fff" stroke="#0d1117" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    const ring = document.createElement("div");
    ring.id = "demo-ring";
    const caption = document.createElement("div");
    caption.id = "demo-caption";
    const card = document.createElement("div");
    card.id = "demo-card";
    // Overlay lives outside <body> so camera transforms on the app leave it fixed.
    document.documentElement.append(card, caption, ring, cursor);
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
    Object.assign(window, {
      __demo: {
        caption(text: string, sub = "", pos = "bottom") {
          caption.innerHTML = text + (sub ? `<small>${sub}</small>` : "");
          caption.classList.toggle("on", !!text);
          caption.classList.toggle("right", pos === "right");
          caption.classList.toggle("top", pos === "top");
        },
        card(html: string) {
          card.innerHTML = html;
          card.classList.toggle("on", !!html);
        },
      },
    });
  });
};

async function caption(
  page: Page,
  text: string,
  sub = "",
  pos: "bottom" | "top" | "right" = "bottom",
) {
  await page.evaluate(([t, s, p]) => (window as any).__demo.caption(t, s, p), [
    text,
    sub,
    pos,
  ] as const);
}

// Camera: eases a CSS transform on <body> to frame pane details. The capture
// runs at 2x device pixels, so zoomed text and terminal canvases stay sharp.
// A shot is a locator or [locator, fx0, fy0, fx1, fy1] for part of its box.
type Shot = Locator | [Locator, number, number, number, number];
let cam = { s: 1, x: 0, y: 0 };
async function camera(
  page: Page,
  shots: Shot[] | null,
  { max = 1.9, pad = 14, ms = 900, wait = true, name = "" } = {},
) {
  let next = { s: 1, x: 0, y: 0 };
  if (shots?.length) {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const shot of shots) {
      const [loc, fx0, fy0, fx1, fy1] = Array.isArray(shot)
        ? shot
        : ([shot, 0, 0, 1, 1] as const);
      const b = await loc.boundingBox();
      assert(b, "missing camera target");
      const [bx, by] = [(b.x - cam.x) / cam.s, (b.y - cam.y) / cam.s];
      const [bw, bh] = [b.width / cam.s, b.height / cam.s];
      x0 = Math.min(x0, bx + bw * fx0);
      y0 = Math.min(y0, by + bh * fy0);
      x1 = Math.max(x1, bx + bw * fx1);
      y1 = Math.max(y1, by + bh * fy1);
    }
    [x0, y0, x1, y1] = [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
    const s = Math.max(1, Math.min(max, W / (x1 - x0), H / (y1 - y0)));
    const clamp = (v: number, lo: number) => Math.min(0, Math.max(lo, v));
    next = {
      s,
      x: clamp(W / 2 - (s * (x0 + x1)) / 2, W - s * W),
      y: clamp(H / 2 - (s * (y0 + y1)) / 2, H - s * H),
    };
  }
  if (name) mark(`cam-${name}`);
  await page.evaluate(
    ([c, ms]) => {
      const b = document.body;
      b.style.transformOrigin = "0 0";
      b.style.transition = `transform ${ms}ms cubic-bezier(.65,0,.35,1)`;
      b.style.transform = `translate(${c.x}px,${c.y}px) scale(${c.s})`;
      if (c.s === 1)
        setTimeout(() => {
          if (b.style.transform.includes("scale(1)")) {
            b.style.transition = "";
            b.style.transform = "";
          }
        }, ms + 30);
    },
    [next, ms] as const,
  );
  cam = next;
  if (wait) await sleep(ms + 60);
}

let mouse = { x: W / 2, y: H / 2 };
async function moveTo(page: Page, x: number, y: number, steps = 26) {
  const from = { ...mouse };
  for (let i = 1; i <= steps; i++) {
    const t = i / steps,
      e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    await page.mouse.move(from.x + (x - from.x) * e, from.y + (y - from.y) * e);
    await sleep(13);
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
  await sleep(150);
  await page.mouse.down();
  await sleep(65);
  await page.mouse.up();
  await sleep(220);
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
  await sleep(180);
  await page.mouse.down();
  await moveTo(page, x + 14, y + 10, 6);
  if (via) {
    await moveTo(page, ...via, 32);
    for (let i = 0; i < hold / 60; i++) {
      await page.mouse.move(via[0] + (i % 2), via[1]);
      await sleep(60);
    }
    await moveTo(page, via[0], via[1] + 220, 16);
  }
  await moveTo(page, ...to, 32);
  await sleep(450);
  await page.mouse.up();
  await sleep(450);
}
async function palette(page: Page, query: string, choice: string) {
  await click(page, page.locator("#command-palette"));
  await sleep(220);
  await page.locator("#chooser-filter").pressSequentially(query, { delay: 48 });
  await sleep(480);
  await click(
    page,
    page.locator("#chooser").getByRole("button", { name: choice, exact: true }),
  );
}
async function pickTheme(page: Page, themeLabel: string) {
  await click(page, page.locator("#theme-switcher"));
  await sleep(220);
  await page
    .locator("#chooser-filter")
    .pressSequentially(themeLabel, { delay: 38 });
  await sleep(320);
  await click(
    page,
    page.locator("#chooser button").filter({ hasText: themeLabel }).first(),
  );
  await page.waitForFunction(
    () => !document.querySelector<HTMLDialogElement>("#chooser")?.open,
  );
}
async function typeInShell(page: Page, paneLoc: Locator, text: string) {
  await paneLoc.locator(".webterm-terminal").click();
  await page.keyboard.insertText(text);
  await page.keyboard.press("Enter");
}

// Hero 4-pane Workspace tab:
// [ Files (file tree, 22%) | Live shell + Kitty graphic (34%) | Docs (Markdown+Mermaid) / STEP 3D CAD (44%) ]
const {
  session_id: session,
  initial_windows: [first],
} = await action({ op: "create", label: "Demo", window_label: "Workspace" });
const shellId = first.block_ids[0];
const {
  block_ids: [treeId],
} = await action({
  op: "split",
  session,
  block: shellId,
  direction: "horizontal",
  side: "before",
  ratio: 0.22,
  flavor: VIEWER_FLAVOR,
  path: ".",
  tree: true,
  depth: 1,
  title: "Files",
  focus: false,
});
const {
  block_ids: [docId],
} = await action({
  op: "split",
  session,
  block: shellId,
  direction: "horizontal",
  side: "after",
  ratio: 0.43,
  flavor: VIEWER_FLAVOR,
  path: "docs/architecture.md",
  focus: false,
});
const {
  block_ids: [cadId],
} = await action({
  op: "split",
  session,
  block: docId,
  direction: "vertical",
  side: "after",
  ratio: 0.54,
  flavor: VIEWER_FLAVOR,
  path: "cad/assembly.step",
  focus: false,
});
const {
  window_id: sceneTab,
  block_ids: [sceneShellId],
} = await action({
  op: "new-window",
  session,
  window_label: "Scene",
  focus: false,
});
await action({ op: "focus-block", session, block: shellId });

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: W, height: H },
  deviceScaleFactor: 2,
  colorScheme: "dark",
});
await context.addInitScript(overlay, K);
const page = await context.newPage();
const url = origin + "/?" + new URLSearchParams({ session });
await page.goto(url);

const pane = (id: string) => page.locator(`[data-block="${id}"]`);
const tab = (id: string) => page.locator(`[data-window="${id}"]`);
const header = (id: string) => pane(id).locator(".pane-title");

await pane(shellId).locator(".webterm-terminal.-connected").waitFor();

// Seed the second tab's shell first, then return to the hero Workspace tab.
await action({ op: "focus-window", session, window: sceneTab });
await pane(sceneShellId).locator(".webterm-terminal.-connected").waitFor();
await typeInShell(
  page,
  pane(sceneShellId),
  `printf '\\033]0;Scene shell\\007'; clear; printf '\\033[1;36mSCENE TAB\\033[0m  \\033[2m/ Three.js & live reload\\033[0m\\n\\n'`,
);
await pane(sceneShellId)
  .locator(".pane-label")
  .filter({ hasText: "Scene shell" })
  .waitFor();

await action({ op: "focus-window", session, window: first.window_id });
await pane(shellId).locator(".webterm-terminal.-connected").waitFor();

// Start live shell with inline Kitty PNG telemetry waveform + ticking uptime clock.
const liveShellCmd = [
  `printf '\\033]0;Live shell\\007'`,
  `clear`,
  `printf '\\n  \\033[1;36mREXWEB\\033[0m \\033[2mv${version} · Kitty graphics + live PTY\\033[0m\\n\\n  '`,
  `cat "$TMPDIR/spark.apc"`,
  `printf '\\n\\n\\n\\n  \\033[32m✓\\033[0m sandboxed namespaces & capability tokens\\n'`,
  `printf '  \\033[32m✓\\033[0m rex CLI & browser share one session\\n'`,
  `s=1; while :; do printf '\\033[11;1H\\033[K  \\033[1m%s\\033[0m  shell up \\033[1;32m%ss\\033[0m' "$(date +%T)" "$s"; s=$((s+1)); sleep 1; done`,
].join("; ");
await typeInShell(page, pane(shellId), liveShellCmd);
await pane(shellId)
  .locator(".pane-label")
  .filter({ hasText: "Live shell" })
  .waitFor();

// Wait until all 3 hero viewers (expanded file tree, Markdown+Mermaid, 8-solid STEP CAD) are rendered.
await page.waitForFunction(
  ([tId, dId, cId]) => {
    const treeHost = document.querySelector(
      `[data-block="${tId}"] file-tree-container`,
    );
    const hasTreeItems =
      !!treeHost?.shadowRoot?.querySelector(
        'button[data-item-path="cad/assembly.step"]',
      ) &&
      !!treeHost?.shadowRoot?.querySelector(
        'button[data-item-path="src/server.go"]',
      );
    const md = document.querySelector(
      `[data-block="${dId}"] .markdown-document [data-markdown="mermaid"] svg`,
    );
    const step = document.querySelector<HTMLElement>(
      `[data-block="${cId}"] .viewer-stage.-stl`,
    );
    return (
      hasTreeItems &&
      !!md &&
      step?.dataset.solids === "8" &&
      Number(step.dataset.renderedFrames ?? 0) > 0
    );
  },
  [treeId, docId, cadId] as const,
);

// Start gentle rotation on the STEP assembly before recording so frame 1 is alive.
const cadStage = pane(cadId).locator(".viewer-stage.-stl");
await cadStage.getByRole("button", { name: "Spin", exact: true }).click();
await header(shellId).click();
await page.mouse.move(W / 2, H / 2);
mouse = { x: W / 2, y: H / 2 };
await sleep(900);

// Record screencast frames.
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

await page.evaluate(
  (ver) =>
    (window as any).__demo.card(
      `<img src="static/icon-512.png" alt=""><h1>rexweb<span>${ver}</span></h1><p>Linux terminals, file trees, Markdown, Mermaid &amp; 3D CAD in your browser</p><p>Compatible with Rex · single static Go binary</p>`,
    ),
  version,
);
await sleep(150);

await cdp.send("Page.startScreencast", {
  format: "jpeg",
  quality: 94,
  maxWidth: W,
  maxHeight: H,
  everyNthFrame: 1,
});
const t0 = Date.now();
const marks: { name: string; rawS: number }[] = [];
const mark = (name: string) => {
  const rawS = +((Date.now() - t0) / 1000).toFixed(3);
  marks.push({ name, rawS });
  console.log(`${rawS.toFixed(1)}s  ${name}`);
};

mark("intro");
await sleep(1900);
await page.evaluate(() => (window as any).__demo.card(""));

// 1. Hero: every 0.7.0 surface in one tab, then the camera visits each detail.
mark("hero-step-cad");
await caption(
  page,
  "Shells, file tree, Markdown and STEP CAD in one browser tab",
  "Every pane is live: a real PTY, a file browser and in-process viewers",
);
await sleep(2300);

await caption(
  page,
  "Kitty graphics render inline in the terminal",
  "PNG output from agents and CLI tools appears in the live PTY",
);
await camera(page, [[pane(shellId), 0, 0, 1, 0.36]], { name: "kitty" });
await sleep(1900);

await caption(
  page,
  "Markdown with Mermaid diagrams, TeX and highlighted code",
  "Open any <kbd>.md</kbd> file with <kbd>rexweb view</kbd>",
);
await camera(page, [pane(docId).locator('[data-markdown="mermaid"]').first()], {
  name: "mermaid",
});
await sleep(1900);

await caption(
  page,
  "STEP and STL models in WebGL2",
  "Drag to orbit, Shift-drag to pan, scroll to zoom, toggle Wire or Reset",
  "top",
);
await camera(page, [pane(cadId)], { max: 1.6, name: "cad" });
await click(page, cadStage.getByRole("button", { name: "Spin", exact: true }));
const [cx, cy] = await point(cadStage, 0.5, 0.5);
// Orbit (left-drag)
await moveTo(page, cx, cy, 18);
await page.mouse.down();
await moveTo(page, cx + 120, cy - 46, 26);
await moveTo(page, cx - 30, cy + 26, 22);
await page.mouse.up();
await sleep(300);
// Wheel-zoom in toward the coloured coupling bolts and bore
for (let i = 0; i < 6; i++) {
  await page.mouse.wheel(0, -120);
  await sleep(80);
}
await sleep(350);
// Pan (Shift-drag) across the zoomed assembly
await page.keyboard.down("Shift");
await page.mouse.down();
await moveTo(page, cx - 96, cy + 40, 24);
await moveTo(page, cx + 64, cy - 30, 22);
await page.mouse.up();
await page.keyboard.up("Shift");
await sleep(400);
await click(page, cadStage.getByRole("button", { name: "Wire", exact: true }));
await sleep(1000);
await click(page, cadStage.getByRole("button", { name: "Wire", exact: true }));
await sleep(300);
await click(page, cadStage.getByRole("button", { name: "Reset", exact: true }));
await sleep(250);
await click(page, cadStage.getByRole("button", { name: "Spin", exact: true }));
await sleep(500);

// 2. File browser: filter, preview code in the sibling pane, then back to Markdown.
mark("file-tree-and-syntax");
await caption(
  page,
  "Filter the file tree and preview into a sibling pane",
  "Run <kbd>rexweb files</kbd> in any shell; a click updates the target viewer",
);
await camera(page, [[pane(treeId), 0, 0, 1, 0.42]], { name: "tree" });
const searchInput = pane(treeId).locator(".pierre-tree-search");
await click(page, searchInput);
await searchInput.pressSequentially("server", { delay: 55 });
await sleep(500);
await click(
  page,
  pane(treeId).locator('button[data-item-path="src/server.go"]'),
);
await pane(docId).locator(".pierre-code-body span[style]").first().waitFor();
await caption(
  page,
  "Source files open with syntax highlighting",
  "Line numbers, copy button and colours from the active theme",
);
await camera(page, [[pane(docId), 0, 0, 1, 0.82]], { name: "code" });
await sleep(1800);
await camera(page, null, { ms: 750 });
await click(page, pane(treeId).locator(".pierre-tree-clear"));
await sleep(350);
await click(
  page,
  pane(treeId).locator('button[data-item-path="docs/architecture.md"]'),
);
await pane(docId)
  .locator('.markdown-document [data-markdown="mermaid"] svg')
  .first()
  .waitFor();
await sleep(700);

// 3. Dark themes: pick one from the header, then switch by keyboard while the
// camera frames the recoloured details.
mark("themes");
await caption(
  page,
  "Themes recolour every surface",
  "Terminals, file-tree icons, Mermaid diagrams and syntax tokens change together",
);
await pickTheme(page, "Gruvbox Dark");
await camera(page, [pane(docId)], { max: 1.75, name: "theme-doc" });
await sleep(1200);
async function themeByKeyboard(label: string) {
  await page.keyboard.press("Control+Shift+P");
  await sleep(200);
  await page.locator("#chooser-filter").pressSequentially("theme", {
    delay: 40,
  });
  await page.keyboard.press("Enter");
  await sleep(200);
  await page.locator("#chooser-filter").pressSequentially(label, {
    delay: 36,
  });
  await sleep(260);
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => !document.querySelector<HTMLDialogElement>("#chooser")?.open,
  );
}
await caption(
  page,
  "Themes recolour every surface",
  "Or press <kbd>\u21e7\u2318P</kbd> and choose <kbd>Change theme\u2026</kbd>",
);
await themeByKeyboard("Monokai Pro");
await camera(
  page,
  [
    [pane(treeId), 0, 0, 1, 0.5],
    [pane(shellId), 0, 0, 1, 0.5],
  ],
  {
    max: 1.75,
    name: "theme-tree",
  },
);
await sleep(1200);
await themeByKeyboard("Catppuccin Mocha");
await camera(page, [pane(cadId)], { max: 1.6, name: "theme-cad" });
await sleep(1300);
await camera(page, null, { ms: 800 });

// 4. Zoom Pane and Restore on the Markdown viewer.
mark("zoom");
await caption(
  page,
  "Zoom any viewer or terminal pane to fill the tab",
  "Click Zoom in the header or press <kbd>\u21e7\u2318\u21b5</kbd>; other panes keep running",
);
await click(
  page,
  pane(docId).getByRole("button", { name: "Zoom Pane", exact: true }),
);
await pane(docId)
  .getByRole("button", { name: "Restore Pane", exact: true })
  .waitFor({ timeout: 3000 });
await sleep(1900);
await page.keyboard.press("Meta+Shift+Enter");
await page.waitForFunction(
  () => !document.querySelector(".-zoom-hidden"),
  undefined,
  { timeout: 3000 },
);
await sleep(1100);

// 5. Directional pane swap + cross-tab drag + drop between tabs.
mark("swap-and-drag");
await caption(
  page,
  "Swap panes or drag headers to split edges and tabs",
  "Use the command palette, <kbd>\u21e7\u2325\u2318</kbd>+arrow, or drag onto another tab",
);
await click(page, header(shellId));
await palette(page, "move pane r", "Move Pane Right");
await sleep(1300);
await page.keyboard.press("Meta+Alt+Shift+ArrowLeft");
await sleep(1200);

await caption(
  page,
  "Drag a viewer or shell onto another tab",
  "Hover a tab to preview it, then drop on the side you want",
);
await click(page, pane(cadId).locator(".pane-label"));
await drag(
  page,
  header(cadId),
  (await point(page.locator("#workspace"), 0.88, 0.5)) as [number, number],
  1100,
  (await point(tab(sceneTab))) as [number, number],
);
await page.waitForFunction(
  (id) =>
    document
      .querySelector(`[data-window="${id}"]`)
      ?.getAttribute("aria-current") === "true",
  sceneTab,
  { timeout: 3000 },
);
await sleep(1300);

// 6. Bundled Three.js + automatic file-watch reload in the Scene tab.
mark("threejs-live-reload");
await caption(
  page,
  "Workspace HTML can import bundled Three.js and reloads on save",
  "Sandboxed in an opaque origin; <kbd>rexweb view --reuse</kbd> switches the target",
);
await typeInShell(
  page,
  pane(sceneShellId),
  "rexweb view web/scene.html --reuse --no-focus",
);
await pane(cadId).locator("iframe.viewer-frame").waitFor();
await sleep(900);
await camera(page, [pane(cadId)], { max: 1.6, name: "scene" });
await sleep(900);
await writeFile(
  join(work, "web", "scene.html"),
  sceneHtml("#36c9a0", "Live-reloaded on save (v2)"),
);
await sleep(2600);
await camera(page, null, { ms: 750 });

// 7. Single-viewer takeover (`Take over here`) preserving live shell and inline Kitty graphics.
mark("takeover");
await click(page, tab(first.window_id));
await page
  .locator(`[data-window="${first.window_id}"][aria-current="true"]`)
  .waitFor();
await sleep(400);
await caption(
  page,
  "Single-viewer handoff keeps shells and Kitty graphics intact",
  "Take over from another browser or device, then reclaim here without restarting",
  "right",
);
const remote = await browser.newContext({
  viewport: { width: 1280, height: 800 },
});
const other = await remote.newPage();
await other.goto(url);
const takeOther = other
  .locator(`[data-block="${shellId}"]`)
  .getByRole("button", { name: "Take over here", exact: true });
await takeOther.waitFor();
await sleep(700);
await takeOther.click();
const takeBack = pane(shellId).getByRole("button", {
  name: "Take over here",
  exact: true,
});
await takeBack.waitFor();
const shellTop: Shot[] = [[pane(shellId), 0, 0, 1, 0.4]];
await camera(page, shellTop, { max: 1.8, name: "takeover" });
await sleep(1100);
await camera(page, null, { ms: 700 });
await click(page, takeBack);
await pane(shellId).locator(".webterm-terminal.-connected").waitFor();
await remote.close();
await camera(page, shellTop, { max: 1.8, name: "reclaimed" });
await sleep(1500);
await camera(page, null, { ms: 800 });
await sleep(400);

mark("outro");
await caption(page, "");
await page.evaluate(
  (ver) =>
    (window as any).__demo
      .card(`<img src="static/icon-512.png" alt=""><h1>rexweb<span>${ver}</span></h1>
  <p>Open trees, docs, CAD &amp; scenes from any shell or agent:</p>
  <code>rexweb files [dir] --depth 1</code>
  <code>rexweb view architecture.md | assembly.step | gear.stl | scene.html</code>
  <p style="margin-top:8px">Compatible with Rex layout commands:</p>
  <code>rex move · rex swap · rex zoom</code>
  <p style="margin-top:10px">github.com/rcarmo/rexweb</p>`),
  version,
);
await sleep(3800);
mark("end");
await cdp.send("Page.stopScreencast");
await sleep(350);
const end = list.length ? list[list.length - 1].t + 1.0 : 0;
let concat = "";
list.forEach((frame, i) => {
  concat += `file '${frame.file}'\nduration ${((list[i + 1]?.t ?? end) - frame.t).toFixed(4)}\n`;
});
concat += `file '${list[list.length - 1].file}'\n`;
await writeFile(`${frames}/list.txt`, concat);
await writeFile(
  `${frames}/marks.json`,
  JSON.stringify(
    { rawDuration: +(end - list[0].t).toFixed(4), marks },
    null,
    2,
  ),
);
console.log(`${list.length} frames, ${(end - list[0].t).toFixed(1)}s`);
await browser.close();
