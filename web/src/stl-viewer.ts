/**
 * High-performance single-VBO WebGL2 CAD STL & STEP/IGES viewer (with 2D Canvas
 * fallback). Parses binary/ASCII STL directly or tessellates STEP/IGES B-Rep
 * geometry via a lazy stepwright Web Worker, supporting smooth surface normals,
 * optional per-part CAD RGB colours, and a post-paint self-clocked Spin timer.
 */

import type { StepWorkerResponse } from "./step-worker";

export interface ParsedStl {
  /** Interleaved [px, py, pz, nx, ny, nz] * 3 * triangles, centred & normalized. */
  vertices: Float32Array;
  /** Optional [r, g, b, useCustom] * 3 * triangles (4 bytes/vertex). */
  colors?: Uint8Array;
  triangles: number;
  size: [number, number, number];
  normHeight: number;
}

export interface StlViewerHandle {
  setVisible(visible: boolean): void;
  dispose(): void;
}

const SPIN_REST_MS = 45; // Guaranteed post-paint idle breathing time (~20 fps max)
const SPIN_RAD_PER_SEC = 0.3; // ~17 deg/s (~21s per full revolution)
const MAX_STEP_BYTES = 64 * 1024 * 1024; // 64 MiB cap for browser B-Rep tessellation

export function parseStlBuffer(buffer: ArrayBuffer): ParsedStl {
  if (buffer.byteLength >= 84) {
    const view = new DataView(buffer);
    const triCount = view.getUint32(80, true);
    if (triCount > 0 && 84 + triCount * 50 === buffer.byteLength) {
      return parseBinaryStl(view, triCount);
    }
  }
  return parseAsciiStl(new Uint8Array(buffer));
}

function parseBinaryStl(view: DataView, triCount: number): ParsedStl {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;

  for (let t = 0; t < triCount; t++) {
    const base = 84 + t * 50 + 12;
    for (let v = 0; v < 3; v++) {
      const off = base + v * 12;
      const x = view.getFloat32(off, true);
      const y = view.getFloat32(off + 4, true);
      const z = view.getFloat32(off + 8, true);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }

  const dx = Number.isFinite(maxX - minX) ? maxX - minX : 0;
  const dy = Number.isFinite(maxY - minY) ? maxY - minY : 0;
  const dz = Number.isFinite(maxZ - minZ) ? maxZ - minZ : 0;
  const maxExtent = Math.max(dx, dy, dz, 1e-5);
  const scale = 2.0 / maxExtent;
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const baseY = Number.isFinite(minY) ? minY : 0;

  const out = new Float32Array(triCount * 18);
  let ptr = 0;

  for (let t = 0; t < triCount; t++) {
    const off = 84 + t * 50;
    let nx = view.getFloat32(off, true);
    let ny = view.getFloat32(off + 4, true);
    let nz = view.getFloat32(off + 8, true);

    const x0 = (view.getFloat32(off + 12, true) - cx) * scale;
    const y0 = (view.getFloat32(off + 16, true) - baseY) * scale;
    const z0 = (view.getFloat32(off + 20, true) - cz) * scale;

    const x1 = (view.getFloat32(off + 24, true) - cx) * scale;
    const y1 = (view.getFloat32(off + 28, true) - baseY) * scale;
    const z1 = (view.getFloat32(off + 32, true) - cz) * scale;

    const x2 = (view.getFloat32(off + 36, true) - cx) * scale;
    const y2 = (view.getFloat32(off + 40, true) - baseY) * scale;
    const z2 = (view.getFloat32(off + 44, true) - cz) * scale;

    const nLenSq = nx * nx + ny * ny + nz * nz;
    if (!Number.isFinite(nLenSq) || nLenSq < 1e-12) {
      const ux = x1 - x0,
        uy = y1 - y0,
        uz = z1 - z0;
      const vx = x2 - x0,
        vy = y2 - y0,
        vz = z2 - z0;
      nx = uy * vz - uz * vy;
      ny = uz * vx - ux * vz;
      nz = ux * vy - uy * vx;
    }
    const invLen = 1 / (Math.hypot(nx, ny, nz) || 1);
    nx *= invLen;
    ny *= invLen;
    nz *= invLen;

    out[ptr++] = x0;
    out[ptr++] = y0;
    out[ptr++] = z0;
    out[ptr++] = nx;
    out[ptr++] = ny;
    out[ptr++] = nz;

    out[ptr++] = x1;
    out[ptr++] = y1;
    out[ptr++] = z1;
    out[ptr++] = nx;
    out[ptr++] = ny;
    out[ptr++] = nz;

    out[ptr++] = x2;
    out[ptr++] = y2;
    out[ptr++] = z2;
    out[ptr++] = nx;
    out[ptr++] = ny;
    out[ptr++] = nz;
  }

  return {
    vertices: out,
    triangles: triCount,
    size: [dx, dy, dz],
    normHeight: dy * scale,
  };
}

/** Zero-substring-allocation byte-level ASCII STL float scanner. */
function parseAsciiStl(bytes: Uint8Array): ParsedStl {
  let coords = new Float32Array(1024 * 9);
  let coordCount = 0;
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;

  const n = bytes.length;
  let i = 0;

  const readFloat = (): number => {
    while (i < n && bytes[i] <= 32) i++;
    if (i >= n) return NaN;
    let sign = 1;
    if (bytes[i] === 45) {
      sign = -1;
      i++;
    } else if (bytes[i] === 43) {
      i++;
    }
    let intPart = 0;
    let hasDigits = false;
    while (i < n) {
      const c = bytes[i] - 48;
      if (c < 0 || c > 9) break;
      hasDigits = true;
      intPart = intPart * 10 + c;
      i++;
    }
    let fracPart = 0;
    let fracDiv = 1;
    if (i < n && bytes[i] === 46) {
      i++;
      while (i < n) {
        const c = bytes[i] - 48;
        if (c < 0 || c > 9) break;
        hasDigits = true;
        fracPart = fracPart * 10 + c;
        fracDiv *= 10;
        i++;
      }
    }
    if (!hasDigits) return NaN;
    let val = sign * (intPart + fracPart / fracDiv);
    if (i < n && (bytes[i] === 101 || bytes[i] === 69)) {
      i++;
      let expSign = 1;
      if (i < n && bytes[i] === 45) {
        expSign = -1;
        i++;
      } else if (i < n && bytes[i] === 43) {
        i++;
      }
      let exp = 0;
      while (i < n) {
        const c = bytes[i] - 48;
        if (c < 0 || c > 9) break;
        exp = exp * 10 + c;
        i++;
      }
      val *= Math.pow(10, expSign * exp);
    }
    return val;
  };

  while (i + 7 < n) {
    // Match 'vertex' followed by whitespace
    if (
      bytes[i] === 118 &&
      bytes[i + 1] === 101 &&
      bytes[i + 2] === 114 &&
      bytes[i + 3] === 116 &&
      bytes[i + 4] === 101 &&
      bytes[i + 5] === 120 &&
      bytes[i + 6] <= 32 &&
      (i === 0 || bytes[i - 1] <= 32)
    ) {
      i += 6;
      const x = readFloat();
      const y = readFloat();
      const z = readFloat();
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        if (coordCount + 3 > coords.length) {
          const grown = new Float32Array(coords.length * 2);
          grown.set(coords);
          coords = grown;
        }
        coords[coordCount++] = x;
        coords[coordCount++] = y;
        coords[coordCount++] = z;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      continue;
    }
    i++;
  }

  const triCount = Math.floor(coordCount / 9);
  if (triCount === 0) {
    return {
      vertices: new Float32Array(0),
      triangles: 0,
      size: [0, 0, 0],
      normHeight: 0,
    };
  }

  const dx = maxX - minX;
  const dy = maxY - minY;
  const dz = maxZ - minZ;
  const maxExtent = Math.max(dx, dy, dz, 1e-5);
  const scale = 2.0 / maxExtent;
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;

  const out = new Float32Array(triCount * 18);
  let ptr = 0;
  for (let t = 0; t < triCount; t++) {
    const b = t * 9;
    const x0 = (coords[b] - cx) * scale;
    const y0 = (coords[b + 1] - minY) * scale;
    const z0 = (coords[b + 2] - cz) * scale;
    const x1 = (coords[b + 3] - cx) * scale;
    const y1 = (coords[b + 4] - minY) * scale;
    const z1 = (coords[b + 5] - cz) * scale;
    const x2 = (coords[b + 6] - cx) * scale;
    const y2 = (coords[b + 7] - minY) * scale;
    const z2 = (coords[b + 8] - cz) * scale;

    const ux = x1 - x0,
      uy = y1 - y0,
      uz = z1 - z0;
    const vx = x2 - x0,
      vy = y2 - y0,
      vz = z2 - z0;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const inv = 1 / (Math.hypot(nx, ny, nz) || 1);
    nx *= inv;
    ny *= inv;
    nz *= inv;

    out[ptr++] = x0;
    out[ptr++] = y0;
    out[ptr++] = z0;
    out[ptr++] = nx;
    out[ptr++] = ny;
    out[ptr++] = nz;

    out[ptr++] = x1;
    out[ptr++] = y1;
    out[ptr++] = z1;
    out[ptr++] = nx;
    out[ptr++] = ny;
    out[ptr++] = nz;

    out[ptr++] = x2;
    out[ptr++] = y2;
    out[ptr++] = z2;
    out[ptr++] = nx;
    out[ptr++] = ny;
    out[ptr++] = nz;
  }

  return {
    vertices: out,
    triangles: triCount,
    size: [dx, dy, dz],
    normHeight: dy * scale,
  };
}

function parseCssRgb(
  raw: string,
  fallback: [number, number, number],
): [number, number, number] {
  const s = raw.trim();
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16) / 255,
        parseInt(hex[1] + hex[1], 16) / 255,
        parseInt(hex[2] + hex[2], 16) / 255,
      ];
    }
    if (hex.length >= 6) {
      return [
        parseInt(hex.slice(0, 2), 16) / 255,
        parseInt(hex.slice(2, 4), 16) / 255,
        parseInt(hex.slice(4, 6), 16) / 255,
      ];
    }
  }
  const m = s.match(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i);
  if (m) {
    return [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255];
  }
  return fallback;
}

function readThemePalette() {
  const styles = getComputedStyle(document.documentElement);
  const bgCss = styles.getPropertyValue("--surface").trim() || "#0d1117";
  const accentCss = styles.getPropertyValue("--accent").trim() || "#58a6ff";
  const lineCss = styles.getPropertyValue("--line").trim() || "#222a33";
  return {
    bgCss,
    accentCss,
    bg: parseCssRgb(bgCss, [0.051, 0.067, 0.09]),
    accent: parseCssRgb(accentCss, [0.345, 0.651, 1.0]),
    grid: parseCssRgb(lineCss, [0.18, 0.21, 0.25]),
  };
}

function fmtDim(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs >= 100) return Math.round(n).toString();
  if (abs >= 10) return n.toFixed(1).replace(/\.0$/, "");
  return n.toFixed(2).replace(/\.?0+$/, "");
}

function fmtCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

function createCadStage(
  container: HTMLElement,
  loadingMessage: string,
): {
  stage: HTMLDivElement;
  statusOverlay: HTMLDivElement;
  controlsBar: HTMLDivElement;
  wireBtn: HTMLButtonElement;
  spinBtn: HTMLButtonElement;
  resetBtn: HTMLButtonElement;
} {
  const stage = document.createElement("div");
  stage.className = "viewer-stage -stl";
  const statusOverlay = document.createElement("div");
  statusOverlay.className = "stl-loading";
  statusOverlay.textContent = loadingMessage;
  stage.append(statusOverlay);

  const controlsBar = document.createElement("div");
  controlsBar.className = "stl-controls";
  controlsBar.hidden = true;

  const wireBtn = document.createElement("button");
  wireBtn.type = "button";
  wireBtn.textContent = "Wire";
  wireBtn.title = "Toggle wireframe";
  wireBtn.setAttribute("aria-pressed", "false");

  const spinBtn = document.createElement("button");
  spinBtn.type = "button";
  spinBtn.textContent = "Spin";
  spinBtn.title = "Toggle calm turntable rotation";
  spinBtn.setAttribute("aria-pressed", "false");

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.textContent = "Reset";
  resetBtn.title = "Reset camera view";

  controlsBar.append(wireBtn, spinBtn, resetBtn);
  stage.append(controlsBar);
  container.append(stage);

  return { stage, statusOverlay, controlsBar, wireBtn, spinBtn, resetBtn };
}

export function mountStlViewer(
  container: HTMLElement,
  src: string,
  onSummary: (summary: string) => void,
): StlViewerHandle {
  let disposed = false;
  let visible = true;
  let engine: { setVisible(v: boolean): void; dispose(): void } | undefined;
  const abortController = new AbortController();
  const { stage, statusOverlay, controlsBar, wireBtn, spinBtn, resetBtn } =
    createCadStage(container, "Loading 3D mesh…");

  void (async () => {
    try {
      const response = await fetch(src, { signal: abortController.signal });
      if (disposed) return;
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} loading STL`);
      }
      const buffer = await response.arrayBuffer();
      if (disposed) return;

      const parsed = parseStlBuffer(buffer);
      statusOverlay.remove();
      controlsBar.hidden = false;
      stage.dataset.triangles = String(parsed.triangles);
      onSummary(
        `${fmtCount(parsed.triangles)} tris · ${fmtDim(parsed.size[0])}×${fmtDim(parsed.size[1])}×${fmtDim(parsed.size[2])}`,
      );

      engine =
        tryMountWebGL(stage, parsed, wireBtn, spinBtn, resetBtn) ??
        mountCanvas2DFallback(stage, parsed, wireBtn, spinBtn, resetBtn);
      engine.setVisible(visible);
    } catch (err) {
      if (disposed) return;
      statusOverlay.textContent = `Could not load STL: ${err instanceof Error ? err.message : String(err)}`;
    }
  })();

  return {
    setVisible(next: boolean) {
      visible = next;
      engine?.setVisible(next);
    },
    dispose() {
      disposed = true;
      abortController.abort();
      engine?.dispose();
      engine = undefined;
    },
  };
}

export function mountStepViewer(
  container: HTMLElement,
  src: string,
  onSummary: (summary: string) => void,
): StlViewerHandle {
  let disposed = false;
  let visible = true;
  let engine: { setVisible(v: boolean): void; dispose(): void } | undefined;
  let worker: Worker | undefined;
  const abortController = new AbortController();
  const { stage, statusOverlay, controlsBar, wireBtn, spinBtn, resetBtn } =
    createCadStage(container, "Tessellating CAD model…");

  const stopWorker = () => {
    if (worker) {
      worker.terminate();
      worker = undefined;
    }
  };

  void (async () => {
    try {
      const response = await fetch(src, { signal: abortController.signal });
      if (disposed) return;
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} loading CAD model`);
      }
      const contentLen = Number(response.headers.get("Content-Length") ?? "0");
      if (contentLen > MAX_STEP_BYTES) {
        throw new Error("CAD file exceeds 64 MiB viewer limit");
      }
      const buffer = await response.arrayBuffer();
      if (disposed) return;
      if (buffer.byteLength > MAX_STEP_BYTES) {
        throw new Error("CAD file exceeds 64 MiB viewer limit");
      }

      const workerUrl = new URL("static/js/step-worker.js", document.baseURI)
        .href;
      const wasmUrl = new URL(
        "static/js/stepwright_wasm_bg.wasm",
        document.baseURI,
      ).href;

      const result = await new Promise<
        Extract<StepWorkerResponse, { ok: true }>
      >((resolve, reject) => {
        const w = new Worker(workerUrl, { type: "module" });
        worker = w;
        w.onmessage = (ev: MessageEvent<StepWorkerResponse>) => {
          stopWorker();
          if (ev.data.ok) resolve(ev.data);
          else reject(new Error(ev.data.error));
        };
        w.onerror = (ev) => {
          stopWorker();
          reject(new Error(ev.message || "STEP worker failed"));
        };
        w.postMessage({ bytes: buffer, wasmUrl }, [buffer]);
      });
      if (disposed) return;

      const parsed: ParsedStl = {
        vertices: new Float32Array(result.vertices),
        colors: result.colors ? new Uint8Array(result.colors) : undefined,
        triangles: result.triangles,
        size: result.size,
        normHeight: result.normHeight,
      };
      statusOverlay.remove();
      controlsBar.hidden = false;
      stage.dataset.triangles = String(parsed.triangles);
      stage.dataset.solids = String(result.solids);
      const solidPart =
        result.solids > 0
          ? `${result.solids} ${result.solids === 1 ? "solid" : "solids"} · `
          : "";
      onSummary(
        `${solidPart}${fmtCount(parsed.triangles)} tris · ${fmtDim(parsed.size[0])}×${fmtDim(parsed.size[1])}×${fmtDim(parsed.size[2])}`,
      );

      engine =
        tryMountWebGL(stage, parsed, wireBtn, spinBtn, resetBtn) ??
        mountCanvas2DFallback(stage, parsed, wireBtn, spinBtn, resetBtn);
      engine.setVisible(visible);
    } catch (err) {
      stopWorker();
      if (disposed) return;
      statusOverlay.textContent = `Could not load CAD model: ${err instanceof Error ? err.message : String(err)}`;
    }
  })();

  return {
    setVisible(next: boolean) {
      visible = next;
      engine?.setVisible(next);
    },
    dispose() {
      disposed = true;
      abortController.abort();
      stopWorker();
      engine?.dispose();
      engine = undefined;
    },
  };
}

function buildGridVertices(): Float32Array {
  const divisions = 16;
  const half = 2.0;
  const step = (half * 2) / divisions;
  const lines = new Float32Array((divisions + 1) * 4 * 3);
  let p = 0;
  for (let i = 0; i <= divisions; i++) {
    const k = -half + i * step;
    lines[p++] = k;
    lines[p++] = 0;
    lines[p++] = -half;
    lines[p++] = k;
    lines[p++] = 0;
    lines[p++] = half;

    lines[p++] = -half;
    lines[p++] = 0;
    lines[p++] = k;
    lines[p++] = half;
    lines[p++] = 0;
    lines[p++] = k;
  }
  return lines;
}

function setPerspective(
  out: Float32Array,
  fovRad: number,
  aspect: number,
  near: number,
  far: number,
): void {
  const f = 1.0 / Math.tan(fovRad * 0.5);
  const nf = 1.0 / (near - far);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
}

function setLookAt(
  out: Float32Array,
  ex: number,
  ey: number,
  ez: number,
  tx: number,
  ty: number,
  tz: number,
): void {
  let zx = ex - tx,
    zy = ey - ty,
    zz = ez - tz;
  const len = 1 / (Math.hypot(zx, zy, zz) || 1);
  zx *= len;
  zy *= len;
  zz *= len;

  let xx = zz,
    xy = 0,
    xz = -zx;
  const xMag = Math.hypot(xx, xy, xz);
  if (xMag < 1e-5) {
    xx = 1;
    xy = 0;
    xz = 0;
  } else {
    xx /= xMag;
    xz /= xMag;
  }

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  out[0] = xx;
  out[1] = yx;
  out[2] = zx;
  out[3] = 0;
  out[4] = xy;
  out[5] = yy;
  out[6] = zy;
  out[7] = 0;
  out[8] = xz;
  out[9] = yz;
  out[10] = zz;
  out[11] = 0;
  out[12] = -(xx * ex + xy * ey + xz * ez);
  out[13] = -(yx * ex + yy * ey + yz * ez);
  out[14] = -(zx * ex + zy * ey + zz * ez);
  out[15] = 1;
}

function multiplyMat4(
  out: Float32Array,
  a: Float32Array,
  b: Float32Array,
): void {
  for (let col = 0; col < 4; col++) {
    const c = col * 4;
    const b0 = b[c],
      b1 = b[c + 1],
      b2 = b[c + 2],
      b3 = b[c + 3];
    out[c] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[c + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[c + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[c + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
}

function compileProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string,
): WebGLProgram | null {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  if (!vs || !fs) return null;
  gl.shaderSource(vs, vsSrc);
  gl.compileShader(vs);
  gl.shaderSource(fs, fsSrc);
  gl.compileShader(fs);
  if (
    !gl.getShaderParameter(vs, gl.COMPILE_STATUS) ||
    !gl.getShaderParameter(fs, gl.COMPILE_STATUS)
  ) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) return null;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

function tryMountWebGL(
  stage: HTMLElement,
  parsed: ParsedStl,
  wireBtn: HTMLButtonElement,
  spinBtn: HTMLButtonElement,
  resetBtn: HTMLButtonElement,
): { setVisible(v: boolean): void; dispose(): void } | null {
  const canvas = document.createElement("canvas");
  canvas.className = "stl-canvas";
  const isFirefox = /Firefox\//i.test(navigator.userAgent);
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    depth: true,
    stencil: false,
    antialias: !isFirefox,
    powerPreference: "low-power",
    preserveDrawingBuffer: false,
  });
  if (!gl) return null;

  const dbg = gl.getExtension("WEBGL_debug_renderer_info");
  const rendererName = String(
    (dbg && gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) ||
      gl.getParameter(gl.RENDERER) ||
      "",
  );
  const softwareGL =
    isFirefox ||
    /llvmpipe|SwiftShader|Software|Basic Render/i.test(rendererName);

  // Solid program interpolates surface normals (smooth for STEP/IGES NURBS and
  // analytic faces; automatically flat for STL facets with identical vertex
  // normals) and blends optional per-part CAD RGB colours without `discard`,
  // keeping hardware Early-Z culling intact.
  const solidProg = compileProgram(
    gl,
    `#version 300 es
    layout(location = 0) in vec3 aPos;
    layout(location = 1) in vec3 aNorm;
    layout(location = 2) in vec4 aColor;
    uniform mat4 uMVP;
    uniform vec3 uColor;
    out vec3 vPos;
    out vec3 vNorm;
    out vec3 vBaseColor;
    void main() {
      gl_Position = uMVP * vec4(aPos, 1.0);
      vPos = aPos;
      vNorm = aNorm;
      vBaseColor = mix(uColor, aColor.rgb, aColor.a);
    }`,
    `#version 300 es
    precision mediump float;
    in vec3 vPos;
    in vec3 vNorm;
    in vec3 vBaseColor;
    uniform vec3 uEyePos;
    out vec4 outColor;
    void main() {
      vec3 viewDir = normalize(uEyePos - vPos);
      float nLen = length(vNorm);
      vec3 n = nLen > 1e-5 ? (vNorm / nLen) : vec3(0.0, 1.0, 0.0);
      if (dot(n, viewDir) < 0.0) n = -n;
      float hemi = 0.5 + 0.5 * n.y;
      vec3 keyDir = vec3(0.557, 0.729, 0.398);
      vec3 rimDir = vec3(-0.621, 0.351, -0.701);
      float key = max(dot(n, keyDir), 0.0);
      float rim = max(dot(n, rimDir), 0.0);
      vec3 halfV = normalize(viewDir + keyDir);
      float spec = pow(max(dot(n, halfV), 0.0), 24.0) * 0.2;
      float lit = 0.24 + 0.24 * hemi + 0.52 * key + 0.18 * rim;
      outColor = vec4(vBaseColor * lit + vec3(spec), 1.0);
    }`,
  );

  // Separate wireframe program keeps `discard`/`fwidth` out of solid rendering.
  const wireProg = compileProgram(
    gl,
    `#version 300 es
    layout(location = 0) in vec3 aPos;
    uniform mat4 uMVP;
    out vec3 vBary;
    void main() {
      gl_Position = uMVP * vec4(aPos, 1.0);
      int m = gl_VertexID % 3;
      vBary = vec3(m == 0 ? 1.0 : 0.0, m == 1 ? 1.0 : 0.0, m == 2 ? 1.0 : 0.0);
    }`,
    `#version 300 es
    precision mediump float;
    in vec3 vBary;
    uniform vec3 uColor;
    out vec4 outColor;
    void main() {
      vec3 d = fwidth(vBary);
      vec3 a3 = smoothstep(vec3(0.0), d * 1.35, vBary);
      float edge = 1.0 - min(min(a3.x, a3.y), a3.z);
      if (edge < 0.12) discard;
      outColor = vec4(uColor * (0.65 + 0.35 * edge), 1.0);
    }`,
  );

  const gridProg = compileProgram(
    gl,
    `#version 300 es
    layout(location = 0) in vec3 aPos;
    uniform mat4 uMVP;
    void main() { gl_Position = uMVP * vec4(aPos, 1.0); }`,
    `#version 300 es
    precision mediump float;
    uniform vec3 uColor;
    out vec4 outColor;
    void main() { outColor = vec4(uColor, 1.0); }`,
  );

  if (!solidProg || !wireProg || !gridProg) {
    if (solidProg) gl.deleteProgram(solidProg);
    if (wireProg) gl.deleteProgram(wireProg);
    if (gridProg) gl.deleteProgram(gridProg);
    return null;
  }

  stage.dataset.renderer = "webgl2";
  stage.prepend(canvas);

  const meshVao = gl.createVertexArray()!;
  const meshVbo = gl.createBuffer()!;
  let colorVbo: WebGLBuffer | undefined;
  gl.bindVertexArray(meshVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, meshVbo);
  gl.bufferData(gl.ARRAY_BUFFER, parsed.vertices, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
  if (parsed.colors) {
    colorVbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, colorVbo);
    gl.bufferData(gl.ARRAY_BUFFER, parsed.colors, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 4, 0);
  } else {
    gl.disableVertexAttribArray(2);
    gl.vertexAttrib4f(2, 0, 0, 0, 0);
  }

  const gridVerts = buildGridVertices();
  const gridVao = gl.createVertexArray()!;
  const gridVbo = gl.createBuffer()!;
  gl.bindVertexArray(gridVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gridVbo);
  gl.bufferData(gl.ARRAY_BUFFER, gridVerts, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  gl.bindVertexArray(null);

  const uSolidMVP = gl.getUniformLocation(solidProg, "uMVP");
  const uSolidColor = gl.getUniformLocation(solidProg, "uColor");
  const uSolidEye = gl.getUniformLocation(solidProg, "uEyePos");
  const uWireMVP = gl.getUniformLocation(wireProg, "uMVP");
  const uWireColor = gl.getUniformLocation(wireProg, "uColor");
  const uGridMVP = gl.getUniformLocation(gridProg, "uMVP");
  const uGridColor = gl.getUniformLocation(gridProg, "uColor");

  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);

  const homeTargetY = Math.max(0.15, parsed.normHeight * 0.5);
  let yaw = 0.72;
  let pitch = 0.42;
  let radius = 3.7;
  let targetX = 0;
  let targetY = homeTargetY;
  let targetZ = 0;
  let wireframe = false;
  let autoSpin = false;
  let paneVisible = true;
  let interacting = false;

  const proj = new Float32Array(16);
  const viewMat = new Float32Array(16);
  const mvp = new Float32Array(16);

  let rafId: number | undefined;
  let spinTimer: number | undefined;
  let settleTimer: number | undefined;
  let lastSpinTime = 0;
  let palette = readThemePalette();

  const stopSpinTimer = () => {
    if (spinTimer !== undefined) {
      clearTimeout(spinTimer);
      spinTimer = undefined;
    }
  };

  const renderNow = () => {
    rafId = undefined;
    if (!paneVisible || document.hidden) return;
    const rect = stage.getBoundingClientRect();
    const cssW = Math.max(1, Math.floor(rect.width));
    const cssH = Math.max(1, Math.floor(rect.height));

    const moving = interacting || autoSpin;
    let scale = softwareGL ? 1 : Math.min(window.devicePixelRatio || 1, 1.5);
    if (moving && softwareGL) {
      scale = Math.min(1, 640 / Math.max(cssW, cssH, 1));
    } else if (moving) {
      scale = 1;
    }
    const w = Math.max(1, Math.floor(cssW * scale));
    const h = Math.max(1, Math.floor(cssH * scale));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    gl.viewport(0, 0, w, h);
    gl.clearColor(palette.bg[0], palette.bg[1], palette.bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const cosP = Math.cos(pitch);
    const sinP = Math.sin(pitch);
    const ex = targetX + Math.sin(yaw) * cosP * radius;
    const ey = targetY + sinP * radius;
    const ez = targetZ + Math.cos(yaw) * cosP * radius;

    setPerspective(proj, (42 * Math.PI) / 180, cssW / cssH, 0.02, 100);
    setLookAt(viewMat, ex, ey, ez, targetX, targetY, targetZ);
    multiplyMat4(mvp, proj, viewMat);

    gl.useProgram(gridProg);
    gl.uniformMatrix4fv(uGridMVP, false, mvp);
    gl.uniform3fv(uGridColor, palette.grid);
    gl.bindVertexArray(gridVao);
    gl.drawArrays(gl.LINES, 0, gridVerts.length / 3);

    if (parsed.triangles > 0) {
      if (wireframe) {
        gl.useProgram(wireProg);
        gl.uniformMatrix4fv(uWireMVP, false, mvp);
        gl.uniform3fv(uWireColor, palette.accent);
      } else {
        gl.useProgram(solidProg);
        gl.uniformMatrix4fv(uSolidMVP, false, mvp);
        gl.uniform3fv(uSolidColor, palette.accent);
        gl.uniform3f(uSolidEye, ex, ey, ez);
      }
      gl.bindVertexArray(meshVao);
      gl.drawArrays(gl.TRIANGLES, 0, parsed.triangles * 3);
    }
    gl.bindVertexArray(null);

    stage.dataset.renderedFrames = String(
      Number(stage.dataset.renderedFrames ?? "0") + 1,
    );

    // Post-paint self-clocked timer guarantees idle main-thread time between
    // every spin frame so Firefox UI and input remain instantaneous.
    if (
      autoSpin &&
      paneVisible &&
      !document.hidden &&
      spinTimer === undefined
    ) {
      spinTimer = window.setTimeout(() => {
        spinTimer = undefined;
        if (!autoSpin || !paneVisible || document.hidden) return;
        const now = performance.now();
        const dt = Math.min(0.08, Math.max(0, (now - lastSpinTime) / 1000));
        lastSpinTime = now;
        if (!interacting) {
          yaw += dt * SPIN_RAD_PER_SEC;
        }
        requestFrame();
      }, SPIN_REST_MS);
    }
  };

  const requestFrame = () => {
    if (rafId === undefined && paneVisible && !document.hidden) {
      rafId = requestAnimationFrame(renderNow);
    }
  };

  const bumpInteraction = () => {
    interacting = true;
    clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      interacting = false;
      requestFrame();
    }, 140);
  };

  let activePointer: number | undefined;
  let panGesture = false;
  let lastX = 0,
    lastY = 0;

  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("pointerdown", (e) => {
    if (activePointer !== undefined) return;
    activePointer = e.pointerId;
    panGesture = e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey;
    lastX = e.clientX;
    lastY = e.clientY;
    bumpInteraction();
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerId !== activePointer) return;
    const mx = e.clientX - lastX;
    const my = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    bumpInteraction();
    if (panGesture) {
      const panScale = radius * 0.0018;
      const rightX = Math.cos(yaw);
      const rightZ = -Math.sin(yaw);
      targetX -= mx * rightX * panScale;
      targetZ -= mx * rightZ * panScale;
      targetY += my * panScale;
    } else {
      yaw -= mx * 0.008;
      pitch = Math.max(-1.48, Math.min(1.48, pitch + my * 0.008));
    }
    requestFrame();
  });
  const endPointer = (e: PointerEvent) => {
    if (e.pointerId !== activePointer) return;
    activePointer = undefined;
  };
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      bumpInteraction();
      const factor = e.deltaY > 0 ? 1.09 : 0.91;
      radius = Math.max(0.4, Math.min(25, radius * factor));
      requestFrame();
    },
    { passive: false },
  );

  wireBtn.addEventListener("click", () => {
    wireframe = !wireframe;
    wireBtn.setAttribute("aria-pressed", String(wireframe));
    requestFrame();
  });
  spinBtn.addEventListener("click", () => {
    autoSpin = !autoSpin;
    spinBtn.setAttribute("aria-pressed", String(autoSpin));
    stopSpinTimer();
    if (autoSpin) {
      lastSpinTime = performance.now();
    }
    requestFrame();
  });
  resetBtn.addEventListener("click", () => {
    yaw = 0.72;
    pitch = 0.42;
    radius = 3.7;
    targetX = 0;
    targetY = homeTargetY;
    targetZ = 0;
    requestFrame();
  });

  const resizeObserver = new ResizeObserver(requestFrame);
  resizeObserver.observe(stage);

  const themeObserver = new MutationObserver(() => {
    palette = readThemePalette();
    requestFrame();
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "style"],
  });

  const onVisibility = () => {
    if (document.hidden) {
      stopSpinTimer();
    } else if (paneVisible) {
      if (autoSpin) lastSpinTime = performance.now();
      requestFrame();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);

  requestFrame();

  return {
    setVisible(next: boolean) {
      paneVisible = next;
      if (!next) {
        stopSpinTimer();
        if (rafId !== undefined) {
          cancelAnimationFrame(rafId);
          rafId = undefined;
        }
      } else {
        if (autoSpin) lastSpinTime = performance.now();
        requestFrame();
      }
    },
    dispose() {
      stopSpinTimer();
      clearTimeout(settleTimer);
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      document.removeEventListener("visibilitychange", onVisibility);
      resizeObserver.disconnect();
      themeObserver.disconnect();
      gl.deleteBuffer(meshVbo);
      if (colorVbo) gl.deleteBuffer(colorVbo);
      gl.deleteVertexArray(meshVao);
      gl.deleteBuffer(gridVbo);
      gl.deleteVertexArray(gridVao);
      gl.deleteProgram(solidProg);
      gl.deleteProgram(wireProg);
      gl.deleteProgram(gridProg);
    },
  };
}

function mountCanvas2DFallback(
  stage: HTMLElement,
  parsed: ParsedStl,
  wireBtn: HTMLButtonElement,
  spinBtn: HTMLButtonElement,
  resetBtn: HTMLButtonElement,
): { setVisible(v: boolean): void; dispose(): void } {
  stage.dataset.renderer = "canvas2d";
  const canvas = document.createElement("canvas");
  canvas.className = "stl-canvas";
  stage.prepend(canvas);
  const ctx = canvas.getContext("2d")!;

  const homeTargetY = parsed.normHeight * 0.5;
  let yaw = 0.72;
  let pitch = 0.42;
  let zoom = 1.0;
  let wireframe = false;
  let autoSpin = false;
  let paneVisible = true;
  let rafId: number | undefined;
  let spinTimer: number | undefined;
  let lastSpinTime = 0;

  const stride = Math.max(1, Math.ceil(parsed.triangles / 1800));
  const sampledCount = Math.ceil(parsed.triangles / stride);
  const order = new Int32Array(sampledCount);
  const depths = new Float32Array(sampledCount);
  const screenCoords = new Float32Array(sampledCount * 6);
  const shades = new Uint8Array(sampledCount);
  const triIndices = new Int32Array(sampledCount);

  const stopSpin = () => {
    if (spinTimer !== undefined) {
      clearTimeout(spinTimer);
      spinTimer = undefined;
    }
  };

  const draw = () => {
    rafId = undefined;
    if (!paneVisible || document.hidden) return;
    const rect = stage.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const palette = readThemePalette();
    ctx.fillStyle = palette.bgCss;
    ctx.fillRect(0, 0, w, h);

    const cosY = Math.cos(yaw),
      sinY = Math.sin(yaw);
    const cosP = Math.cos(pitch),
      sinP = Math.sin(pitch);
    const scalePx = Math.min(w, h) * 0.34 * zoom;
    const verts = parsed.vertices;

    let count = 0;
    for (let t = 0; t < parsed.triangles; t += stride) {
      const base = t * 18;
      let zSum = 0;
      for (let v = 0; v < 3; v++) {
        const x = verts[base + v * 6];
        const y = verts[base + v * 6 + 1] - homeTargetY;
        const z = verts[base + v * 6 + 2];
        const rx = x * cosY + z * sinY;
        const rz = -x * sinY + z * cosY;
        const ry = y * cosP - rz * sinP;
        const rz2 = y * sinP + rz * cosP;
        const persp = 4.2 / Math.max(0.6, 4.2 - rz2);
        screenCoords[count * 6 + v * 2] = w * 0.5 + rx * scalePx * persp;
        screenCoords[count * 6 + v * 2 + 1] = h * 0.5 - ry * scalePx * persp;
        zSum += rz2;
      }
      const nx = verts[base + 3],
        ny = verts[base + 4],
        nz = verts[base + 5];
      const shade = Math.max(
        0.28,
        Math.min(1, 0.36 + 0.64 * Math.abs(nx * 0.5 + ny * 0.7 + nz * 0.5)),
      );
      depths[count] = zSum;
      shades[count] = Math.round(shade * 255);
      triIndices[count] = t;
      order[count] = count;
      count++;
    }

    const activeOrder = order.subarray(0, count);
    activeOrder.sort((a, b) => depths[a] - depths[b]);
    const colors = parsed.colors;

    ctx.lineJoin = "round";
    ctx.lineWidth = wireframe ? 1 : 0.5;
    for (let i = 0; i < count; i++) {
      const idx = activeOrder[i];
      const c = idx * 6;
      const s = shades[idx] / 255;
      const cOff = triIndices[idx] * 12;
      const custom = colors && colors[cOff + 3] > 0;
      const baseR = custom ? colors[cOff] : palette.accent[0] * 255;
      const baseG = custom ? colors[cOff + 1] : palette.accent[1] * 255;
      const baseB = custom ? colors[cOff + 2] : palette.accent[2] * 255;
      const r = Math.round(baseR * s);
      const g = Math.round(baseG * s);
      const b = Math.round(baseB * s);
      const color = `rgb(${r},${g},${b})`;
      ctx.beginPath();
      ctx.moveTo(screenCoords[c], screenCoords[c + 1]);
      ctx.lineTo(screenCoords[c + 2], screenCoords[c + 3]);
      ctx.lineTo(screenCoords[c + 4], screenCoords[c + 5]);
      ctx.closePath();
      if (!wireframe) {
        ctx.fillStyle = color;
        ctx.fill();
      }
      ctx.strokeStyle = wireframe ? palette.accentCss : color;
      ctx.stroke();
    }

    stage.dataset.renderedFrames = String(
      Number(stage.dataset.renderedFrames ?? "0") + 1,
    );

    if (
      autoSpin &&
      paneVisible &&
      !document.hidden &&
      spinTimer === undefined
    ) {
      spinTimer = window.setTimeout(() => {
        spinTimer = undefined;
        if (!autoSpin || !paneVisible || document.hidden) return;
        const now = performance.now();
        const dt = Math.min(0.08, Math.max(0, (now - lastSpinTime) / 1000));
        lastSpinTime = now;
        yaw += dt * SPIN_RAD_PER_SEC;
        requestFrame();
      }, SPIN_REST_MS);
    }
  };

  const requestFrame = () => {
    if (rafId === undefined && paneVisible && !document.hidden) {
      rafId = requestAnimationFrame(draw);
    }
  };

  let dragPointer: number | undefined;
  let lastX = 0,
    lastY = 0;
  canvas.addEventListener("pointerdown", (e) => {
    dragPointer = e.pointerId;
    lastX = e.clientX;
    lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (e.pointerId !== dragPointer) return;
    yaw -= (e.clientX - lastX) * 0.008;
    pitch = Math.max(-1.4, Math.min(1.4, pitch + (e.clientY - lastY) * 0.008));
    lastX = e.clientX;
    lastY = e.clientY;
    requestFrame();
  });
  const endDrag = () => {
    dragPointer = undefined;
  };
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      zoom = Math.max(0.25, Math.min(5, zoom * (e.deltaY < 0 ? 1.09 : 0.91)));
      requestFrame();
    },
    { passive: false },
  );

  wireBtn.addEventListener("click", () => {
    wireframe = !wireframe;
    wireBtn.setAttribute("aria-pressed", String(wireframe));
    requestFrame();
  });
  spinBtn.addEventListener("click", () => {
    autoSpin = !autoSpin;
    spinBtn.setAttribute("aria-pressed", String(autoSpin));
    stopSpin();
    if (autoSpin) {
      lastSpinTime = performance.now();
    }
    requestFrame();
  });
  resetBtn.addEventListener("click", () => {
    yaw = 0.72;
    pitch = 0.42;
    zoom = 1.0;
    requestFrame();
  });

  const resizeObserver = new ResizeObserver(requestFrame);
  resizeObserver.observe(stage);
  const themeObserver = new MutationObserver(requestFrame);
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "style"],
  });
  requestFrame();

  return {
    setVisible(next: boolean) {
      paneVisible = next;
      if (!next) {
        stopSpin();
        if (rafId !== undefined) {
          cancelAnimationFrame(rafId);
          rafId = undefined;
        }
      } else {
        if (autoSpin) lastSpinTime = performance.now();
        requestFrame();
      }
    },
    dispose() {
      stopSpin();
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      themeObserver.disconnect();
    },
  };
}
