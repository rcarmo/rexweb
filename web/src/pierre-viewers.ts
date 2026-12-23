/**
 * Lazy-loaded Markdown + Mermaid (Pele) + Syntax Highlighting (@pierre/highlights)
 * and File Browser (@pierre/trees) viewers for rexweb viewer panes.
 */

import {
  codeToHtml,
  init as initHighlights,
  isSupportedLanguage,
  type Theme,
} from "@pierre/highlights/core";
import { FileTree, type FileTreeIconConfig } from "@pierre/trees";
import {
  createDomRenderer,
  createHtmlRenderer,
  escapeHtml,
  type CodeHighlighterPlugin,
  type CodeOptions,
  type HtmlOptions,
} from "@pierre/words/html";
import { createMermaidPlugin } from "@pierre/words/mermaid";
import { render as renderPele } from "pele";

export interface ViewerStageHandle {
  setVisible(visible: boolean): void;
  refreshTargets?(): void;
  dispose(): void;
}

export interface ViewerTargetBlock {
  id: string;
  label: string;
}

export type ViewerOpenMode = "auto" | "split" | "tab";

export interface ViewerBlockBridge {
  getTargetCandidates(): ViewerTargetBlock[];
  openInOtherBlock(
    targetPath: string,
    mode: ViewerOpenMode,
    explicitTargetBlockId?: string,
  ): void;
  openInCurrentBlock?(targetPath: string, tree?: boolean): void;
}

export interface FileTreeViewerOptions {
  targetBlock?: string;
  filter?: string;
  depth?: number;
}

const MAX_MARKDOWN_BYTES = 16 * 1024 * 1024;
const MAX_CODE_BYTES = 2 * 1024 * 1024;
const utf8Decoder = new TextDecoder();

let highlightsReadyPromise: Promise<void> | undefined;

export function ensureHighlightsReady(
  precompiled?: WebAssembly.Module,
): Promise<void> {
  if (precompiled) {
    initHighlights(precompiled);
    highlightsReadyPromise = Promise.resolve();
    return highlightsReadyPromise;
  }
  if (!highlightsReadyPromise) {
    highlightsReadyPromise = (async () => {
      const url = new URL("static/js/highlights.wasm", document.baseURI).href;
      const resp = await fetch(url);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} loading highlights.wasm`);
      }
      const mod =
        typeof WebAssembly.compileStreaming === "function"
          ? await WebAssembly.compileStreaming(resp)
          : await WebAssembly.compile(await resp.arrayBuffer());
      initHighlights(mod);
    })().catch((err) => {
      highlightsReadyPromise = undefined;
      throw err;
    });
  }
  return highlightsReadyPromise;
}

/**
 * `@pierre/highlights` CSS-palette theme mapped directly onto Kintsugi's
 * `--syntax-*` and `--ansi-*` custom properties (adapted from
 * `rcarmo/kintsugi` `packages/syntax/src/theme.ts`), so Markdown code fences
 * and standalone source files recolour instantaneously across all 12 Kintsugi
 * themes without re-lexing.
 */
export const KINTSUGI_SYNTAX_THEME: Theme = {
  name: "kintsugi",
  appearance: "dark",
  style: {
    foreground: "foreground",
    background: "background",
    players: [{ selection: "selection" }],
    "terminal.ansi.black": "ansi-black",
    "terminal.ansi.red": "ansi-red",
    "terminal.ansi.green": "ansi-green",
    "terminal.ansi.yellow": "ansi-yellow",
    "terminal.ansi.blue": "ansi-blue",
    "terminal.ansi.magenta": "ansi-magenta",
    "terminal.ansi.cyan": "ansi-cyan",
    "terminal.ansi.white": "ansi-white",
    "terminal.ansi.bright_black": "ansi-bright-black",
    "terminal.ansi.bright_red": "ansi-bright-red",
    "terminal.ansi.bright_green": "ansi-bright-green",
    "terminal.ansi.bright_yellow": "ansi-bright-yellow",
    "terminal.ansi.bright_blue": "ansi-bright-blue",
    "terminal.ansi.bright_magenta": "ansi-bright-magenta",
    "terminal.ansi.bright_cyan": "ansi-bright-cyan",
    "terminal.ansi.bright_white": "ansi-bright-white",
    syntax: {
      attribute: "attribute",
      boolean: "literal",
      comment: "comment",
      constant: "constant",
      "constant.builtin": "literal",
      constructor: "type",
      "diff.plus": "diff-plus",
      "diff.minus": "diff-minus",
      emphasis: { color: "string", font_style: "italic" },
      "emphasis.strong": { color: "keyword", font_weight: 700 },
      enum: "type",
      function: "function",
      keyword: "keyword",
      label: "attribute",
      link_uri: "link",
      link_text: "link",
      namespace: "type",
      number: "number",
      operator: "punctuation",
      preproc: "keyword",
      property: "attribute",
      "property.json_key": "attribute",
      punctuation: "punctuation",
      "punctuation.list_marker": "attribute",
      "punctuation.markup": "keyword",
      selector: "tag",
      "selector.class": "attribute",
      "selector.id": "attribute",
      "selector.pseudo": "attribute",
      string: "string",
      "string.escape": "string-expression",
      "string.special.symbol": "constant",
      "text.literal": "string",
      tag: "tag",
      title: { color: "keyword", font_weight: 700 },
      type: "type",
      variable: "variable",
      variant: "type",
    },
  },
  cssVariables: {
    prefix: "--syntax-",
    defaults: {
      foreground: "var(--text)",
      background: "transparent",
      selection: "var(--selection-bg)",
      "string-expression": "var(--syntax-string)",
      "diff-plus": "var(--success)",
      "diff-minus": "var(--danger)",
      "ansi-black": "var(--ansi-black)",
      "ansi-red": "var(--ansi-red)",
      "ansi-green": "var(--ansi-green)",
      "ansi-yellow": "var(--ansi-yellow)",
      "ansi-blue": "var(--ansi-blue)",
      "ansi-magenta": "var(--ansi-magenta)",
      "ansi-cyan": "var(--ansi-cyan)",
      "ansi-white": "var(--ansi-white)",
      "ansi-bright-black": "var(--ansi-bright-black)",
      "ansi-bright-red": "var(--ansi-bright-red)",
      "ansi-bright-green": "var(--ansi-bright-green)",
      "ansi-bright-yellow": "var(--ansi-bright-yellow)",
      "ansi-bright-blue": "var(--ansi-bright-blue)",
      "ansi-bright-magenta": "var(--ansi-bright-magenta)",
      "ansi-bright-cyan": "var(--ansi-bright-cyan)",
      "ansi-bright-white": "var(--ansi-bright-white)",
    },
  },
};

export function createPierreCodePlugin(): CodeHighlighterPlugin {
  const highlight = ({ code, language }: CodeOptions): string | null => {
    const lang = language.trim().toLowerCase();
    if (!lang || !isSupportedLanguage(lang)) return null;
    const html = utf8Decoder.decode(
      codeToHtml(code, { theme: KINTSUGI_SYNTAX_THEME, lang }),
    );
    const start = html.indexOf("<code>");
    const end = html.lastIndexOf("</code>");
    if (start < 0 || end < 0) return null;
    return html.slice(start + 6, end);
  };
  return { highlight };
}

const pierreCodePlugin = createPierreCodePlugin();

const mermaidPlugin = createMermaidPlugin({ render: renderPele });

function isExternalOrHashUrl(url: string): boolean {
  return (
    url.startsWith("#") ||
    /^(?:https?:|mailto:|tel:)/i.test(url) ||
    url.startsWith("//")
  );
}

function makeSafeUrlTransform(baseCapabilitySrc: string) {
  let baseResolved: URL | undefined;
  try {
    baseResolved = new URL(
      baseCapabilitySrc,
      typeof document !== "undefined" ? document.baseURI : "http://localhost/",
    );
  } catch {
    baseResolved = undefined;
  }

  return (url: string, key: "href" | "src"): string | null => {
    const trimmed = url.trim();
    if (!trimmed) return null;
    if (/^(?:javascript|vbscript|file):/i.test(trimmed)) return null;
    if (/^data:/i.test(trimmed)) {
      return key === "src" &&
        /^data:image\/(?:png|jpeg|gif|webp|avif);base64,/i.test(trimmed)
        ? trimmed
        : null;
    }
    if (isExternalOrHashUrl(trimmed)) return trimmed;
    if (key === "src" && baseResolved) {
      try {
        return new URL(trimmed, baseResolved).href;
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  };
}

export function renderMarkdownHtml(
  markdown: string,
  baseSrc = "http://localhost/viewer/t/doc.md",
): string {
  const renderer = createHtmlRenderer({
    math: true,
    cjk: true,
    lineNumbers: true,
    controls: { code: { copy: true, download: false } },
    plugins: {
      code: pierreCodePlugin,
      mermaid: mermaidPlugin,
    },
    urlTransform: makeSafeUrlTransform(baseSrc),
  });
  try {
    return renderer.render(markdown, false, false).html;
  } finally {
    renderer.dispose();
  }
}

export function resolveRelativeWorkspacePath(
  currentFilePath: string,
  relHref: string,
): string | null {
  const cleanHref = relHref.split("#")[0]?.split("?")[0]?.trim() ?? "";
  if (!cleanHref || isExternalOrHashUrl(cleanHref)) return null;

  const isAbsBase = currentFilePath.startsWith("/");
  const baseParts = currentFilePath.split("/").filter(Boolean);
  baseParts.pop(); // directory containing currentFilePath

  for (const part of cleanHref.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (baseParts.length === 0 && !isAbsBase) return null;
      baseParts.pop();
    } else {
      baseParts.push(part);
    }
  }
  const joined = baseParts.join("/");
  if (isAbsBase) return "/" + joined;
  return joined || ".";
}

export function mountMarkdownViewer(
  container: HTMLElement,
  src: string,
  filePath: string,
  onSummary: (summary: string) => void,
  bridge?: ViewerBlockBridge,
): ViewerStageHandle {
  let disposed = false;
  const abortController = new AbortController();

  const stage = document.createElement("div");
  stage.className = "viewer-stage -markdown";
  const statusEl = document.createElement("div");
  statusEl.className = "stl-loading";
  statusEl.textContent = "Loading Markdown…";
  stage.append(statusEl);
  container.append(stage);

  let domRenderer: ReturnType<typeof createDomRenderer> | undefined;

  const htmlOptions: HtmlOptions = {
    math: true,
    cjk: true,
    lineNumbers: true,
    controls: { code: { copy: true, download: false } },
    plugins: {
      code: pierreCodePlugin,
      mermaid: mermaidPlugin,
    },
    urlTransform: makeSafeUrlTransform(src),
  };

  void (async () => {
    try {
      const [response] = await Promise.all([
        fetch(src, { signal: abortController.signal }),
        ensureHighlightsReady(),
      ]);
      if (disposed) return;
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} loading Markdown`);
      }
      const bytes = await response.arrayBuffer();
      if (disposed) return;
      if (bytes.byteLength > MAX_MARKDOWN_BYTES) {
        throw new Error("Markdown file exceeds 16 MiB viewer limit");
      }
      const sourceText = utf8Decoder.decode(bytes);
      const lineCount =
        sourceText.length === 0 ? 0 : sourceText.split("\n").length;
      onSummary(`${lineCount} ${lineCount === 1 ? "line" : "lines"}`);

      statusEl.remove();
      const article = document.createElement("article");
      article.className = "markdown-document pele";
      stage.append(article);

      domRenderer = createDomRenderer(article, htmlOptions);
      domRenderer.connect();
      domRenderer.update(sourceText, false, false, false);

      article.addEventListener("click", (ev) => {
        const anchor = (ev.target as Element | null)?.closest?.("a");
        if (!anchor) return;
        const rawHref = anchor.getAttribute("href")?.trim();
        if (!rawHref) return;
        if (rawHref.startsWith("#")) {
          ev.preventDefault();
          const id = decodeURIComponent(rawHref.slice(1));
          const target = article.querySelector(`#${CSS.escape(id)}`);
          target?.scrollIntoView({ behavior: "smooth", block: "start" });
          return;
        }
        if (
          /^(?:https?:|mailto:|tel:)/i.test(rawHref) ||
          rawHref.startsWith("//")
        ) {
          ev.preventDefault();
          window.open(rawHref, "_blank", "noopener,noreferrer");
          return;
        }
        const resolved = resolveRelativeWorkspacePath(filePath, rawHref);
        if (resolved && bridge) {
          ev.preventDefault();
          if (ev.metaKey || ev.ctrlKey || !bridge.openInCurrentBlock) {
            bridge.openInOtherBlock(
              resolved,
              ev.metaKey || ev.ctrlKey ? "split" : "auto",
            );
          } else {
            bridge.openInCurrentBlock(resolved);
          }
        }
      });
    } catch (err) {
      if (disposed) return;
      statusEl.textContent = `Could not load Markdown: ${err instanceof Error ? err.message : String(err)}`;
    }
  })();

  return {
    setVisible() {},
    dispose() {
      disposed = true;
      abortController.abort();
      domRenderer?.disconnect();
    },
  };
}

function inferCodeLanguage(filePath: string): string {
  const base = (filePath.split("/").pop() ?? "").toLowerCase();
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  if (base === "dockerfile" || base === "containerfile") return "dockerfile";
  if (base === "justfile") return "just";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return "text";
  const ext = base.slice(dot + 1);
  if (ext === "mjs" || ext === "cjs") return "js";
  if (ext === "mts" || ext === "cts") return "ts";
  if (ext === "yml") return "yaml";
  if (ext === "mk") return "makefile";
  return ext || "text";
}

export function mountCodeViewer(
  container: HTMLElement,
  src: string,
  filePath: string,
  onSummary: (summary: string) => void,
): ViewerStageHandle {
  let disposed = false;
  const abortController = new AbortController();

  const stage = document.createElement("div");
  stage.className = "viewer-stage -code";
  const statusEl = document.createElement("div");
  statusEl.className = "stl-loading";
  statusEl.textContent = "Loading source…";
  stage.append(statusEl);
  container.append(stage);

  void (async () => {
    try {
      const [response] = await Promise.all([
        fetch(src, { signal: abortController.signal }),
        ensureHighlightsReady(),
      ]);
      if (disposed) return;
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} loading file`);
      }
      const bytes = await response.arrayBuffer();
      if (disposed) return;
      if (bytes.byteLength > MAX_CODE_BYTES) {
        throw new Error("Source file exceeds 2 MiB syntax viewer limit");
      }
      const code = utf8Decoder.decode(bytes).replace(/\r\n?/g, "\n");
      const trimmedEnd = code.endsWith("\n") ? code.slice(0, -1) : code;
      const lineCount =
        trimmedEnd.length === 0 ? 1 : trimmedEnd.split("\n").length;
      const lang = inferCodeLanguage(filePath);
      onSummary(`${lineCount} ${lineCount === 1 ? "line" : "lines"}`);

      statusEl.remove();

      const wrapper = document.createElement("div");
      wrapper.className = "pierre-code-surface";

      const toolbar = document.createElement("div");
      toolbar.className = "pierre-code-header";
      const langLabel = document.createElement("span");
      langLabel.className = "pierre-code-lang";
      langLabel.textContent = lang;
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "pierre-code-copy";
      copyBtn.textContent = "Copy";
      copyBtn.addEventListener("click", () => {
        void navigator.clipboard?.writeText(code).then(() => {
          copyBtn.textContent = "Copied";
          setTimeout(() => {
            copyBtn.textContent = "Copy";
          }, 1200);
        });
      });
      toolbar.append(langLabel, copyBtn);

      const pre = document.createElement("pre");
      pre.className = "pierre-code-pre";
      const gutter = document.createElement("span");
      gutter.className = "pierre-code-gutter";
      gutter.setAttribute("aria-hidden", "true");
      let nums = "";
      for (let i = 1; i <= lineCount; i++) {
        nums += i === lineCount ? String(i) : `${i}\n`;
      }
      gutter.textContent = nums;

      const codeEl = document.createElement("code");
      codeEl.className = "pierre-code-body";
      if (isSupportedLanguage(lang)) {
        const html = utf8Decoder.decode(
          codeToHtml(trimmedEnd, { theme: KINTSUGI_SYNTAX_THEME, lang }),
        );
        const sIdx = html.indexOf("<code>");
        const eIdx = html.lastIndexOf("</code>");
        codeEl.innerHTML =
          sIdx >= 0 && eIdx > sIdx
            ? html.slice(sIdx + 6, eIdx)
            : escapeHtml(trimmedEnd);
      } else {
        codeEl.innerHTML = escapeHtml(trimmedEnd);
      }

      pre.append(gutter, codeEl);
      wrapper.append(toolbar, pre);
      stage.append(wrapper);
    } catch (err) {
      if (disposed) return;
      statusEl.textContent = `Could not load file: ${err instanceof Error ? err.message : String(err)}`;
    }
  })();

  return {
    setVisible() {},
    dispose() {
      disposed = true;
      abortController.abort();
    },
  };
}

interface TreeListingResponse {
  paths: string[];
  unloaded_directories?: string[];
}

export function joinDirectoryViewerPath(
  baseDir: string,
  relItemPath: string,
): string {
  const cleanItem = relItemPath.replace(/^\/+/, "").replace(/\/+$/, "");
  const trimmedBase = baseDir.trim();
  if (!trimmedBase || trimmedBase === ".") return cleanItem || ".";
  const cleanBase = trimmedBase.replace(/\/+$/, "");
  if (!cleanBase) return cleanItem ? `/${cleanItem}` : "/";
  if (!cleanItem) return cleanBase;
  return `${cleanBase}/${cleanItem}`;
}

export function parentDirectoryViewerPath(baseDir: string): string | null {
  const trimmed = baseDir.trim();
  if (!trimmed || trimmed === "." || trimmed === "/") return null;
  const clean = trimmed.replace(/\/+$/, "");
  if (!clean) return null;
  const isAbs = clean.startsWith("/");
  const parts = clean.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  parts.pop();
  if (isAbs) return parts.length === 0 ? "/" : "/" + parts.join("/");
  return parts.length === 0 ? "." : parts.join("/");
}

export type TreeItemVisualKind =
  | "folder"
  | "cad"
  | "markdown"
  | "code"
  | "config"
  | "web"
  | "image"
  | "pdf"
  | "media"
  | "file";

const CAD_EXTS = [
  "stl",
  "step",
  "stp",
  "p21",
  "iges",
  "igs",
  "obj",
  "glb",
  "gltf",
  "ply",
] as const;
const MARKDOWN_EXTS = ["md", "markdown", "mdown", "mkd", "mdx"] as const;
const CODE_EXTS = [
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "go",
  "rs",
  "py",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "hpp",
  "java",
  "kt",
  "swift",
  "rb",
  "php",
  "lua",
  "zig",
  "sh",
  "bash",
  "zsh",
  "fish",
  "sql",
  "graphql",
  "gql",
  "proto",
  "mk",
] as const;
const CONFIG_EXTS = [
  "json",
  "jsonc",
  "yaml",
  "yml",
  "toml",
  "ini",
  "conf",
  "cfg",
  "env",
  "lock",
  "xml",
] as const;
const WEB_EXTS = ["html", "htm", "xhtml", "css", "scss", "less"] as const;
const IMAGE_EXTS = [
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "svg",
  "bmp",
  "ico",
] as const;
const PDF_EXTS = ["pdf"] as const;
const MEDIA_EXTS = [
  "mp4",
  "m4v",
  "webm",
  "ogv",
  "mov",
  "mp3",
  "wav",
  "ogg",
  "flac",
  "m4a",
  "aac",
] as const;

const CODE_FILENAMES = [
  "makefile",
  "gnumakefile",
  "dockerfile",
  "containerfile",
  "justfile",
] as const;
const CONFIG_FILENAMES = [
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".env",
] as const;

const EXT_KIND_MAP = new Map<string, TreeItemVisualKind>();
for (const ext of CAD_EXTS) EXT_KIND_MAP.set(ext, "cad");
for (const ext of MARKDOWN_EXTS) EXT_KIND_MAP.set(ext, "markdown");
for (const ext of CODE_EXTS) EXT_KIND_MAP.set(ext, "code");
for (const ext of CONFIG_EXTS) EXT_KIND_MAP.set(ext, "config");
for (const ext of WEB_EXTS) EXT_KIND_MAP.set(ext, "web");
for (const ext of IMAGE_EXTS) EXT_KIND_MAP.set(ext, "image");
for (const ext of PDF_EXTS) EXT_KIND_MAP.set(ext, "pdf");
for (const ext of MEDIA_EXTS) EXT_KIND_MAP.set(ext, "media");

const FILENAME_KIND_MAP = new Map<string, TreeItemVisualKind>();
for (const name of CODE_FILENAMES) FILENAME_KIND_MAP.set(name, "code");
for (const name of CONFIG_FILENAMES) FILENAME_KIND_MAP.set(name, "config");

const ROW_KIND_ATTRS: Readonly<
  Record<TreeItemVisualKind, { readonly "data-rex-kind": TreeItemVisualKind }>
> = {
  folder: Object.freeze({ "data-rex-kind": "folder" }),
  cad: Object.freeze({ "data-rex-kind": "cad" }),
  markdown: Object.freeze({ "data-rex-kind": "markdown" }),
  code: Object.freeze({ "data-rex-kind": "code" }),
  config: Object.freeze({ "data-rex-kind": "config" }),
  web: Object.freeze({ "data-rex-kind": "web" }),
  image: Object.freeze({ "data-rex-kind": "image" }),
  pdf: Object.freeze({ "data-rex-kind": "pdf" }),
  media: Object.freeze({ "data-rex-kind": "media" }),
  file: Object.freeze({ "data-rex-kind": "file" }),
};

export function classifyTreeItemKind(
  itemPath: string,
  isDirectory: boolean,
): TreeItemVisualKind {
  if (isDirectory) return "folder";
  const clean = itemPath.endsWith("/") ? itemPath.slice(0, -1) : itemPath;
  const base = clean.slice(clean.lastIndexOf("/") + 1).toLowerCase();
  const byName = FILENAME_KIND_MAP.get(base);
  if (byName) return byName;
  const dot = base.lastIndexOf(".");
  if (dot >= 0) {
    const byExt = EXT_KIND_MAP.get(base.slice(dot + 1));
    if (byExt) return byExt;
  }
  return "file";
}

const REX_TREE_ICON_SPRITE = `<svg data-icon-sprite aria-hidden="true" width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden">
  <symbol id="rex-tree-folder" viewBox="0 0 24 24">
    <path d="M3 6.5A2 2 0 0 1 5 4.5h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-11Z"/>
  </symbol>
  <symbol id="rex-tree-folder-open" viewBox="0 0 24 24">
    <path d="M3 18.5V6.5a2 2 0 0 1 2-2h3.8l2 2H19a2 2 0 0 1 2 2v2H6.2a2 2 0 0 0-1.9 1.37L3 18.5Zm0 0h15.6a2 2 0 0 0 1.9-1.37l1.2-4.63H6.2"/>
  </symbol>
  <symbol id="rex-tree-cad" viewBox="0 0 24 24">
    <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/>
    <path d="m12 12 8-4.5M12 12v9M12 12 4 7.5"/>
  </symbol>
  <symbol id="rex-tree-markdown" viewBox="0 0 24 24">
    <rect x="3" y="5" width="18" height="14" rx="2"/>
    <path d="M6.5 15V9l2.5 3 2.5-3v6M16.5 9v6m-2-2 2 2 2-2"/>
  </symbol>
  <symbol id="rex-tree-code" viewBox="0 0 24 24">
    <path d="m8 8-4 4 4 4m8-8 4 4-4 4m-2-12-4 16"/>
  </symbol>
  <symbol id="rex-tree-config" viewBox="0 0 24 24">
    <path d="M8 4H6.5A2.5 2.5 0 0 0 4 6.5v3A2.5 2.5 0 0 1 1.5 12 2.5 2.5 0 0 1 4 14.5v3A2.5 2.5 0 0 0 6.5 20H8m8-16h1.5A2.5 2.5 0 0 1 20 6.5v3a2.5 2.5 0 0 0 2.5 2.5 2.5 2.5 0 0 0-2.5 2.5v3a2.5 2.5 0 0 1-2.5 2.5H16"/>
  </symbol>
  <symbol id="rex-tree-web" viewBox="0 0 24 24">
    <rect x="3" y="4" width="18" height="16" rx="2"/>
    <path d="M3 9h18"/>
  </symbol>
  <symbol id="rex-tree-image" viewBox="0 0 24 24">
    <rect x="3" y="4" width="18" height="16" rx="2"/>
    <circle cx="8.5" cy="9.5" r="1.5"/>
    <path d="m21 15-5-5L5 20"/>
  </symbol>
  <symbol id="rex-tree-pdf" viewBox="0 0 24 24">
    <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6Z"/>
    <path d="M14 3v6h6M8 15v-4h2.2a1.5 1.5 0 0 1 0 3H8"/>
  </symbol>
  <symbol id="rex-tree-media" viewBox="0 0 24 24">
    <rect x="3" y="5" width="18" height="14" rx="2"/>
    <path d="m10 9 6 3-6 3V9Z"/>
  </symbol>
  <symbol id="rex-tree-file" viewBox="0 0 24 24">
    <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6Z"/>
    <path d="M14 3v6h6M8 13h8M8 17h5"/>
  </symbol>
  <symbol id="rex-tree-chevron" viewBox="0 0 24 24">
    <path d="m8 10 4 4 4-4"/>
  </symbol>
  <symbol id="rex-tree-lock" viewBox="0 0 24 24">
    <rect x="5" y="11" width="14" height="10" rx="2"/>
    <path d="M8 11V7a4 4 0 0 1 8 0v4"/>
  </symbol>
  <symbol id="rex-tree-dot" viewBox="0 0 24 24">
    <circle cx="12" cy="12" r="3"/>
  </symbol>
</svg>`;

const ICON_REF = (name: string) =>
  Object.freeze({ name, viewBox: "0 0 24 24" });

const REX_TREE_ICONS: FileTreeIconConfig = (() => {
  const byFileExtension: Record<string, { name: string; viewBox: string }> = {};
  const byFileName: Record<string, { name: string; viewBox: string }> = {};
  const kindIcon: Record<
    Exclude<TreeItemVisualKind, "folder">,
    { name: string; viewBox: string }
  > = {
    cad: ICON_REF("rex-tree-cad"),
    markdown: ICON_REF("rex-tree-markdown"),
    code: ICON_REF("rex-tree-code"),
    config: ICON_REF("rex-tree-config"),
    web: ICON_REF("rex-tree-web"),
    image: ICON_REF("rex-tree-image"),
    pdf: ICON_REF("rex-tree-pdf"),
    media: ICON_REF("rex-tree-media"),
    file: ICON_REF("rex-tree-file"),
  };
  for (const [ext, kind] of EXT_KIND_MAP) {
    if (kind !== "folder") byFileExtension[ext] = kindIcon[kind];
  }
  for (const [name, kind] of FILENAME_KIND_MAP) {
    if (kind !== "folder") byFileName[name] = kindIcon[kind];
  }
  return {
    set: "none",
    colored: false,
    spriteSheet: REX_TREE_ICON_SPRITE,
    folder: {
      closed: ICON_REF("rex-tree-folder"),
      open: ICON_REF("rex-tree-folder-open"),
    },
    remap: {
      "file-tree-icon-file": kindIcon.file,
      "file-tree-icon-chevron": ICON_REF("rex-tree-chevron"),
      "file-tree-icon-lock": ICON_REF("rex-tree-lock"),
      "file-tree-icon-dot": ICON_REF("rex-tree-dot"),
    },
    byFileName,
    byFileExtension,
  };
})();

const REX_TREE_SHADOW_CSS = `
  :host {
    width: 100%;
    height: 100%;
    background: var(--surface);
    color: var(--text);
    font-family: var(--sans, system-ui, sans-serif);
    --trees-accent-override: var(--accent);
    --trees-fg-override: var(--text);
    --trees-fg-muted-override: var(--muted);
    --trees-bg-override: var(--surface);
    --trees-bg-muted-override: var(--hover);
    --trees-input-bg-override: var(--raised);
    --trees-border-color-override: var(--line);
    --trees-indent-guide-bg-override: color-mix(in srgb, var(--line) 85%, var(--muted));
    --trees-focus-ring-color-override: var(--accent);
    --trees-search-fg-override: var(--text);
    --trees-search-bg-override: var(--raised);
    --trees-scrollbar-thumb-override: color-mix(in srgb, var(--muted) 42%, transparent);
    --trees-selected-fg-override: var(--text);
    --trees-selected-bg-override: var(--accent-soft);
    --trees-selected-focused-border-color-override: var(--accent);
    --trees-status-added-override: var(--success);
    --trees-status-untracked-override: var(--success);
    --trees-status-modified-override: var(--ansi-cyan);
    --trees-status-renamed-override: var(--warning);
    --trees-status-deleted-override: var(--danger);
    --trees-status-ignored-override: var(--muted);
    --trees-padding-inline-override: 8px;
  }
  [data-item-section="icon"],
  [data-item-section="action"],
  [data-item-section="lock"] {
    fill: none;
    color: var(--muted);
  }
  [data-item-section="icon"] svg,
  [data-item-section="action"] svg,
  [data-item-section="lock"] svg {
    fill: none;
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  [data-rex-kind="folder"] > [data-item-section="icon"] {
    color: var(--accent);
  }
  [data-rex-kind="cad"] > [data-item-section="icon"] {
    color: var(--ansi-cyan);
  }
  [data-rex-kind="markdown"] > [data-item-section="icon"] {
    color: var(--ansi-blue);
  }
  [data-rex-kind="code"] > [data-item-section="icon"] {
    color: var(--ansi-green);
  }
  [data-rex-kind="config"] > [data-item-section="icon"] {
    color: var(--ansi-yellow);
  }
  [data-rex-kind="web"] > [data-item-section="icon"],
  [data-rex-kind="image"] > [data-item-section="icon"] {
    color: var(--ansi-magenta);
  }
  [data-rex-kind="pdf"] > [data-item-section="icon"],
  [data-rex-kind="media"] > [data-item-section="icon"] {
    color: var(--ansi-red);
  }
  [data-rex-kind="file"] > [data-item-section="icon"] {
    color: var(--muted);
  }
  [data-type="item"][data-item-selected="true"] > [data-item-section="icon"] {
    color: var(--accent);
  }
`;

export function mountFileTreeViewer(
  container: HTMLElement,
  src: string,
  baseDir: string,
  onSummary: (summary: string) => void,
  bridge: ViewerBlockBridge,
  options?: FileTreeViewerOptions,
): ViewerStageHandle {
  let disposed = false;
  const abortController = new AbortController();

  const stage = document.createElement("div");
  stage.className = "viewer-stage -tree";

  const navBar = document.createElement("div");
  navBar.className = "pierre-tree-nav";

  const upBtn = document.createElement("button");
  upBtn.type = "button";
  upBtn.className = "pierre-tree-up";
  const parentPath = parentDirectoryViewerPath(baseDir);
  upBtn.disabled = !parentPath || !bridge.openInCurrentBlock;
  upBtn.title = parentPath ? `Up to ${parentPath}` : "At root directory";
  upBtn.setAttribute("aria-label", "Parent directory");
  upBtn.innerHTML =
    '<svg class="icon" aria-hidden="true"><use href="#icon-up"></use></svg>';
  upBtn.addEventListener("click", () => {
    if (parentPath && bridge.openInCurrentBlock) {
      bridge.openInCurrentBlock(parentPath, true);
    }
  });

  const normalizedDir = baseDir.trim() || ".";
  const crumbBtn = document.createElement("button");
  crumbBtn.type = "button";
  crumbBtn.className = "pierre-tree-crumb";
  crumbBtn.dataset.path = normalizedDir;
  crumbBtn.disabled = !bridge.openInCurrentBlock;
  crumbBtn.title = bridge.openInCurrentBlock
    ? `Current directory: ${normalizedDir} (click to change path)`
    : normalizedDir;
  crumbBtn.setAttribute("aria-label", `Directory ${normalizedDir}`);
  const crumbIcon = document.createElementNS(
    "http://www.w3.org/2000/svg",
    "svg",
  );
  crumbIcon.setAttribute("class", "icon");
  crumbIcon.setAttribute("aria-hidden", "true");
  const crumbUse = document.createElementNS(
    "http://www.w3.org/2000/svg",
    "use",
  );
  crumbUse.setAttribute("href", "#icon-folder-tree");
  crumbIcon.append(crumbUse);
  const crumbLabel = document.createElement("span");
  crumbLabel.className = "pierre-tree-crumb-label";
  crumbLabel.textContent = normalizedDir === "." ? "./" : normalizedDir;
  crumbBtn.append(crumbIcon, crumbLabel);

  const pathForm = document.createElement("form");
  pathForm.className = "pierre-tree-path-form";
  pathForm.hidden = true;

  const pathInput = document.createElement("input");
  pathInput.type = "text";
  pathInput.className = "pierre-tree-path";
  pathInput.value = normalizedDir;
  pathInput.spellcheck = false;
  pathInput.autocomplete = "off";
  pathInput.placeholder = "Directory path…";
  pathInput.setAttribute("aria-label", "Directory path");
  pathForm.append(pathInput);

  const closePathEditor = (resetValue: boolean) => {
    if (resetValue) pathInput.value = normalizedDir;
    pathForm.hidden = true;
    crumbBtn.hidden = false;
  };

  crumbBtn.addEventListener("click", () => {
    if (!bridge.openInCurrentBlock) return;
    crumbBtn.hidden = true;
    pathForm.hidden = false;
    pathInput.value = normalizedDir;
    pathInput.focus();
    pathInput.select();
  });

  pathForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const nextDir = pathInput.value.trim() || ".";
    closePathEditor(false);
    bridge.openInCurrentBlock?.(nextDir, true);
  });

  pathInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closePathEditor(true);
      crumbBtn.focus();
    }
  });

  pathInput.addEventListener("blur", () => {
    if (!pathForm.hidden) closePathEditor(true);
  });

  const targetWrap = document.createElement("div");
  targetWrap.className = "pierre-tree-target-wrap";

  const targetSelect = document.createElement("select");
  targetSelect.className = "pierre-tree-target";
  targetSelect.setAttribute("aria-label", "Target viewer pane");
  targetSelect.title = "Choose where clicked files open";

  const targetArrow = document.createElementNS(
    "http://www.w3.org/2000/svg",
    "svg",
  );
  targetArrow.setAttribute("class", "icon pierre-tree-select-arrow");
  targetArrow.setAttribute("aria-hidden", "true");
  const targetArrowUse = document.createElementNS(
    "http://www.w3.org/2000/svg",
    "use",
  );
  targetArrowUse.setAttribute("href", "#icon-chevron");
  targetArrow.append(targetArrowUse);
  targetWrap.append(targetSelect, targetArrow);

  let userChangedTarget = false;
  targetSelect.addEventListener("change", () => {
    userChangedTarget = true;
  });

  const resolveConfiguredTargetValue = (
    candidates: ViewerTargetBlock[],
    configured: string | undefined,
  ): string | undefined => {
    const raw = configured?.trim();
    if (!raw) return undefined;
    const lower = raw.toLowerCase();
    if (lower === "auto" || lower === "split" || lower === "tab") return lower;
    const idx = candidates.findIndex(
      (c) =>
        c.id === raw || c.id.endsWith(raw) || c.label.toLowerCase() === lower,
    );
    if (idx === 0) return "auto";
    if (idx > 0) return `block:${candidates[idx].id}`;
    return undefined;
  };

  const syncTargetOptions = () => {
    const prev = targetSelect.value;
    const candidates = bridge.getTargetCandidates();
    targetSelect.replaceChildren();

    const autoOpt = document.createElement("option");
    autoOpt.value = "auto";
    autoOpt.textContent =
      candidates.length > 0 ? `→ ${candidates[0].label}` : "→ Auto (split)";
    targetSelect.append(autoOpt);

    for (const cand of candidates.slice(1)) {
      const opt = document.createElement("option");
      opt.value = `block:${cand.id}`;
      opt.textContent = `→ ${cand.label}`;
      targetSelect.append(opt);
    }

    const splitOpt = document.createElement("option");
    splitOpt.value = "split";
    splitOpt.textContent =
      candidates.length > 0 ? "New split" : "Always new split";
    const tabOpt = document.createElement("option");
    tabOpt.value = "tab";
    tabOpt.textContent = candidates.length > 0 ? "New tab" : "Always new tab";
    targetSelect.append(splitOpt, tabOpt);

    const configuredVal = !userChangedTarget
      ? resolveConfiguredTargetValue(candidates, options?.targetBlock)
      : undefined;
    const desired = configuredVal || prev || "auto";
    if (Array.from(targetSelect.options).some((o) => o.value === desired)) {
      targetSelect.value = desired;
    } else {
      targetSelect.value = "auto";
    }
  };
  syncTargetOptions();

  navBar.append(upBtn, crumbBtn, pathForm, targetWrap);

  const toolbar = document.createElement("div");
  toolbar.className = "pierre-tree-toolbar";

  const searchWrap = document.createElement("div");
  searchWrap.className = "pierre-tree-search-wrap";

  const searchIcon = document.createElementNS(
    "http://www.w3.org/2000/svg",
    "svg",
  );
  searchIcon.setAttribute("class", "icon pierre-tree-search-icon");
  searchIcon.setAttribute("aria-hidden", "true");
  const searchIconUse = document.createElementNS(
    "http://www.w3.org/2000/svg",
    "use",
  );
  searchIconUse.setAttribute("href", "#icon-search");
  searchIcon.append(searchIconUse);

  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.className = "pierre-tree-search";
  searchInput.spellcheck = false;
  searchInput.autocomplete = "off";
  searchInput.placeholder = "Filter files…";
  searchInput.setAttribute("aria-label", "Filter files");
  if (options?.filter) {
    searchInput.value = options.filter;
  }

  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "pierre-tree-clear";
  clearBtn.hidden = !searchInput.value;
  clearBtn.title = "Clear filter";
  clearBtn.setAttribute("aria-label", "Clear filter");
  clearBtn.innerHTML =
    '<svg class="icon" aria-hidden="true"><use href="#icon-close"></use></svg>';

  searchWrap.append(searchIcon, searchInput, clearBtn);
  toolbar.append(searchWrap);

  const treeBody = document.createElement("div");
  treeBody.className = "pierre-tree-body";
  const statusEl = document.createElement("div");
  statusEl.className = "stl-loading";
  statusEl.textContent = "Loading directory…";
  treeBody.append(statusEl);

  stage.append(navBar, toolbar, treeBody);
  container.append(stage);

  let tree: FileTree | undefined;
  let loadConn: { dispose(): void } | undefined;

  const syncFilterState = () => {
    const q = searchInput.value.trim();
    clearBtn.hidden = searchInput.value.length === 0;
    tree?.setSearch(q.length > 0 ? q : null);
  };

  searchInput.addEventListener("input", syncFilterState);
  searchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && searchInput.value) {
      ev.preventDefault();
      ev.stopPropagation();
      searchInput.value = "";
      syncFilterState();
    }
  });
  clearBtn.addEventListener("click", () => {
    searchInput.value = "";
    syncFilterState();
    searchInput.focus();
  });

  const dispatchOpen = (itemRelPath: string, overrideMode?: ViewerOpenMode) => {
    const fullPath = joinDirectoryViewerPath(baseDir, itemRelPath);
    if (overrideMode) {
      bridge.openInOtherBlock(fullPath, overrideMode);
      return;
    }
    const sel = targetSelect.value;
    if (sel.startsWith("block:")) {
      bridge.openInOtherBlock(fullPath, "auto", sel.slice(6));
    } else if (sel === "split" || sel === "tab") {
      bridge.openInOtherBlock(fullPath, sel);
    } else {
      bridge.openInOtherBlock(fullPath, "auto");
    }
  };

  const buildTreeUrl = (sub?: string): string => {
    const resolved = new URL(src, document.baseURI);
    resolved.searchParams.set("tree", "1");
    if (sub) resolved.searchParams.set("sub", sub);
    else resolved.searchParams.delete("sub");
    return resolved.href;
  };

  void (async () => {
    try {
      const resp = await fetch(buildTreeUrl(), {
        signal: abortController.signal,
      });
      if (disposed) return;
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} loading directory`);
      }
      const initial = (await resp.json()) as TreeListingResponse;
      if (disposed) return;

      statusEl.remove();
      const topCount = initial.paths.length;
      onSummary(`${topCount} ${topCount === 1 ? "item" : "items"}`);

      if (topCount === 0) {
        const empty = document.createElement("div");
        empty.className = "stl-loading";
        empty.textContent = "Directory is empty.";
        treeBody.append(empty);
        return;
      }

      tree = new FileTree({
        paths: initial.paths,
        unloadedDirectories: initial.unloaded_directories ?? [],
        flattenEmptyDirectories: false,
        density: "compact",
        stickyFolders: true,
        icons: REX_TREE_ICONS,
        getRowAttributes: (row) =>
          ROW_KIND_ATTRS[
            classifyTreeItemKind(row.path, row.kind === "directory")
          ],
        unsafeCSS: REX_TREE_SHADOW_CSS,
      });

      loadConn = tree.loadOnExpand(async (directory, { signal }) => {
        const subResp = await fetch(buildTreeUrl(directory), { signal });
        if (!subResp.ok) {
          throw new Error(`HTTP ${subResp.status} loading ${directory}`);
        }
        const subData = (await subResp.json()) as TreeListingResponse;
        return {
          paths: subData.paths,
          unloadedDirectories: subData.unloaded_directories ?? [],
        };
      });

      tree.render({ containerWrapper: treeBody });

      const expandToDepth = async (
        dirs: readonly string[],
        remaining: number,
      ) => {
        if (remaining <= 0 || disposed || !tree) return;
        for (const dirPath of dirs) {
          if (disposed || !tree) return;
          const handle = tree.getItem(dirPath);
          if (handle && "expand" in handle && !handle.isExpanded()) {
            handle.expand();
          }
        }
        for (let attempt = 0; attempt < 40 && !disposed && tree; attempt++) {
          const loading = dirs.some(
            (d) => tree?.getDirectoryLoadState(d) === "loading",
          );
          if (!loading) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        if (remaining <= 1 || disposed || !tree) return;
        const rows = tree.getVisibleRows(
          0,
          Math.max(0, tree.getVisibleCount() - 1),
        );
        const nextDirs = rows
          .filter((r) => r.kind === "directory" && !r.isExpanded)
          .map((r) => r.path);
        if (nextDirs.length > 0) {
          await expandToDepth(nextDirs, remaining - 1);
        }
      };

      if (
        options?.depth &&
        options.depth > 0 &&
        initial.unloaded_directories?.length
      ) {
        await expandToDepth(initial.unloaded_directories, options.depth);
      }
      if (searchInput.value.trim()) {
        tree.setSearch(searchInput.value.trim());
      }

      const host = tree.getFileTreeContainer();
      const shadow = host?.shadowRoot;
      if (shadow) {
        shadow.addEventListener("click", (ev) => {
          const target = ev.target as Element | null;
          const rowBtn = target?.closest<HTMLElement>(
            `button[data-type="item"]`,
          );
          if (!rowBtn) return;
          const itemPath = rowBtn.dataset.itemPath;
          const itemType = rowBtn.dataset.itemType;
          if (!itemPath) return;
          const mouseEv = ev as MouseEvent;
          if (itemType === "folder") {
            if (mouseEv.altKey && bridge.openInCurrentBlock) {
              ev.preventDefault();
              ev.stopPropagation();
              bridge.openInCurrentBlock(
                joinDirectoryViewerPath(baseDir, itemPath),
                true,
              );
            }
            return;
          }
          if (itemType !== "file") return;
          dispatchOpen(
            itemPath,
            mouseEv.metaKey || mouseEv.ctrlKey ? "split" : undefined,
          );
        });

        shadow.addEventListener("keydown", (ev) => {
          const keyEv = ev as KeyboardEvent;
          if (keyEv.key !== "Enter") return;
          const target = ev.target as Element | null;
          const rowBtn = target?.closest<HTMLElement>(
            `button[data-type="item"]`,
          );
          if (!rowBtn) return;
          const itemPath = rowBtn.dataset.itemPath;
          const itemType = rowBtn.dataset.itemType;
          if (!itemPath || itemType !== "file") return;
          dispatchOpen(
            itemPath,
            keyEv.metaKey || keyEv.ctrlKey ? "split" : undefined,
          );
        });
      }
    } catch (err) {
      if (disposed) return;
      statusEl.textContent = `Could not load directory: ${err instanceof Error ? err.message : String(err)}`;
    }
  })();

  return {
    setVisible() {},
    refreshTargets() {
      syncTargetOptions();
    },
    dispose() {
      disposed = true;
      abortController.abort();
      loadConn?.dispose();
      tree?.cleanUp();
    },
  };
}
