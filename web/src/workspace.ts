import { installPaneDrag } from "./pane-drag";
import {
  completeDirectoryInput,
  highlightDirectoryMatch,
  resolveSubmittedDirectory,
} from "./directory-typeahead";
import { directions, neighbour, type Direction } from "./pane-move";
import {
  WORKSPACE_THEMES,
  applyDocumentTheme,
  getWorkspaceTheme,
  parseThemePreference,
  resolveWorkspaceTheme,
  type ThemePreference,
  type WorkspaceTheme,
} from "./themes";
import { WebTerminal } from "./webterm/terminal";
import {
  DEFAULT_TEXT_SIZE,
  nextTextSize,
  parseStoredTextSize,
  textZoomAction,
  type TextZoomAction,
} from "./text-zoom";
import type { ViewerBlockBridge } from "./pierre-viewers";
import { WebViewer } from "./viewer-pane";
import { bindWorkspaceViewport } from "./viewport";
import { previewSplit, type Layout, type Rect } from "./layout";
import {
  VIEWER_CREATOR,
  VIEWER_FLAVOR,
  parseWorkspace,
  type Block,
  type Session,
  type View,
  type ViewerMetadata,
  type WorkspaceSnapshot,
  type WorkspaceWindow,
} from "./workspace-state";

bindWorkspaceViewport();

const endpoint = (path: string) =>
  new URL(path.replace(/^\//, ""), document.baseURI).href;

const sessionLabel = document.querySelector<HTMLElement>("#session-label")!;
const windows = document.querySelector<HTMLElement>("#windows")!;
const workspace = document.querySelector<HTMLElement>("#workspace")!;
const status = document.querySelector<HTMLElement>("#status")!;
const chooser = document.querySelector<HTMLDialogElement>("#chooser")!;
const filter = document.querySelector<HTMLInputElement>("#chooser-filter")!;
const chooserItems = document.querySelector<HTMLElement>("#chooser-items")!;
const actionDialog =
  document.querySelector<HTMLDialogElement>("#action-dialog")!;
const actionForm = document.querySelector<HTMLFormElement>("#action-form")!;
const actionName = document.querySelector<HTMLInputElement>("#action-name")!;
const actionSuggestions = document.querySelector<HTMLElement>(
  "#action-suggestions",
)!;
const actionTypeaheadHint = document.querySelector<HTMLElement>(
  "#action-typeahead-hint",
)!;
const appearance = matchMedia("(prefers-color-scheme: dark)");

const panes = new Map<
  string,
  {
    element: HTMLElement;
    bell: HTMLElement;
    zoom: HTMLButtonElement;
    kind: "terminal" | "viewer";
    terminal?: WebTerminal;
    viewer?: WebViewer;
  }
>();
const baseTitle = document.title;
const bellIcon = "🔔";
let titleSession = "";
let titlePane = "";
let workspaceTitle = baseTitle;
let ringingTitle = `${bellIcon} ${baseTitle}`;
let appliedTitle = baseTitle;
const pendingBells = new Map<string, number>();
const acknowledgedBells = new Map<string, number>();
const bellKeyPrefix = `rexweb:bell-ack:${new URL(document.baseURI).pathname}:`;
const bellKey = (id: string) => bellKeyPrefix + id;
const rendererChoice =
  new URLSearchParams(location.search).get("renderer") === "webgpu"
    ? "webgpu"
    : "canvas";
const bidiEnabled = new URLSearchParams(location.search).get("bidi") === "1";
function chooseBidi() {
  const url = new URL(location.href);
  if (bidiEnabled) url.searchParams.delete("bidi");
  else url.searchParams.set("bidi", "1");
  if (sessionId) url.searchParams.set("session", sessionId);
  location.assign(url.href);
}
function chooseRenderer(renderer: "canvas" | "webgpu") {
  const url = new URL(location.href);
  if (renderer === "canvas") url.searchParams.delete("renderer");
  else url.searchParams.set("renderer", renderer);
  if (sessionId) url.searchParams.set("session", sessionId);
  location.assign(url.href);
}
let sessionId = new URLSearchParams(location.search).get("session") ?? "";
let view: View | undefined;
let activeWindow: WorkspaceWindow | undefined;
let workspaceGeneration = 0;
let poll: AbortController | undefined;
let workspaceReady = false;
let instanceId: string | undefined;
let availableInstance: string | undefined;
let previousWindow: WorkspaceWindow | undefined;
let uncertainAction = false;
let acting = false;
let dragging = false;
let sessionList: Session[] = [];
let chooserMode: "sessions" | "commands" | "move-pane" | "themes" = "sessions";
let movePicker:
  | { block: string; session: string; window: string; revision: number }
  | undefined;
let pendingAction: (() => void) | undefined;
let treeTypeaheadActive = false;
let treeSuggestions: string[] = [];
let treeSelectedIndex = -1;
let treeSuggestionsStale = false;
let treeMovedDuringLoad = false;
let treeDebounceTimer: number | undefined;
let treeRequestController: AbortController | undefined;
let treeRequestSeq = 0;

function syncTreeActiveOption() {
  const items =
    actionSuggestions.querySelectorAll<HTMLElement>(".path-suggestion");
  items.forEach((el, idx) => {
    el.setAttribute("aria-selected", String(idx === treeSelectedIndex));
  });
  if (
    treeSelectedIndex >= 0 &&
    treeSelectedIndex < treeSuggestions.length &&
    items[treeSelectedIndex]
  ) {
    const activeEl = items[treeSelectedIndex]!;
    actionName.setAttribute("aria-activedescendant", activeEl.id);
    activeEl.scrollIntoView({ block: "nearest" });
  } else {
    actionName.removeAttribute("aria-activedescendant");
  }
}

function renderTreeSuggestions(rawQuery: string) {
  if (!treeTypeaheadActive) return;
  actionSuggestions.replaceChildren();
  const currentDir = focusedPaneDirectory();
  if (!treeSuggestions.length) {
    const empty = document.createElement("p");
    empty.className = "path-suggestions-empty";
    empty.textContent = "No matching directories";
    actionSuggestions.append(empty);
    actionSuggestions.hidden = false;
    actionName.setAttribute("aria-expanded", "false");
    actionName.removeAttribute("aria-activedescendant");
    return;
  }
  treeSuggestions.forEach((dir, index) => {
    const option = document.createElement("div");
    option.className = "path-suggestion";
    option.id = `action-suggestion-${index}`;
    option.dataset.path = dir;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", String(index === treeSelectedIndex));
    const pathEl = document.createElement("span");
    pathEl.className = "path-suggestion-path";
    if (dir === ".") {
      pathEl.textContent = "./";
    } else {
      for (const span of highlightDirectoryMatch(dir, rawQuery)) {
        if (span.match) {
          const mark = document.createElement("mark");
          mark.textContent = span.text;
          pathEl.append(mark);
        } else {
          pathEl.append(document.createTextNode(span.text));
        }
      }
    }
    option.append(icon("folder-tree"), pathEl);
    const badgeText =
      dir === "."
        ? "Workspace"
        : currentDir && dir === currentDir
          ? "Current"
          : "";
    if (badgeText) {
      const badge = document.createElement("small");
      badge.textContent = badgeText;
      badge.setAttribute("aria-hidden", "true");
      option.append(badge);
    }
    option.addEventListener("mousedown", (ev) => ev.preventDefault());
    option.addEventListener("click", () => {
      actionName.value = dir;
      actionName.focus();
      actionName.setSelectionRange(dir.length, dir.length);
      const drill =
        dir === "." || dir === "/" || dir.endsWith("/") ? dir : `${dir}/`;
      void loadTreeSuggestions(drill, dir);
    });
    option.addEventListener("dblclick", () => {
      actionName.value = dir;
      treeSuggestions = [dir];
      treeSelectedIndex = 0;
      treeSuggestionsStale = false;
      actionForm.requestSubmit();
    });
    actionSuggestions.append(option);
  });
  actionSuggestions.hidden = false;
  actionName.setAttribute("aria-expanded", "true");
  syncTreeActiveOption();
}

async function loadTreeSuggestions(
  query: string,
  highlightSource = query,
): Promise<string[]> {
  window.clearTimeout(treeDebounceTimer);
  treeDebounceTimer = undefined;
  treeRequestController?.abort();
  const controller = (treeRequestController = new AbortController());
  const seq = ++treeRequestSeq;
  treeMovedDuringLoad = false;
  actionSuggestions.setAttribute("aria-busy", "true");
  try {
    const res = await api<{ directories?: unknown }>(
      `/api/directories?${new URLSearchParams({ q: query })}`,
      undefined,
      controller,
    );
    const dirs = Array.isArray(res.directories)
      ? res.directories.filter((d): d is string => typeof d === "string")
      : [];
    if (seq === treeRequestSeq && treeTypeaheadActive) {
      const prevSelected =
        treeMovedDuringLoad && treeSelectedIndex >= 0
          ? treeSuggestions[treeSelectedIndex]
          : undefined;
      treeSuggestions = dirs;
      const preservedIdx = prevSelected ? dirs.indexOf(prevSelected) : -1;
      treeSelectedIndex =
        preservedIdx >= 0 ? preservedIdx : dirs.length > 0 ? 0 : -1;
      treeSuggestionsStale = false;
      actionSuggestions.removeAttribute("aria-busy");
      renderTreeSuggestions(highlightSource);
    }
    return dirs;
  } catch {
    if (
      seq === treeRequestSeq &&
      !controller.signal.aborted &&
      treeTypeaheadActive
    ) {
      treeSuggestions = [];
      treeSelectedIndex = -1;
      treeSuggestionsStale = false;
      actionSuggestions.removeAttribute("aria-busy");
      actionSuggestions.hidden = true;
      actionName.setAttribute("aria-expanded", "false");
      actionName.removeAttribute("aria-activedescendant");
    }
    return [];
  } finally {
    if (treeRequestController === controller) {
      treeRequestController = undefined;
    }
  }
}

function resetTreeTypeahead(enable: boolean) {
  window.clearTimeout(treeDebounceTimer);
  treeDebounceTimer = undefined;
  treeRequestController?.abort();
  treeRequestController = undefined;
  treeRequestSeq++;
  treeTypeaheadActive = enable;
  treeSuggestions = [];
  treeSelectedIndex = -1;
  treeSuggestionsStale = enable;
  treeMovedDuringLoad = false;
  actionSuggestions.replaceChildren();
  actionSuggestions.removeAttribute("aria-busy");
  actionSuggestions.hidden = true;
  actionTypeaheadHint.hidden = !enable;
  if (enable) {
    actionName.spellcheck = false;
    actionName.setAttribute("role", "combobox");
    actionName.setAttribute("aria-autocomplete", "list");
    actionName.setAttribute("aria-controls", "action-suggestions");
    actionName.setAttribute("aria-expanded", "false");
    actionName.removeAttribute("aria-activedescendant");
  } else {
    actionName.spellcheck = true;
    actionName.removeAttribute("role");
    actionName.removeAttribute("aria-autocomplete");
    actionName.removeAttribute("aria-controls");
    actionName.removeAttribute("aria-expanded");
    actionName.removeAttribute("aria-activedescendant");
  }
}

const themeStorageKey = `rexweb:theme:${new URL(document.baseURI).pathname}`;
function loadThemePreference(): ThemePreference {
  try {
    return parseThemePreference(localStorage.getItem(themeStorageKey));
  } catch {
    return "auto";
  }
}
let themePreference: ThemePreference = loadThemePreference();
let activeTheme: WorkspaceTheme = resolveWorkspaceTheme(
  themePreference,
  appearance.matches,
);
applyDocumentTheme(document, activeTheme);

function syncTheme(preference = themePreference) {
  themePreference = preference;
  activeTheme = resolveWorkspaceTheme(themePreference, appearance.matches);
  applyDocumentTheme(document, activeTheme);
  const switcher = document.querySelector<HTMLButtonElement>("#theme-switcher");
  if (switcher) {
    const modeLabel =
      themePreference === "auto"
        ? `Theme: System (${activeTheme.label})`
        : `Theme: ${activeTheme.label}`;
    switcher.title = modeLabel;
    switcher.setAttribute("aria-label", modeLabel);
  }
  for (const pane of panes.values()) {
    pane.terminal?.setTheme(activeTheme.terminal);
  }
  if (chooser.open && chooserMode === "themes") renderChooser();
}

function chooseTheme(preference: ThemePreference) {
  const validated = parseThemePreference(preference);
  try {
    if (validated === "auto") localStorage.removeItem(themeStorageKey);
    else localStorage.setItem(themeStorageKey, validated);
  } catch {
    /* Private browsing may block storage; apply for this document lifetime. */
  }
  syncTheme(validated);
}

const searchBar = document.querySelector<HTMLElement>("#search-bar")!;
const searchText = document.querySelector<HTMLInputElement>("#search-text")!;
const searchResults =
  document.querySelector<HTMLOutputElement>("#search-results")!;
const searchCase = document.querySelector<HTMLInputElement>("#search-case")!;
const searchWord = document.querySelector<HTMLInputElement>("#search-word")!;
const searchRegex = document.querySelector<HTMLInputElement>("#search-regex")!;
let searchTerminal: WebTerminal | undefined;
let searchTimer: number | undefined;

function runSearch(older?: boolean) {
  if (searchBar.hidden) return;
  const target = panes.get(activeWindow?.focused_block_id ?? "")?.terminal;
  if (target !== searchTerminal) {
    searchTerminal?.clearSearch();
    searchTerminal = target;
  }
  if (!target) {
    searchResults.textContent = "No active pane";
    return;
  }
  target.search(
    searchText.value,
    older,
    (result) => {
      if (searchBar.hidden || target !== searchTerminal) return;
      searchResults.textContent = result.error
        ? "Invalid expression"
        : result.pending
          ? "Searching…"
          : result.resultCount
            ? `${result.resultIndex + 1} / ${result.resultCount}${result.truncated ? "+" : ""}`
            : "0 matches";
      searchResults.title =
        result.error ??
        (result.truncated ? "Search limit reached; results are partial." : "");
    },
    {
      regex: searchRegex.checked,
      caseSensitive: searchCase.checked,
      wholeWord: searchWord.checked,
    },
  );
}
for (const option of [searchCase, searchWord, searchRegex])
  option.addEventListener("change", () => runSearch());

function openSearch() {
  if (chooser.open || actionDialog.open) return;
  searchBar.hidden = false;
  runSearch();
  searchText.focus();
  searchText.select();
}
function closeSearch() {
  searchBar.hidden = true;
  if (searchTimer !== undefined) clearTimeout(searchTimer);
  searchTimer = undefined;
  searchTerminal?.clearSearch();
  searchTerminal = undefined;
  focusTerminal();
}
document.querySelector("#find-pane")!.addEventListener("click", openSearch);
document.querySelector("#search-close")!.addEventListener("click", closeSearch);
document
  .querySelector("#search-older")!
  .addEventListener("click", () => runSearch(true));
document
  .querySelector("#search-newer")!
  .addEventListener("click", () => runSearch(false));
searchText.addEventListener("input", () => {
  if (searchTimer !== undefined) clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    searchTimer = undefined;
    runSearch();
  }, 80);
});
searchText.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    runSearch(!event.shiftKey);
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeSearch();
  }
});

async function exportFocused(format: "text" | "html" | "vt") {
  const block = activeWindow?.focused_block_id;
  if (!block) return;
  try {
    const query = new URLSearchParams({
      session: sessionId,
      block,
      format,
      trim: "true",
    });
    const response = await fetch(endpoint(`/api/capture?${query.toString()}`));
    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.message ?? "Capture failed");
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = `terminal.${format === "text" ? "txt" : format}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (error) {
    status.textContent = String(error);
  }
}

let uploadsEnabled = false;
const uploadInput = document.querySelector<HTMLInputElement>("#upload-file")!;
void fetch(endpoint("/api/capabilities"))
  .then((response) => response.json())
  .then((value) => {
    uploadsEnabled = !!value.uploads;
  });
async function uploadToPane(
  file: File,
  session: string,
  block: string,
): Promise<string> {
  if (!workspaceReady || session !== sessionId)
    throw new Error("Workspace unavailable");
  if (!uploadsEnabled)
    throw new Error(
      "Uploads are disabled; configure -uploads with web password authentication.",
    );
  const body = new FormData();
  body.append("file", file, file.name);
  const query = new URLSearchParams({ session, block });
  const response = await fetch(endpoint(`/api/upload?${query.toString()}`), {
    method: "POST",
    body,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message ?? "Upload failed");
  status.textContent = `Uploaded ${result.display_name || result.name}`;
  return result.path;
}
uploadInput.addEventListener("change", () => {
  const terminal = panes.get(activeWindow?.focused_block_id ?? "")?.terminal;
  const files = Array.from(uploadInput.files ?? []);
  uploadInput.value = "";
  if (files.length > 8) {
    status.textContent = "Select at most eight files.";
    return;
  }
  if (terminal)
    void (async () => {
      for (const file of files) await terminal.uploadFile(file);
    })().catch((error) => {
      status.textContent = String(error);
    });
});
workspace.addEventListener("upload-error", (event) => {
  status.textContent = (event as CustomEvent).detail;
});

function icon(name: string) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", `#icon-${name}`);
  svg.append(use);
  return svg;
}

function viewerIconName(meta?: ViewerMetadata): string {
  switch (meta?.kind) {
    case "directory":
      return "folder-tree";
    case "markdown":
      return "markdown";
    case "stl":
    case "step":
      return "cube";
    case "url":
      return "globe";
    case "html":
      return "html";
    case "pdf":
      return "pdf";
    case "video":
      return "video";
    case "audio":
      return "audio";
    case "image":
      return "viewer";
    case "text": {
      const p = (meta.entry_path ?? meta.path ?? "").toLowerCase();
      if (
        p.endsWith(".txt") ||
        p.endsWith(".log") ||
        p.endsWith(".csv") ||
        p.endsWith(".tsv")
      ) {
        return "file-text";
      }
      return "code";
    }
    default:
      return "viewer";
  }
}

function windowIconName(entry: WorkspaceWindow): string {
  const focused = entry.focused_block_id;
  if (!focused || !view) return "terminal";
  const viewerMeta = view.viewer_metadata?.[focused];
  if (viewerMeta) return viewerIconName(viewerMeta);
  const block = entry.layers[0]?.blocks?.find((b) => b.block_id === focused);
  if (block?.creator_name === VIEWER_CREATOR) return "viewer";
  return "terminal";
}

function setElementIcon(parent: Element | null, name: string) {
  const use = parent?.querySelector<SVGUseElement>("svg.icon > use");
  const want = `#icon-${name}`;
  if (use && use.getAttribute("href") !== want) {
    use.setAttribute("href", want);
  }
}

function normalizeOscPwd(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("file://")) {
    try {
      return decodeURIComponent(new URL(trimmed).pathname);
    } catch {
      return "";
    }
  }
  return trimmed;
}

function focusedPaneDirectory(): string {
  const focused = activeWindow?.focused_block_id;
  if (!focused || !view) return "";
  const vMeta = view.viewer_metadata?.[focused];
  if (vMeta?.path) {
    if (vMeta.kind === "directory") return vMeta.path;
    const slash = vMeta.path.lastIndexOf("/");
    return slash > 0 ? vMeta.path.slice(0, slash) : slash === 0 ? "/" : "";
  }
  return normalizeOscPwd(view.terminal_metadata?.[focused]?.pwd);
}

function terminalTheme() {
  return activeTheme.terminal;
}

function focusTerminal() {
  if (!chooser.open && !actionDialog.open && searchBar.hidden) {
    const activePane = panes.get(activeWindow?.focused_block_id ?? "");
    if (activePane?.viewer) activePane.viewer.focus();
    else activePane?.terminal?.focus();
  }
}

// Per-pane text size is browser presentation state (the service owns layout
// and PTYs), persisted per block like bell acknowledgements so a pane keeps
// its size across reloads and tab switches without affecting other panes.
const textZoomKeyPrefix = `rexweb:text-zoom:${new URL(document.baseURI).pathname}:`;
const textSizes = new Map<string, number>();

function textSizeFor(blockId: string): number {
  const known = textSizes.get(blockId);
  if (known !== undefined) return known;
  let stored: number | undefined;
  try {
    stored = parseStoredTextSize(
      localStorage.getItem(textZoomKeyPrefix + blockId),
    );
  } catch {
    stored = undefined;
  }
  const size = stored ?? DEFAULT_TEXT_SIZE;
  textSizes.set(blockId, size);
  return size;
}

function applyTextZoom(blockId: string, action: TextZoomAction): void {
  const size = nextTextSize(textSizeFor(blockId), action);
  textSizes.set(blockId, size);
  try {
    if (size === DEFAULT_TEXT_SIZE)
      localStorage.removeItem(textZoomKeyPrefix + blockId);
    else localStorage.setItem(textZoomKeyPrefix + blockId, String(size));
  } catch {
    // Storage may be unavailable; the in-memory size still applies.
  }
  panes.get(blockId)?.terminal?.setFontSize(size);
}

class WorkspaceHTTPError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function api<T>(
  path: string,
  body?: Record<string, unknown>,
  controller = new AbortController(),
): Promise<T> {
  let timer: number | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = window.setTimeout(
      () => {
        // An aborted transport may not settle promptly after a tab wakes.
        reject(new Error("Workspace request timed out"));
        controller.abort();
      },
      body ? 10000 : 6000,
    );
  });
  const request = fetch(endpoint(path), {
    headers: {
      "X-Rexweb-Browser": "1",
      ...(body && { "Content-Type": "application/json" }),
    },
    ...(body && {
      method: "POST",
      redirect: "error" as const,
      body: JSON.stringify(body),
    }),
    signal: controller.signal,
  }).then(async (response) => {
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new WorkspaceHTTPError(
        response.status,
        error.message ?? `Request failed (${response.status})`,
      );
    }
    return response.json() as Promise<T>;
  });
  try {
    return await Promise.race([request, deadline]);
  } finally {
    window.clearTimeout(timer);
  }
}

function updateWorkspaceTitle(next: View | null) {
  const session = next ? next.label || "Shell" : "";
  const focused = activeWindow?.focused_block_id;
  const pane =
    next && focused
      ? focused in next.terminal_metadata
        ? next.terminal_metadata[focused]?.title || "Shell"
        : next.viewer_metadata?.[focused]?.title || "Viewer"
      : "";
  if (session === titleSession && pane === titlePane) return;
  titleSession = session;
  titlePane = pane;
  const name = (value: string) => value.replace(/\s+/g, " ").trim() || "Shell";
  const sessionName = session ? name(session) : "";
  // Quote bell-leading names so only an unread bell can prefix the title.
  const label = sessionName.startsWith(bellIcon)
    ? `“${sessionName}”`
    : sessionName;
  workspaceTitle = label ? label + (pane ? ` · ${name(pane)}` : "") : baseTitle;
  ringingTitle = `${bellIcon} ${workspaceTitle}`;
}

function renderBells() {
  const title = pendingBells.size ? ringingTitle : workspaceTitle;
  if (appliedTitle !== title) {
    document.title = title;
    appliedTitle = title;
  }
  for (const [id, pane] of panes) {
    const hidden = !pendingBells.has(id);
    if (pane.bell.hidden !== hidden) pane.bell.hidden = hidden;
  }
}

function storedBellCount(value: string | null): number {
  const count = Number(value);
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

function acknowledgedBell(id: string): number {
  const key = bellKey(id);
  let seen = acknowledgedBells.get(id);
  let legacy = 0;
  if (seen === undefined) {
    // Recover acknowledgements from tabs opened before browser-wide storage.
    try {
      legacy = storedBellCount(sessionStorage.getItem(key));
    } catch {
      /* Storage is optional. */
    }
    seen = legacy;
  }
  try {
    const saved = storedBellCount(localStorage.getItem(key));
    seen = Math.max(seen, saved);
    if (legacy > saved) localStorage.setItem(key, String(legacy));
  } catch {
    /* Keep the watermark in memory if storage is unavailable. */
  }
  acknowledgedBells.set(id, seen);
  return seen;
}

function updateBells(next: View | null) {
  pendingBells.clear();
  // Use the server's pane-lifetime counters, even for panes whose terminal
  // isn't mounted. Neither replay nor unrelated metadata can create a bell.
  for (const [id, { bell_count: count }] of Object.entries(
    next?.terminal_metadata ?? {},
  )) {
    if (
      count &&
      count > (acknowledgedBells.get(id) ?? 0) &&
      count > acknowledgedBell(id)
    )
      pendingBells.set(id, count);
  }
  renderBells();
}

function acknowledgeBell(id: string) {
  const count = pendingBells.get(id);
  if (count === undefined) return;
  const seen = Math.max(count, acknowledgedBell(id));
  acknowledgedBells.set(id, seen);
  // A new tab viewing the same pane must not re-alert for an old bell.
  const key = bellKey(id);
  try {
    localStorage.setItem(key, String(seen));
  } catch {
    try {
      sessionStorage.setItem(key, String(seen));
    } catch {
      /* Keep it in memory. */
    }
  }
  pendingBells.delete(id);
  renderBells();
}

function updateMetadata(next: View) {
  for (const [id, metadata] of Object.entries(next.terminal_metadata ?? {})) {
    const pane = panes.get(id);
    if (!pane) continue;
    pane.terminal?.setViewerBusy(
      metadata.viewer_busy === true,
      metadata.browser_viewer === true,
    );
    const label = pane.element.querySelector<HTMLElement>(".pane-label");
    if (label) {
      const title = metadata.title || "Shell";
      const pwd = metadata.pwd || "";
      // Avoid rewrites/relayout on the 1.5s poll when nothing changed.
      if (label.textContent !== title) label.textContent = title;
      if (label.title !== pwd) label.title = pwd;
    }
    const badge = pane.element.querySelector<HTMLElement>(".pane-status");
    if (badge) {
      const hidden = !metadata.state || metadata.state === "idle";
      const text =
        metadata.state +
        (metadata.progress !== undefined ? ` ${metadata.progress}%` : "");
      const tip =
        metadata.message ||
        metadata.status_title ||
        metadata.app ||
        metadata.state;
      if (badge.hidden !== hidden) badge.hidden = hidden;
      if (badge.dataset.state !== metadata.state)
        badge.dataset.state = metadata.state;
      if (badge.textContent !== text) badge.textContent = text;
      if (badge.title !== tip) badge.title = tip;
    }
  }
  for (const [id, metadata] of Object.entries(next.viewer_metadata ?? {})) {
    const pane = panes.get(id);
    if (!pane?.viewer) continue;
    pane.viewer.update(metadata);
    pane.viewer.refreshTargets();
    setElementIcon(
      pane.element.querySelector(".pane-title"),
      viewerIconName(metadata),
    );
    const label = pane.element.querySelector<HTMLElement>(".pane-label");
    if (label) {
      const title = metadata.title || "Viewer";
      const tip = metadata.url || metadata.path || title;
      if (label.textContent !== title) label.textContent = title;
      if (label.title !== tip) label.title = tip;
    }
  }
  for (const win of next.windows) {
    const tabBtn = windows.querySelector<HTMLElement>(
      `[data-window="${CSS.escape(win.window_id)}"]`,
    );
    if (tabBtn) {
      const focusedMeta = next.viewer_metadata?.[win.focused_block_id];
      if (focusedMeta) {
        setElementIcon(tabBtn, viewerIconName(focusedMeta));
      }
    }
  }
}

function cancelPoll() {
  workspaceGeneration++;
  poll?.abort();
  poll = undefined;
}

function syncWorkspaceControls() {
  workspace.classList.toggle("workspace-unavailable", !workspaceReady);
  for (const pane of panes.values())
    pane.terminal?.setWorkspaceAvailable(workspaceReady);
  document
    .querySelectorAll<HTMLButtonElement>(
      "[data-session], .window-tab, .pane-actions button",
    )
    .forEach((button) => {
      button.disabled = !workspaceReady || !view;
    });
}

function showWorkspaceStatus(message = "") {
  if (!message && workspaceReady && previousWindow) {
    const previous = previousWindow;
    const label = `Return to ${previous.label || "previous tab"}`;
    const existing = status.querySelector<HTMLButtonElement>(
      "[data-return-window]",
    );
    if (existing?.dataset.returnWindow === previous.window_id) {
      if (existing.textContent !== label) existing.textContent = label;
      return;
    }
    status.textContent = "Another client switched to a different tab. ";
    const back = document.createElement("button");
    back.type = "button";
    back.dataset.returnWindow = previous.window_id;
    back.textContent = label;
    back.addEventListener(
      "click",
      () => void act("focus-window", { window: previous.window_id }),
    );
    status.append(back);
  } else if (status.childElementCount || status.textContent !== message)
    status.textContent = message;
}

function setWorkspaceReady(ready: boolean) {
  if (workspaceReady === ready) return;
  workspaceReady = ready;
  if (!view) render();
  else syncWorkspaceControls();
}

function selectSession(id: string) {
  if (id === sessionId) return;
  cancelPoll();
  sessionId = id;
  instanceId = undefined;
  previousWindow = undefined;
  uncertainAction = false;
  view = undefined;
  workspaceReady = false;
  sessionLabel.textContent =
    sessionList.find((session) => session.session_id === id)?.label ||
    "Sessions";
  render();
  updateWorkspaceTitle(null);
  updateBells(null);
  showWorkspaceStatus("Loading workspace…");
  const url = new URL(location.href);
  if (id) url.searchParams.set("session", id);
  else url.searchParams.delete("session");
  history.replaceState(null, "", url);
}

function applyWorkspace(snapshot: WorkspaceSnapshot, fromAction = false) {
  const { sessions, view: next, instance_id: received, selection } = snapshot;
  const changedInstance = instanceId !== undefined && instanceId !== received;
  if (
    !changedInstance &&
    next &&
    view &&
    next.session_id === view.session_id &&
    next.revision < view.revision
  )
    throw new Error("Out-of-date workspace response");
  sessionList = sessions;
  availableInstance = received;
  if (sessionId && (selection === "missing" || changedInstance)) {
    setWorkspaceReady(false);
    showWorkspaceStatus(
      changedInstance
        ? "Connected to a different rexweb instance. Select a session to continue."
        : "This session is unavailable on the connected server. Select another session or wait for it to return.",
    );
    return;
  }
  selectSession(next?.session_id ?? "");
  instanceId = received;
  sessionLabel.textContent = next?.label || "Sessions";
  const redraw = next && (!view || next.revision > view.revision);
  if (
    redraw &&
    !fromAction &&
    view &&
    next.active_window_id !== view.active_window_id
  ) {
    previousWindow = next.windows.find(
      (window) => window.window_id === view?.active_window_id,
    );
  } else if (fromAction) previousWindow = undefined;
  if (
    previousWindow &&
    !next?.windows.some(
      (window) => window.window_id === previousWindow?.window_id,
    )
  )
    previousWindow = undefined;
  if (redraw) {
    view = next;
    workspaceReady = true;
    render();
  } else setWorkspaceReady(true);
  if (next) updateMetadata(next);
  updateWorkspaceTitle(next);
  updateBells(next);
  showWorkspaceStatus(
    uncertainAction
      ? "The last action could not be confirmed. Check the workspace before repeating it."
      : !next
        ? "Create or select a session."
        : !next.windows.length
          ? "This session has no terminal tabs."
          : "",
  );
}

function refreshError(error: unknown) {
  availableInstance = undefined;
  setWorkspaceReady(false);
  showWorkspaceStatus(
    error instanceof WorkspaceHTTPError && error.status === 401
      ? "Authentication required. Reload and sign in to reconnect."
      : error instanceof WorkspaceHTTPError && error.status === 403
        ? "Access denied. Check the configured URL and proxy."
        : "Could not verify the current workspace. Retrying…",
  );
}

async function refresh(force = false) {
  if (acting || dragging || (poll && !force)) return;
  poll?.abort();
  const request = (poll = new AbortController());
  const generation = workspaceGeneration;
  const requested = sessionId;
  try {
    const snapshot = await api<unknown>(
      `/api/sessions?${new URLSearchParams({ session: requested })}`,
      undefined,
      request,
    );
    if (poll === request && generation === workspaceGeneration && !dragging)
      applyWorkspace(parseWorkspace(snapshot, requested));
  } catch (error) {
    if (poll === request && generation === workspaceGeneration)
      refreshError(error);
  } finally {
    if (poll === request) poll = undefined;
  }
}

async function act(op: string, args: Record<string, unknown> = {}) {
  if (
    acting ||
    !canAct(op) ||
    (op !== "create" &&
      args.session !== undefined &&
      args.session !== sessionId)
  )
    return;
  acting = true;
  uncertainAction = false;
  cancelPoll();
  const requested = sessionId;
  const generation = workspaceGeneration;
  const targetInstance = op === "create" ? availableInstance : instanceId;
  let reconcile = false;
  try {
    const result = await api<{ workspace: unknown; session_id?: string }>(
      "/api/action",
      {
        op,
        session: requested,
        ...args,
        instance_id: targetInstance,
      },
    );
    if (generation !== workspaceGeneration) {
      reconcile = true;
      return;
    }
    if (
      op === "create" &&
      (typeof result.session_id !== "string" || !result.session_id)
    )
      throw new Error("Missing created session");
    const snapshot = parseWorkspace(
      result.workspace,
      op === "destroy"
        ? null
        : op === "create"
          ? result.session_id!
          : requested,
    );
    if (
      snapshot.instance_id !== targetInstance ||
      (op === "destroy"
        ? snapshot.sessions.some((session) => session.session_id === requested)
        : snapshot.selection !== "selected")
    )
      throw new Error("Unconfirmed workspace action");
    if (op === "create" || op === "destroy")
      selectSession(snapshot.view?.session_id ?? "");
    applyWorkspace(snapshot, true);
    focusTerminal();
  } catch (error) {
    if (generation === workspaceGeneration) {
      // A lost response didn't cancel a mutation already accepted by the server.
      // Read the workspace again; never retry the POST automatically.
      reconcile = true;
      uncertainAction = !(
        error instanceof WorkspaceHTTPError && error.status < 500
      );
      if (
        uncertainAction ||
        (error instanceof WorkspaceHTTPError &&
          [401, 403, 404, 409].includes(error.status))
      )
        refreshError(error);
      else showWorkspaceStatus(String(error));
    }
  } finally {
    acting = false;
    if (reconcile) void refresh(true);
  }
}

function canAct(op: string): boolean {
  return op === "create"
    ? availableInstance !== undefined
    : workspaceReady && view !== undefined;
}

function place(element: HTMLElement, [x, y, width, height]: Rect) {
  Object.assign(element.style, {
    left: `${100 * x}%`,
    top: `${100 * y}%`,
    width: `${100 * width}%`,
    height: `${100 * height}%`,
  });
}

function mountPane(block: Block, rect: Rect, keep: Set<string>) {
  const id = block.block_id;
  const isViewer = block.creator_name === VIEWER_CREATOR;
  const wantKind: "terminal" | "viewer" = isViewer ? "viewer" : "terminal";
  keep.add(id);
  let pane = panes.get(id);
  if (pane && pane.kind !== wantKind) {
    pane.terminal?.dispose();
    pane.viewer?.dispose();
    pane.element.remove();
    panes.delete(id);
    pane = undefined;
  }
  if (!pane) {
    const element = document.createElement("section");
    element.className = isViewer ? "pane -viewer" : "pane";
    element.dataset.block = id;
    const header = document.createElement("header");
    header.className = "pane-header";
    const title = document.createElement("div");
    title.className = "pane-title";
    const label = document.createElement("span");
    label.className = "pane-label";
    const bell = document.createElement("span");
    bell.className = "pane-bell";
    bell.hidden = !pendingBells.has(id);
    bell.textContent = bellIcon;
    bell.setAttribute("role", "img");
    bell.setAttribute("aria-label", "Unread terminal bell");
    bell.title = "Terminal bell — click this pane to clear";
    const badge = document.createElement("span");
    badge.className = "pane-status";
    badge.hidden = true;
    const initialIcon = isViewer
      ? viewerIconName(view?.viewer_metadata?.[id])
      : "terminal";
    title.append(icon(initialIcon), label, bell, badge);
    const actions = document.createElement("div");
    actions.className = "pane-actions";

    let zoomModeBtn: HTMLButtonElement | undefined;
    if (isViewer) {
      zoomModeBtn = document.createElement("button");
      zoomModeBtn.type = "button";
      zoomModeBtn.className = "viewer-fit-button";
      zoomModeBtn.hidden = true;
      zoomModeBtn.textContent = "Fit";
      actions.append(zoomModeBtn);

      const reloadBtn = document.createElement("button");
      reloadBtn.className = "icon-button";
      reloadBtn.title = "Reload viewer";
      reloadBtn.setAttribute("aria-label", "Reload viewer");
      reloadBtn.append(icon("reload"));
      reloadBtn.addEventListener("click", () => {
        panes.get(id)?.viewer?.bumpLocalReload();
        void act("reload-viewer", { block: id });
      });
      actions.append(reloadBtn);

      const openExternalBtn = document.createElement("button");
      openExternalBtn.className = "icon-button";
      openExternalBtn.title = "Open in new browser tab";
      openExternalBtn.setAttribute("aria-label", "Open in new browser tab");
      openExternalBtn.append(icon("external"));
      openExternalBtn.addEventListener("click", () => {
        const href = panes.get(id)?.viewer?.resolvedHref();
        if (href) window.open(href, "_blank", "noopener,noreferrer");
      });
      actions.append(openExternalBtn);
    }

    const zoom = document.createElement("button");
    zoom.className = "icon-button pane-zoom";
    zoom.append(icon("zoom"));
    zoom.addEventListener("click", () => runCommand("zoom-block", id));
    actions.append(zoom);
    for (const [op, name, glyph] of [
      ["move-pane-to-tab", "Move pane to tab", "move-tab"],
      ["split-right", "Split right", "right"],
      ["split-down", "Split down", "down"],
      ["close-block", "Close pane", "close"],
    ]) {
      const button = document.createElement("button");
      button.className = "icon-button";
      button.title = name;
      button.setAttribute("aria-label", name);
      button.append(icon(glyph));
      button.addEventListener("click", () => runCommand(op, id));
      actions.append(button);
    }
    header.append(title, actions);

    const focusPane = (event: PointerEvent | MouseEvent) => {
      const target = event.target as Element | null;
      const hitInteractive = !!target?.closest(
        "button, input, select, textarea, a, label",
      );
      if (hitInteractive && target?.closest(".pane-header")) return;
      if (!hitInteractive) {
        const entry = panes.get(id);
        if (entry?.viewer) {
          entry.viewer.focus();
        } else if (
          !(event instanceof PointerEvent) ||
          event.pointerType !== "touch"
        ) {
          entry?.terminal?.focus(true);
        }
      }
      if (activeWindow?.focused_block_id !== id)
        void act("focus-block", { block: id });
    };
    header.addEventListener("click", focusPane);
    element.addEventListener("pointerdown", (event) => {
      if (!(event.target as Element).closest(".pane-header")) focusPane(event);
    });

    if (isViewer) {
      const viewport = document.createElement("div");
      viewport.className = "viewer-viewport";
      element.append(header, viewport);
      workspace.append(element);
      const bridge: ViewerBlockBridge = {
        getTargetCandidates: () => {
          const win = view?.windows.find((w) =>
            w.layers.some((l) => l.blocks.some((b) => b.block_id === id)),
          );
          if (!win) return [];
          const out: { id: string; label: string }[] = [];
          for (const layer of win.layers) {
            for (const b of layer.blocks) {
              if (b.block_id === id || b.creator_name !== VIEWER_CREATOR)
                continue;
              const bMeta = view?.viewer_metadata?.[b.block_id];
              if (bMeta?.kind === "directory") continue;
              out.push({
                id: b.block_id,
                label: bMeta?.title || b.label || "Viewer",
              });
            }
          }
          return out;
        },
        openInOtherBlock: (targetPath, mode, explicitTargetBlockId) => {
          if (mode === "tab") {
            const base =
              targetPath.split("/").filter(Boolean).pop() || "Viewer";
            void act("open-viewer", {
              path: targetPath,
              window_label: base,
              focus: true,
            });
            return;
          }
          if (mode === "auto") {
            const candidates = bridge.getTargetCandidates();
            const chosen = explicitTargetBlockId
              ? candidates.find((c) => c.id === explicitTargetBlockId)?.id
              : candidates[0]?.id;
            if (chosen) {
              void act("open-viewer", {
                block: chosen,
                path: targetPath,
                focus: false,
              });
              return;
            }
          }
          void act("split", {
            block: id,
            flavor: VIEWER_FLAVOR,
            direction: "horizontal",
            path: targetPath,
            focus: false,
          });
        },
        openInCurrentBlock: (targetPath, tree) => {
          void act("open-viewer", {
            block: id,
            path: targetPath,
            ...(tree ? { tree: true } : {}),
            focus: false,
          });
        },
      };
      const viewer = new WebViewer(viewport, badge, zoomModeBtn!, bridge);
      pane = { element, bell, zoom, kind: "viewer", viewer };
      panes.set(id, pane);
      const initialMeta = view?.viewer_metadata?.[id];
      if (initialMeta) viewer.update(initialMeta);
    } else {
      const terminal = document.createElement("div");
      terminal.className = "webterm-terminal";
      const viewport = document.createElement("div");
      viewport.className = "terminal-viewport";
      viewport.append(terminal);
      element.append(header, viewport);
      workspace.append(element);
      pane = { element, bell, zoom, kind: "terminal" };
      panes.set(id, pane);
      element.addEventListener("click", () => acknowledgeBell(id), true);
      const url = new URL("api/terminal", document.baseURI);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      url.search = new URLSearchParams({
        session: sessionId,
        block: id,
      }).toString();
      const mounted = pane;
      const ownerSession = sessionId;
      void WebTerminal.create(terminal, url.href, {
        autofocus: false,
        fontSize: textSizeFor(id),
        renderer: rendererChoice,
        bidi: bidiEnabled,
        theme: terminalTheme(),
        canUpload: () => uploadsEnabled,
        uploadFile: (file) => uploadToPane(file, ownerSession, id),
      })
        .then((instance) => {
          if (panes.get(id) === mounted) {
            mounted.terminal = instance;
            const meta = view?.terminal_metadata?.[id];
            if (meta) {
              instance.setViewerBusy(
                meta.viewer_busy === true,
                meta.browser_viewer === true,
              );
            }
            instance.setWorkspaceAvailable(workspaceReady);
            const active = activeWindow?.focused_block_id === id;
            instance.setCursorBlink(active);
            if (active) {
              focusTerminal();
              runSearch();
            }
          } else instance.dispose();
        })
        .catch((error) => {
          terminal.textContent = String(error);
        });
    }
  }
  if (isViewer) {
    const meta = view?.viewer_metadata?.[id];
    pane.element.querySelector(".pane-label")!.textContent =
      meta?.title || block.label || "Viewer";
    setElementIcon(
      pane.element.querySelector(".pane-title"),
      viewerIconName(meta),
    );
    if (meta) pane.viewer?.update(meta);
    pane.viewer?.refreshTargets();
  } else {
    pane.element.querySelector(".pane-label")!.textContent =
      block.label || "Shell";
  }
  const active = activeWindow?.focused_block_id === id;
  pane.element.classList.toggle("active", active);
  pane.terminal?.setCursorBlink(active);
  const zoomed = activeWindow?.zoomed_block_id;
  const wasZoomHidden = pane.element.classList.contains("-zoom-hidden");
  const zoomHidden = zoomed !== undefined && zoomed !== id;
  pane.element.classList.toggle("-zoom-hidden", zoomHidden);
  pane.viewer?.setVisible(!zoomHidden);
  if (wasZoomHidden && !zoomHidden) pane.terminal?.restorePresentation();
  const maximised = zoomed === id;
  const zoomLabel = maximised ? "Restore Pane" : "Zoom Pane";
  if (pane.zoom.getAttribute("aria-label") !== zoomLabel) {
    // Rex shows each pane-header button's shortcut on hover.
    pane.zoom.title = `${zoomLabel} (⇧⌘↵)`;
    pane.zoom.setAttribute("aria-keyshortcuts", "Shift+Meta+Enter");
    pane.zoom.setAttribute("aria-label", zoomLabel);
    pane.zoom
      .querySelector("use")!
      .setAttribute("href", maximised ? "#icon-restore" : "#icon-zoom");
  }
  place(pane.element, maximised ? [0, 0, 1, 1] : rect);
}

function firstBlock(node: Layout): string | null {
  return node.split ? firstBlock(node.split.before) : (node.block_id ?? null);
}

function placeDivider(divider: HTMLElement, node: Layout) {
  const { direction, ratio } = node.split!;
  const [x, y, width, height] = node.rect;
  const horizontal = direction === "horizontal";
  place(
    divider,
    horizontal
      ? [x + width * ratio, y, 0, height]
      : [x, y + height * ratio, width, 0],
  );
  Object.assign(
    divider.style,
    horizontal
      ? { width: "9px", marginLeft: "-4px", cursor: "col-resize" }
      : { height: "9px", marginTop: "-4px", cursor: "row-resize" },
  );
  divider.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
}

function placePreview(node: Layout) {
  if (node.split) {
    const divider = workspace.querySelector<HTMLElement>(
      `[data-split="${CSS.escape(node.split.split_id)}"]`,
    );
    if (divider) placeDivider(divider, node);
    placePreview(node.split.before);
    placePreview(node.split.after);
  } else if (node.block_id) {
    const pane = panes.get(node.block_id);
    if (pane) place(pane.element, node.rect);
  }
}

function renderLayout(
  node: Layout,
  blocks: Map<string, Block>,
  keep: Set<string>,
) {
  if (!node.split) {
    const block = node.block_id && blocks.get(node.block_id);
    if (block) mountPane(block, node.rect, keep);
    return;
  }

  const { before, after, direction, ratio, split_id } = node.split;
  renderLayout(before, blocks, keep);
  renderLayout(after, blocks, keep);
  if (activeWindow?.zoomed_block_id) return;

  const horizontal = direction === "horizontal";
  const [x, y, width, height] = node.rect;
  const divider = document.createElement("div");
  divider.className = "divider";
  divider.dataset.split = split_id;
  divider.tabIndex = 0;
  divider.setAttribute("role", "separator");
  divider.setAttribute("aria-label", "Resize split");
  divider.setAttribute(
    "aria-orientation",
    horizontal ? "vertical" : "horizontal",
  );
  placeDivider(divider, node);

  const resize = async (next: number) => {
    const beforeId = firstBlock(before);
    const afterId = firstBlock(after);
    if (beforeId && afterId) {
      await act("resize-split", {
        before: beforeId,
        after: afterId,
        direction,
        ratio: Math.min(0.95, Math.max(0.05, next)),
      });
      // Reconcile the preview with the daemon, including a rejected resize.
      if (!dragging) render();
    }
  };
  let pointerId: number | undefined;
  let previewFrame: number | undefined;
  let previewRatio = ratio;
  const paintPreview = () => {
    previewFrame = undefined;
    placePreview(previewSplit(node, previewRatio));
  };
  const pointerRatio = (event: PointerEvent) => {
    const box = workspace.getBoundingClientRect();
    return Math.min(
      0.95,
      Math.max(
        0.05,
        horizontal
          ? ((event.clientX - box.left) / box.width - x) / width
          : ((event.clientY - box.top) / box.height - y) / height,
      ),
    );
  };
  const endDrag = (commit = false) => {
    if (pointerId === undefined) return;
    const captured = pointerId;
    pointerId = undefined;
    if (previewFrame !== undefined) cancelAnimationFrame(previewFrame);
    previewFrame = undefined;
    if (!commit) placePreview(node);
    dragging = false;
    document.body.classList.remove("resizing-columns", "resizing-rows");
    window.removeEventListener("blur", cancelDrag);
    if (divider.hasPointerCapture(captured))
      divider.releasePointerCapture(captured);
  };
  const cancelDrag = () => endDrag();
  divider.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || dragging || acting) return;
    event.preventDefault();
    pointerId = event.pointerId;
    dragging = true;
    document.body.classList.add(
      horizontal ? "resizing-columns" : "resizing-rows",
    );
    divider.focus({ preventScroll: true });
    divider.setPointerCapture(event.pointerId);
    window.addEventListener("blur", cancelDrag);
  });
  divider.addEventListener("pointermove", (event) => {
    if (event.pointerId !== pointerId) return;
    event.preventDefault();
    previewRatio = pointerRatio(event);
    if (previewFrame === undefined)
      previewFrame = requestAnimationFrame(paintPreview);
  });
  divider.addEventListener("lostpointercapture", cancelDrag);
  divider.addEventListener("pointercancel", cancelDrag);
  divider.addEventListener("pointerup", (event) => {
    if (event.pointerId !== pointerId) return;
    event.preventDefault();
    previewRatio = pointerRatio(event);
    if (previewFrame !== undefined) cancelAnimationFrame(previewFrame);
    paintPreview();
    endDrag(true);
    void resize(previewRatio);
  });
  divider.addEventListener("keydown", (event) => {
    const step =
      event.key === (horizontal ? "ArrowLeft" : "ArrowUp")
        ? -0.05
        : event.key === (horizontal ? "ArrowRight" : "ArrowDown")
          ? 0.05
          : 0;
    if (step) {
      event.preventDefault();
      void resize(ratio + step);
    }
  });
  workspace.append(divider);
}

function render() {
  paneDrag.cancel();
  if (chooser.open && chooserMode === "move-pane") renderChooser();
  const previousBlock = activeWindow?.focused_block_id;
  activeWindow = view?.windows?.find(
    (entry) => entry.window_id === view?.active_window_id,
  );
  windows.replaceChildren(
    ...(view?.windows ?? []).map((entry) => {
      const button = document.createElement("button");
      button.className = "window-tab";
      button.dataset.window = entry.window_id;
      const label = document.createElement("span");
      label.textContent = entry.label || "Group 1";
      button.title = label.textContent;
      button.append(icon(windowIconName(entry)), label);
      button.setAttribute("aria-current", String(entry === activeWindow));
      button.addEventListener("click", () => {
        if (entry.window_id !== activeWindow?.window_id)
          void act("focus-window", { window: entry.window_id });
        else focusTerminal();
      });
      button.addEventListener("dblclick", () =>
        runCommand("rename-window", undefined, entry.label, entry.window_id),
      );
      return button;
    }),
  );
  const focusedSplit = (document.activeElement as HTMLElement | null)?.dataset
    .split;
  for (const divider of workspace.querySelectorAll(".divider"))
    divider.remove();
  const keep = new Set<string>();
  for (const layer of activeWindow?.layers ?? []) {
    if (layer.kind === "tiled" && layer.layout) {
      renderLayout(
        layer.layout,
        new Map(layer.blocks?.map((block) => [block.block_id, block])),
        keep,
      );
    }
  }
  for (const [id, pane] of panes) {
    if (keep.has(id)) continue;
    pane.terminal?.dispose();
    pane.viewer?.dispose();
    pane.element.remove();
    panes.delete(id);
  }
  workspace.querySelector(".empty-state")?.remove();
  if (!keep.size) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    const label = document.createElement("p");
    label.textContent = !workspaceReady
      ? "Waiting for the selected workspace"
      : view
        ? "Open a terminal to get started"
        : "Your sessions, ready when you are";
    const button = document.createElement("button");
    button.className = "primary";
    button.textContent = view ? "New tab" : "New session";
    button.addEventListener("click", () =>
      runCommand(view ? "new-window" : "create"),
    );
    empty.append(icon("terminal"), label, button);
    workspace.append(empty);
  }
  if (focusedSplit) {
    workspace
      .querySelector<HTMLElement>(`[data-split="${CSS.escape(focusedSplit)}"]`)
      ?.focus();
  }
  syncWorkspaceControls();
  if (previousBlock !== activeWindow?.focused_block_id) {
    focusTerminal();
    runSearch();
  }
}

function runCommand(
  op: string,
  block = activeWindow?.focused_block_id,
  initialName = "",
  window = activeWindow?.window_id,
) {
  chooser.close();
  if (!canAct(op)) return;
  if (op === "upload-file") {
    uploadInput.click();
    return;
  }
  if (op === "previous-prompt" || op === "next-prompt") {
    if (
      !panes
        .get(block ?? "")
        ?.terminal?.navigatePrompt(op === "previous-prompt")
    )
      status.textContent = "No retained prompt in that direction.";
    focusTerminal();
    return;
  }
  if (op === "export-text" || op === "export-html" || op === "export-vt") {
    void exportFocused(op.slice(7) as "text" | "html" | "vt");
    return;
  }
  if (op === "reload-viewer" && block) {
    panes.get(block)?.viewer?.bumpLocalReload();
    void act("reload-viewer", { block });
    return;
  }
  if (
    op === "create" ||
    op === "open-viewer" ||
    op === "open-file-browser" ||
    op === "change-viewer" ||
    op === "rename" ||
    op === "rename-window" ||
    op === "destroy" ||
    op === "close-block"
  ) {
    const openingTree = op === "open-file-browser";
    const openingViewer =
      op === "open-viewer" || op === "change-viewer" || openingTree;
    const renaming = op === "rename" || op === "rename-window";
    const naming = op === "create" || renaming || openingViewer;
    const isViewerPane = panes.get(block ?? "")?.kind === "viewer";
    const label =
      op === "create"
        ? "New session"
        : openingTree
          ? "Open file browser"
          : op === "open-viewer"
            ? "Open viewer"
            : op === "change-viewer"
              ? "Change viewer target"
              : op === "rename-window"
                ? "Rename tab"
                : op === "rename"
                  ? "Rename session"
                  : op === "destroy"
                    ? "End session?"
                    : "Close pane?";
    document.querySelector("#action-title")!.textContent = label;
    document.querySelector("#action-description")!.textContent = openingTree
      ? "Enter the starting directory path for the file browser."
      : openingViewer
        ? "Enter a workspace path (file or directory) or an HTTP(S) URL."
        : naming
          ? op === "create"
            ? "Start a new terminal workspace."
            : op === "rename-window"
              ? "Choose a name for this tab."
              : "Choose a name for this workspace."
          : op === "destroy"
            ? `This will end “${view?.label || "this session"}” and its running programs.`
            : isViewerPane
              ? "This will close this viewer pane."
              : "This will close this terminal and its running program.";
    const nameLabel = document.querySelector<HTMLElement>("#action-label")!;
    nameLabel.hidden = !naming;
    nameLabel.textContent = openingTree
      ? "Directory path"
      : openingViewer
        ? "Path or URL"
        : op === "rename-window"
          ? "Tab name"
          : "Session name";
    actionName.hidden = !naming;
    actionName.disabled = !naming;
    actionName.maxLength = openingViewer ? 1024 : 128;
    actionName.placeholder = openingTree
      ? "Type to find a directory (e.g. src, docs, or /path)…"
      : openingViewer
        ? "report.html or ."
        : "";
    resetTreeTypeahead(openingTree);
    const existingMeta = block ? view?.viewer_metadata?.[block] : undefined;
    actionName.value =
      op === "change-viewer"
        ? existingMeta?.url || existingMeta?.path || "."
        : openingTree
          ? initialName || focusedPaneDirectory()
          : op === "open-viewer"
            ? initialName || "."
            : op === "rename"
              ? (view?.label ?? "")
              : op === "rename-window"
                ? initialName || activeWindow?.label || ""
                : initialName;
    const submit = document.querySelector<HTMLButtonElement>("#action-submit")!;
    submit.textContent =
      op === "create"
        ? "Create session"
        : openingTree
          ? "Open file browser"
          : openingViewer
            ? op === "change-viewer"
              ? "Load target"
              : "Open viewer"
            : renaming
              ? "Save name"
              : op === "destroy"
                ? "End session"
                : "Close pane";
    submit.classList.toggle("danger", !naming);
    const targetSession = sessionId;
    pendingAction = () => {
      if (openingTree) {
        const rawVal = actionName.value;
        const fallbackDir = focusedPaneDirectory();
        const snapshotSuggestions = [...treeSuggestions];
        const snapshotSelected = treeSelectedIndex;
        const wasStale = treeSuggestionsStale;
        void (async () => {
          let chosen: string;
          if (wasStale) {
            const controller = new AbortController();
            const timeout = globalThis.setTimeout(
              () => controller.abort(),
              350,
            );
            try {
              const res = await api<{ directories?: unknown }>(
                `/api/directories?${new URLSearchParams({ q: rawVal })}`,
                undefined,
                controller,
              );
              const fresh = Array.isArray(res.directories)
                ? res.directories.filter(
                    (d): d is string => typeof d === "string",
                  )
                : [];
              chosen = resolveSubmittedDirectory(
                rawVal,
                fresh,
                fresh.length > 0 ? 0 : -1,
                false,
                fallbackDir,
              );
            } catch {
              chosen = resolveSubmittedDirectory(
                rawVal,
                [],
                -1,
                true,
                fallbackDir,
              );
            } finally {
              globalThis.clearTimeout(timeout);
            }
          } else {
            chosen = resolveSubmittedDirectory(
              rawVal,
              snapshotSuggestions,
              snapshotSelected,
              false,
              fallbackDir,
            );
          }
          await act("open-viewer", {
            session: targetSession,
            path: chosen,
            tree: true,
          });
        })();
        return;
      }
      if (openingViewer) {
        const target = actionName.value.trim() || ".";
        const isUrl = /^https?:\/\//i.test(target);
        void act("open-viewer", {
          session: targetSession,
          ...(op === "change-viewer" && block ? { block } : {}),
          ...(isUrl ? { url: target } : { path: target }),
        });
        return;
      }
      void act(op, {
        session: targetSession,
        block,
        ...(op === "rename-window" ? { window } : {}),
        ...(naming ? { label: actionName.value.trim() } : {}),
      });
    };
    actionDialog.showModal();
    if (openingTree) {
      void loadTreeSuggestions(actionName.value);
    }
    if (naming) {
      actionName.focus();
      actionName.select();
    } else
      actionDialog.querySelector<HTMLButtonElement>("[data-dismiss]")!.focus();
    return;
  }
  if (op === "move-pane-to-tab" && block && view && activeWindow) {
    const ownerWindow =
      view.windows.find((entry) =>
        entry.layers.some((layer) =>
          layer.blocks?.some((item) => item.block_id === block),
        ),
      ) ?? activeWindow;
    movePicker = {
      block,
      session: sessionId,
      window: ownerWindow.window_id,
      revision: view.revision,
    };
    openChooser("move-pane");
  } else if (op === "move-block-to-new-tab" && block) {
    void act(op, { block, layout_revision: view?.revision });
  } else if (op === "zoom-block" && block) {
    void act(op, { block, layout_revision: view?.revision });
  } else if (op === "split-right" || op === "split-down") {
    void act("split", {
      block,
      direction: op === "split-right" ? "horizontal" : "vertical",
    });
  } else void act(op);
}

function swapDirection(direction: Direction) {
  const window = activeWindow;
  if (!view || !window) return;
  const block = window.focused_block_id;
  const other = neighbour(window, block, direction);
  if (!other) return;
  chooser.close();
  void act("swap-blocks", {
    block,
    other_block: other,
    layout_revision: view.revision,
  });
}

type Choice = {
  label: string;
  glyph: string;
  run: () => void;
  current?: boolean;
  hint?: string;
  swatches?: readonly string[];
  keys?: string;
  danger?: boolean;
  disabled?: boolean;
};
const arrows: Record<Direction, string> = {
  Left: "←",
  Right: "→",
  Up: "↑",
  Down: "↓",
};

function renderChooser() {
  const query = filter.value.trim().toLocaleLowerCase();
  chooserItems.replaceChildren();
  let choices: Choice[];
  if (chooserMode === "sessions") {
    choices = sessionList.map((session) => ({
      label: session.label || "Start",
      glyph: "terminal",
      current: session.session_id === sessionId,
      hint: session.session_id === sessionId ? "Current" : undefined,
      run: () => {
        chooser.close();
        selectSession(session.session_id);
        void refresh();
      },
    }));
  } else if (chooserMode === "themes") {
    const systemTheme = resolveWorkspaceTheme("auto", appearance.matches);
    choices = [
      {
        label: "System (GitHub Light / Dark)",
        glyph: "theme",
        current: themePreference === "auto",
        hint:
          themePreference === "auto"
            ? `Active · ${systemTheme.label}`
            : systemTheme.label,
        swatches: [
          systemTheme.surface,
          systemTheme.accent,
          systemTheme.terminal.green,
          systemTheme.terminal.yellow,
          systemTheme.terminal.red,
        ],
        run: () => {
          chooser.close();
          chooseTheme("auto");
        },
      },
      ...WORKSPACE_THEMES.map((theme) => {
        const pair = getWorkspaceTheme(theme.complement);
        return {
          label: theme.label,
          glyph: "theme",
          current: themePreference === theme.id,
          hint: `${theme.appearance === "dark" ? "Dark" : "Light"}${pair ? ` · pairs with ${pair.label}` : ""}`,
          swatches: [
            theme.surface,
            theme.accent,
            theme.terminal.green,
            theme.terminal.yellow,
            theme.terminal.red,
          ],
          run: () => {
            chooser.close();
            chooseTheme(theme.id);
          },
        };
      }),
    ];
  } else if (chooserMode === "move-pane") {
    const source = movePicker;
    choices =
      source && source.session === sessionId
        ? (view?.windows ?? [])
            .filter((window) => window.window_id !== source.window)
            .map((window) => ({
              label: window.label,
              glyph: "terminal",
              disabled: !workspaceReady || source.revision !== view?.revision,
              run: () => {
                chooser.close();
                void act("move-block", {
                  session: source.session,
                  block: source.block,
                  anchor_block: window.focused_block_id,
                  direction: "horizontal",
                  side: "after",
                  layout_revision: source.revision,
                });
              },
            }))
        : [];
  } else {
    choices = [
      {
        label: "Change session",
        glyph: "session",
        run: () => openChooser("sessions"),
        hint: "⌘K / Ctrl+K",
      },
      { label: "New session", glyph: "plus", run: () => runCommand("create") },
      {
        label: "Change theme…",
        glyph: "theme",
        hint:
          themePreference === "auto"
            ? `System · ${activeTheme.label}`
            : activeTheme.label,
        run: () => openChooser("themes"),
      },
      {
        label: `Switch to ${getWorkspaceTheme(activeTheme.complement)?.label ?? "complement"}`,
        glyph: "theme",
        hint: activeTheme.appearance === "dark" ? "Light" : "Dark",
        run: () => {
          chooser.close();
          chooseTheme(activeTheme.complement);
        },
      },
      ...(view
        ? [
            {
              label: "New tab",
              glyph: "plus",
              run: () => runCommand("new-window"),
            },
            {
              label: "Open viewer…",
              glyph: "viewer",
              run: () => runCommand("open-viewer"),
            },
            {
              label: "Open file browser…",
              glyph: "folder-tree",
              run: () => runCommand("open-file-browser"),
            },
            ...(panes.get(activeWindow?.focused_block_id ?? "")?.kind ===
            "viewer"
              ? [
                  {
                    label: "Change viewer target…",
                    glyph: viewerIconName(
                      view?.viewer_metadata?.[
                        activeWindow?.focused_block_id ?? ""
                      ],
                    ),
                    run: () =>
                      runCommand(
                        "change-viewer",
                        activeWindow?.focused_block_id,
                      ),
                  },
                  {
                    label: "Reload viewer",
                    glyph: "reload",
                    run: () =>
                      runCommand(
                        "reload-viewer",
                        activeWindow?.focused_block_id,
                      ),
                  },
                ]
              : []),
            {
              label: "Rename tab",
              glyph: "terminal",
              run: () => runCommand("rename-window"),
            },
            {
              label:
                rendererChoice === "webgpu"
                  ? "Use Canvas renderer (reload)"
                  : "Try WebGPU compositor (reload)",
              glyph: "terminal",
              run: () =>
                chooseRenderer(
                  rendererChoice === "webgpu" ? "canvas" : "webgpu",
                ),
            },
            {
              label: bidiEnabled
                ? "Disable RTL/BiDi (reload)"
                : "Enable RTL/BiDi (reload)",
              glyph: "terminal",
              run: chooseBidi,
            },
            ...(uploadsEnabled
              ? [
                  {
                    label: "Upload files…",
                    glyph: "plus",
                    run: () => runCommand("upload-file"),
                  },
                ]
              : []),
            {
              label: "Previous prompt",
              glyph: "terminal",
              run: () => runCommand("previous-prompt"),
            },
            {
              label: "Next prompt",
              glyph: "terminal",
              run: () => runCommand("next-prompt"),
            },
            {
              label: "Export terminal as text",
              glyph: "terminal",
              run: () => runCommand("export-text"),
            },
            {
              label: "Export terminal as HTML",
              glyph: "terminal",
              run: () => runCommand("export-html"),
            },
            {
              label: "Export terminal as VT",
              glyph: "terminal",
              run: () => runCommand("export-vt"),
            },
            {
              label: "Rename session",
              glyph: "session",
              run: () => runCommand("rename"),
            },
            {
              label: "End session",
              glyph: "close",
              run: () => runCommand("destroy"),
              danger: true,
            },
          ]
        : []),
      ...(activeWindow?.focused_block_id
        ? [
            {
              label: "Zoom Pane",
              glyph: activeWindow.zoomed_block_id ? "restore" : "zoom",
              run: () => runCommand("zoom-block"),
              hint: "⇧⌘↵",
              keys: "Shift+Meta+Enter",
            },
            ...(panes.get(activeWindow.focused_block_id)?.kind === "terminal"
              ? [
                  {
                    label: "Increase Text Size",
                    glyph: "terminal",
                    hint: "Ctrl++ / ⌘+",
                    keys: "Control+Equal Meta+Equal",
                    run: () => {
                      chooser.close();
                      applyTextZoom(activeWindow!.focused_block_id, "increase");
                      focusTerminal();
                    },
                  },
                  {
                    label: "Decrease Text Size",
                    glyph: "terminal",
                    hint: "Ctrl+- / ⌘-",
                    keys: "Control+Minus Meta+Minus",
                    run: () => {
                      chooser.close();
                      applyTextZoom(activeWindow!.focused_block_id, "decrease");
                      focusTerminal();
                    },
                  },
                  {
                    label: "Reset Text Size",
                    glyph: "terminal",
                    hint: "Ctrl+0 / ⌘0",
                    keys: "Control+Digit0 Meta+Digit0",
                    run: () => {
                      chooser.close();
                      applyTextZoom(activeWindow!.focused_block_id, "reset");
                      focusTerminal();
                    },
                  },
                ]
              : []),
            {
              label: "Move Pane to Tab…",
              glyph: "move-tab",
              run: () => runCommand("move-pane-to-tab"),
            },
            {
              label: "Move Pane to New Tab",
              glyph: "plus",
              run: () => runCommand("move-block-to-new-tab"),
            },
            ...directions.map((direction) => ({
              label: `Move Pane ${direction}`,
              glyph: "terminal",
              hint: `⌥⇧⌘${arrows[direction]}`,
              keys: `Alt+Shift+Meta+Arrow${direction}`,
              disabled:
                !activeWindow ||
                !neighbour(
                  activeWindow,
                  activeWindow.focused_block_id,
                  direction,
                ),
              run: () => swapDirection(direction),
            })),
            {
              label: "Split right",
              glyph: "right",
              run: () => runCommand("split-right"),
            },
            {
              label: "Split down",
              glyph: "down",
              run: () => runCommand("split-down"),
            },
            {
              label: "Close pane",
              glyph: "close",
              run: () => runCommand("close-block"),
              danger: true,
            },
          ]
        : []),
    ];
  }
  choices = choices.filter((choice) =>
    choice.label.toLocaleLowerCase().includes(query),
  );
  const appendChoice = (choice: Choice) => {
    const button = document.createElement("button");
    button.className = "chooser-item";
    button.disabled = choice.disabled === true;
    if (choice.danger) button.classList.add("danger");
    if (choice.current) button.setAttribute("aria-current", "true");
    const label = document.createElement("span");
    label.textContent = choice.label;
    button.append(icon(choice.glyph), label);
    if (choice.swatches?.length) {
      const swatches = document.createElement("span");
      swatches.className = "theme-swatches";
      swatches.setAttribute("aria-hidden", "true");
      for (const color of choice.swatches) {
        const dot = document.createElement("i");
        dot.className = "theme-swatch";
        dot.style.background = color;
        swatches.append(dot);
      }
      button.append(swatches);
    }
    if (choice.hint) {
      const hint = document.createElement("small");
      hint.textContent = choice.hint;
      // Keep the accessible name to the command; expose the keys separately.
      hint.setAttribute("aria-hidden", "true");
      button.append(hint);
    }
    if (choice.keys) button.setAttribute("aria-keyshortcuts", choice.keys);
    button.addEventListener("click", choice.run);
    chooserItems.append(button);
  };
  choices.forEach(appendChoice);
  if (chooserMode === "sessions") {
    const divider = document.createElement("div");
    divider.className = "chooser-divider";
    chooserItems.append(divider);
    appendChoice({
      label: query ? `Create “${filter.value.trim()}”` : "New session",
      glyph: "plus",
      run: () => runCommand("create", undefined, filter.value.trim()),
    });
    if (!query && view) {
      appendChoice({
        label: "Rename session",
        glyph: "session",
        run: () => runCommand("rename"),
      });
      appendChoice({
        label: "End session",
        glyph: "close",
        run: () => runCommand("destroy"),
        danger: true,
      });
    }
  } else if (chooserMode === "move-pane") {
    const source = movePicker;
    if (source && source.session === sessionId) {
      if (choices.length) {
        const divider = document.createElement("div");
        divider.className = "chooser-divider";
        chooserItems.append(divider);
      }
      const tabLabel = filter.value.trim();
      appendChoice({
        label: tabLabel ? `Move to new tab “${tabLabel}”` : "Move to new tab",
        glyph: "plus",
        disabled: !workspaceReady || source.revision !== view?.revision,
        run: () => {
          chooser.close();
          void act("move-block-to-new-tab", {
            session: source.session,
            block: source.block,
            ...(tabLabel ? { window_label: tabLabel } : {}),
            layout_revision: source.revision,
          });
        },
      });
    }
  } else if (!choices.length) {
    const empty = document.createElement("p");
    empty.className = "chooser-empty";
    empty.textContent =
      chooserMode === "themes" ? "No matching themes" : "No matching commands";
    chooserItems.append(empty);
  }
}

function openChooser(mode: typeof chooserMode) {
  if (actionDialog.open) return;
  chooserMode = mode;
  document.querySelector("#chooser-title")!.textContent =
    mode === "sessions"
      ? "Sessions"
      : mode === "move-pane"
        ? "Move Pane to Tab…"
        : mode === "themes"
          ? "Themes"
          : "Commands";
  document.querySelector("#chooser-hint")!.textContent =
    mode === "sessions"
      ? "Select a session to resume it"
      : mode === "move-pane"
        ? "Select a destination tab or move to a new tab"
        : mode === "themes"
          ? "Select a theme"
          : "↑ ↓ to navigate · enter to run";
  filter.placeholder =
    mode === "sessions"
      ? "Filter or create…"
      : mode === "move-pane"
        ? "Filter tabs or name a new tab…"
        : mode === "themes"
          ? "Filter themes…"
          : "Type a command…";
  filter.setAttribute(
    "aria-label",
    mode === "sessions"
      ? "Filter sessions"
      : mode === "move-pane"
        ? "Filter tabs"
        : mode === "themes"
          ? "Filter themes"
          : "Filter commands",
  );
  filter.value = "";
  renderChooser();
  if (!chooser.open) chooser.showModal();
  filter.focus();
}

filter.addEventListener("input", renderChooser);
chooser.addEventListener("keydown", (event) => {
  const buttons = [
    ...chooserItems.querySelectorAll<HTMLButtonElement>(
      "button:not(:disabled)",
    ),
  ];
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (!buttons.length) return;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "ArrowDown"
        ? (index + 1) % buttons.length
        : index < 0
          ? buttons.length - 1
          : (index - 1 + buttons.length) % buttons.length;
    buttons[next]?.focus();
  } else if (event.key === "Enter" && document.activeElement === filter) {
    event.preventDefault();
    buttons[0]?.click();
  }
});
actionName.addEventListener("input", () => {
  if (!treeTypeaheadActive) return;
  treeSuggestionsStale = true;
  treeMovedDuringLoad = false;
  actionSuggestions.setAttribute("aria-busy", "true");
  window.clearTimeout(treeDebounceTimer);
  const val = actionName.value;
  treeDebounceTimer = window.setTimeout(() => {
    void loadTreeSuggestions(val);
  }, 35);
});
actionName.addEventListener("keydown", (event) => {
  if (!treeTypeaheadActive || event.isComposing || event.keyCode === 229) {
    return;
  }
  if (
    (event.key === "ArrowDown" || event.key === "ArrowUp") &&
    treeSuggestions.length > 0
  ) {
    event.preventDefault();
    treeMovedDuringLoad = true;
    treeSelectedIndex =
      event.key === "ArrowDown"
        ? (treeSelectedIndex + 1) % treeSuggestions.length
        : treeSelectedIndex <= 0
          ? treeSuggestions.length - 1
          : treeSelectedIndex - 1;
    syncTreeActiveOption();
    return;
  }
  if (
    event.key === "Tab" &&
    !event.shiftKey &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !treeSuggestionsStale &&
    treeSelectedIndex >= 0 &&
    treeSelectedIndex < treeSuggestions.length
  ) {
    const completed = completeDirectoryInput(
      actionName.value,
      treeSuggestions[treeSelectedIndex],
    );
    if (completed !== null) {
      event.preventDefault();
      actionName.value = completed;
      actionName.setSelectionRange(completed.length, completed.length);
      treeSuggestionsStale = true;
      void loadTreeSuggestions(completed);
    }
  }
});
actionForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const action = pendingAction;
  pendingAction = undefined;
  action?.();
  if (actionDialog.open) actionDialog.close();
});
for (const dialog of [chooser, actionDialog]) {
  dialog
    .querySelectorAll("[data-dismiss]")
    .forEach((button) =>
      button.addEventListener("click", () => dialog.close()),
    );
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) {
      const box = dialog.getBoundingClientRect();
      if (
        event.clientX < box.left ||
        event.clientX > box.right ||
        event.clientY < box.top ||
        event.clientY > box.bottom
      )
        dialog.close();
    }
  });
  dialog.addEventListener("close", () => {
    if (dialog === actionDialog) {
      pendingAction = undefined;
      resetTreeTypeahead(false);
    }
    focusTerminal();
  });
}
document
  .querySelector("#session-switcher")!
  .addEventListener("click", () => openChooser("sessions"));
document
  .querySelector("#theme-switcher")!
  .addEventListener("click", () => openChooser("themes"));
document
  .querySelector("#command-palette")!
  .addEventListener("click", () => openChooser("commands"));
document.querySelectorAll<HTMLButtonElement>("[data-op]").forEach((button) => {
  button.addEventListener("click", () => runCommand(button.dataset.op!));
});
document.addEventListener(
  "keydown",
  (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (
      event.key === "Enter" &&
      event.metaKey &&
      event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      workspaceReady &&
      activeWindow?.focused_block_id &&
      !chooser.open &&
      !actionDialog.open &&
      searchBar.hidden
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) runCommand("zoom-block");
      return;
    }
    if (
      event.metaKey &&
      event.altKey &&
      event.shiftKey &&
      !event.ctrlKey &&
      event.key.startsWith("Arrow") &&
      workspaceReady &&
      !chooser.open &&
      !actionDialog.open &&
      searchBar.hidden
    ) {
      const direction = directions.find((item) => event.key === "Arrow" + item);
      if (direction) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) swapDirection(direction);
        return;
      }
    }
    // Per-pane text zoom. Capture phase + preventDefault keeps the browser
    // from zooming the whole UI; only the focused terminal pane changes.
    // Dialogs and search keep their own keys (and browser zoom) untouched.
    const zoomAction = textZoomAction(event);
    if (
      zoomAction &&
      workspaceReady &&
      !chooser.open &&
      !actionDialog.open &&
      searchBar.hidden &&
      activeWindow?.focused_block_id &&
      panes.get(activeWindow.focused_block_id)?.kind === "terminal"
    ) {
      event.preventDefault();
      event.stopPropagation();
      applyTextZoom(activeWindow.focused_block_id, zoomAction);
      return;
    }
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === "f" && !event.shiftKey && !chooser.open && !actionDialog.open) {
      event.preventDefault();
      event.stopPropagation();
      openSearch();
      return;
    }
    if ((key === "k" && !event.shiftKey) || (key === "p" && event.shiftKey)) {
      event.preventDefault();
      event.stopPropagation();
      openChooser(key === "k" ? "sessions" : "commands");
    }
  },
  true,
);
appearance.addEventListener("change", () => {
  if (themePreference === "auto") syncTheme("auto");
});
window.addEventListener("storage", (event) => {
  if (event.key === themeStorageKey) syncTheme(loadThemePreference());
});
syncTheme(themePreference);

const paneDrag = installPaneDrag(
  workspace,
  windows,
  () =>
    !workspaceReady || dragging || acting || !view || !activeWindow
      ? undefined
      : {
          session: sessionId,
          revision: view.revision,
          active: activeWindow.window_id,
          windows: view.windows,
          titles: {
            ...Object.fromEntries(
              Object.entries(view.viewer_metadata ?? {}).map(([k, v]) => [
                k,
                { title: v.title },
              ]),
            ),
            ...view.terminal_metadata,
          },
        },
  (start) =>
    workspaceReady &&
    !acting &&
    !dragging &&
    start.session === sessionId &&
    start.revision === view?.revision,
  (start, block, target) => {
    const { op, ...fields } = target;
    void act(op, {
      ...fields,
      block,
      session: start.session,
      layout_revision: start.revision,
    });
  },
);

render();
showWorkspaceStatus("Loading workspace…");
void refresh();
setInterval(() => {
  if (!document.hidden) void refresh();
}, 1500);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh(true);
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) void refresh(true);
});
