/**
 * Lazy-loaded Markdown + Mermaid (Pele) + Syntax Highlighting (@pierre/highlights)
 * and File Browser (@pierre/trees) viewers for rexweb viewer panes.
 */

import {
  codeToHtml,
  init as initHighlights,
  isSupportedLanguage,
} from "@pierre/highlights/core";
import pierreDark from "@pierre/highlights/themes/pierre-dark";
import pierreLight from "@pierre/highlights/themes/pierre-light";
import { FileTree, themeToTreeStyles } from "@pierre/trees";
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

function isLightAppearance(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.style.colorScheme.includes("light");
}

export function createPierreCodePlugin(light: boolean): CodeHighlighterPlugin {
  const theme = light ? pierreLight : pierreDark;
  const highlight = ({ code, language }: CodeOptions): string | null => {
    const lang = language.trim().toLowerCase();
    if (!lang || !isSupportedLanguage(lang)) return null;
    const html = utf8Decoder.decode(codeToHtml(code, { theme, lang }));
    const start = html.indexOf("<code>");
    const end = html.lastIndexOf("</code>");
    if (start < 0 || end < 0) return null;
    return html.slice(start + 6, end);
  };
  return { highlight };
}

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
  light = false,
  baseSrc = "http://localhost/viewer/t/doc.md",
): string {
  const renderer = createHtmlRenderer({
    math: true,
    cjk: true,
    lineNumbers: true,
    controls: { code: { copy: true, download: false } },
    plugins: {
      code: createPierreCodePlugin(light),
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
  let themeObserver: MutationObserver | undefined;
  let sourceText = "";
  let currentLight = isLightAppearance();

  const buildHtmlOptions = (light: boolean): HtmlOptions => ({
    math: true,
    cjk: true,
    lineNumbers: true,
    controls: { code: { copy: true, download: false } },
    plugins: {
      code: createPierreCodePlugin(light),
      mermaid: mermaidPlugin,
    },
    urlTransform: makeSafeUrlTransform(src),
  });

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
      sourceText = utf8Decoder.decode(bytes);
      const lineCount =
        sourceText.length === 0 ? 0 : sourceText.split("\n").length;
      onSummary(`${lineCount} ${lineCount === 1 ? "line" : "lines"}`);

      statusEl.remove();
      const article = document.createElement("article");
      article.className = "markdown-document pele";
      stage.append(article);

      currentLight = isLightAppearance();
      domRenderer = createDomRenderer(article, buildHtmlOptions(currentLight));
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

      themeObserver = new MutationObserver(() => {
        const nextLight = isLightAppearance();
        if (nextLight === currentLight || !domRenderer) return;
        currentLight = nextLight;
        domRenderer.configure(buildHtmlOptions(currentLight));
        domRenderer.update(sourceText, false, false, false);
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "style"],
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
      themeObserver?.disconnect();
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

  let themeObserver: MutationObserver | undefined;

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
      pre.append(gutter, codeEl);
      wrapper.append(toolbar, pre);
      stage.append(wrapper);

      let currentLight = isLightAppearance();
      const renderHighlighted = (light: boolean) => {
        const theme = light ? pierreLight : pierreDark;
        if (isSupportedLanguage(lang)) {
          const html = utf8Decoder.decode(
            codeToHtml(trimmedEnd, { theme, lang }),
          );
          const sIdx = html.indexOf("<code>");
          const eIdx = html.lastIndexOf("</code>");
          if (sIdx >= 0 && eIdx > sIdx) {
            codeEl.innerHTML = html.slice(sIdx + 6, eIdx);
            return;
          }
        }
        codeEl.innerHTML = escapeHtml(trimmedEnd);
      };
      renderHighlighted(currentLight);

      themeObserver = new MutationObserver(() => {
        const nextLight = isLightAppearance();
        if (nextLight === currentLight) return;
        currentLight = nextLight;
        renderHighlighted(currentLight);
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "style"],
      });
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
      themeObserver?.disconnect();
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

  const pathBar = document.createElement("form");
  pathBar.className = "pierre-tree-pathbar";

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

  const pathInput = document.createElement("input");
  pathInput.type = "text";
  pathInput.className = "pierre-tree-path";
  pathInput.value = baseDir || ".";
  pathInput.spellcheck = false;
  pathInput.autocomplete = "off";
  pathInput.placeholder = "Directory path…";
  pathInput.setAttribute("aria-label", "Directory path");

  pathBar.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const nextDir = pathInput.value.trim() || ".";
    bridge.openInCurrentBlock?.(nextDir, true);
  });
  pathBar.append(upBtn, pathInput);

  const toolbar = document.createElement("div");
  toolbar.className = "pierre-tree-toolbar";

  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "pierre-tree-search";
  searchInput.placeholder = "Filter files…";
  searchInput.setAttribute("aria-label", "Filter files");
  if (options?.filter) {
    searchInput.value = options.filter;
  }

  const targetSelect = document.createElement("select");
  targetSelect.className = "pierre-tree-target";
  targetSelect.setAttribute("aria-label", "Target viewer pane");
  targetSelect.title = "Choose where clicked files open";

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
    const matched = candidates.find(
      (c) =>
        c.id === raw || c.id.endsWith(raw) || c.label.toLowerCase() === lower,
    );
    if (matched) return `block:${matched.id}`;
    return undefined;
  };

  const syncTargetOptions = () => {
    const prev = targetSelect.value;
    const candidates = bridge.getTargetCandidates();
    targetSelect.replaceChildren();

    const autoOpt = document.createElement("option");
    autoOpt.value = "auto";
    autoOpt.textContent =
      candidates.length > 0
        ? `Open in: ${candidates[0].label}`
        : "Open in: Split pane";
    targetSelect.append(autoOpt);

    for (const cand of candidates) {
      const opt = document.createElement("option");
      opt.value = `block:${cand.id}`;
      opt.textContent = `Pane: ${cand.label}`;
      targetSelect.append(opt);
    }

    const splitOpt = document.createElement("option");
    splitOpt.value = "split";
    splitOpt.textContent = "Always split new pane";
    const tabOpt = document.createElement("option");
    tabOpt.value = "tab";
    tabOpt.textContent = "Always open in new tab";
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

  toolbar.append(searchInput, targetSelect);

  const treeBody = document.createElement("div");
  treeBody.className = "pierre-tree-body";
  const statusEl = document.createElement("div");
  statusEl.className = "stl-loading";
  statusEl.textContent = "Loading directory…";
  treeBody.append(statusEl);

  stage.append(pathBar, toolbar, treeBody);
  container.append(stage);

  let tree: FileTree | undefined;
  let loadConn: { dispose(): void } | undefined;
  let themeObserver: MutationObserver | undefined;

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

  const applyTreeTheme = () => {
    const host = tree?.getFileTreeContainer();
    if (!host) return;
    const light = isLightAppearance();
    const styles = themeToTreeStyles(light ? pierreLight : pierreDark);
    for (const [prop, val] of Object.entries(styles)) {
      if (typeof val === "string") host.style.setProperty(prop, val);
    }
    host.style.setProperty("--trees-fg-override", "var(--text)");
    host.style.setProperty("--trees-border-color-override", "var(--line)");
    host.style.setProperty(
      "--trees-selected-bg-override",
      "var(--accent-soft)",
    );
    host.style.background = "var(--surface)";
    host.style.width = "100%";
    host.style.height = "100%";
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
        icons: { set: "standard", colored: true },
        composition: {
          contextMenu: {
            enabled: true,
            triggerMode: "both",
            buttonVisibility: "when-needed",
            render: (item, ctx) => {
              const menu = document.createElement("div");
              menu.className = "pierre-tree-menu";
              const addAction = (label: string, mode: ViewerOpenMode) => {
                const btn = document.createElement("button");
                btn.type = "button";
                btn.className = "pierre-tree-menu-item";
                btn.textContent = label;
                btn.addEventListener("click", (ev) => {
                  ev.stopPropagation();
                  ctx.close();
                  dispatchOpen(item.path, mode);
                });
                menu.append(btn);
              };
              if (item.kind === "directory" && bridge.openInCurrentBlock) {
                const browseBtn = document.createElement("button");
                browseBtn.type = "button";
                browseBtn.className = "pierre-tree-menu-item";
                browseBtn.textContent = "Browse folder here";
                browseBtn.addEventListener("click", (ev) => {
                  ev.stopPropagation();
                  ctx.close();
                  bridge.openInCurrentBlock?.(
                    joinDirectoryViewerPath(baseDir, item.path),
                    true,
                  );
                });
                menu.append(browseBtn);
              }
              addAction("Open in target pane", "auto");
              addAction("Open in new split pane", "split");
              addAction("Open in new tab", "tab");
              return menu;
            },
          },
        },
        unsafeCSS: `
          :host {
            width: 100%;
            height: 100%;
            background: var(--surface);
            font-family: var(--sans, system-ui, sans-serif);
          }
          .pierre-tree-menu {
            display: flex;
            flex-direction: column;
            min-width: 170px;
            padding: 4px;
            border-radius: 8px;
            border: 1px solid var(--line);
            background: var(--raised);
            color: var(--text);
            box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
          }
          .pierre-tree-menu-item {
            appearance: none;
            border: 0;
            background: transparent;
            color: inherit;
            text-align: left;
            padding: 6px 10px;
            border-radius: 5px;
            font: 12px/1.3 var(--sans, system-ui, sans-serif);
            cursor: pointer;
          }
          .pierre-tree-menu-item:hover,
          .pierre-tree-menu-item:focus-visible {
            background: var(--accent-soft);
            outline: none;
          }
        `,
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
      applyTreeTheme();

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
        if (remaining <= 1) return;
        for (let attempt = 0; attempt < 40 && !disposed && tree; attempt++) {
          const loading = dirs.some(
            (d) => tree?.getDirectoryLoadState(d) === "loading",
          );
          if (!loading) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        if (disposed || !tree) return;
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
      if (options?.filter?.trim()) {
        tree.setSearch(options.filter.trim());
      }

      searchInput.addEventListener("input", () => {
        const q = searchInput.value.trim();
        tree?.setSearch(q.length > 0 ? q : null);
      });
      searchInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape" && searchInput.value) {
          ev.stopPropagation();
          searchInput.value = "";
          tree?.setSearch(null);
        }
      });

      const host = tree.getFileTreeContainer();
      const shadow = host?.shadowRoot;
      if (shadow) {
        shadow.addEventListener("click", (ev) => {
          const target = ev.target as Element | null;
          if (!target) return;
          if (target.closest(`[data-type="context-menu-trigger"]`)) return;
          if (target.closest(".pierre-tree-menu")) return;
          const rowBtn = target.closest<HTMLElement>(
            `button[data-type="item"]`,
          );
          if (!rowBtn) return;
          const itemPath = rowBtn.dataset.itemPath;
          const itemType = rowBtn.dataset.itemType;
          if (!itemPath || itemType !== "file") return;
          const mouseEv = ev as MouseEvent;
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

      themeObserver = new MutationObserver(applyTreeTheme);
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "style"],
      });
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
      themeObserver?.disconnect();
      loadConn?.dispose();
      tree?.cleanUp();
    },
  };
}
