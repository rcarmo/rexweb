import { WebTerminal } from "./webterm/terminal";
import { bindWorkspaceViewport } from "./viewport";
import { previewSplit, type Layout, type Rect } from "./layout";

bindWorkspaceViewport();

const endpoint = (path: string) => new URL(path.replace(/^\//, ""), document.baseURI).href;

interface Block {
  block_id: string;
  label: string;
}

interface Session {
  session_id: string;
  label: string;
}

interface WorkspaceWindow {
  window_id: string;
  label: string;
  focused_block_id?: string;
  layers: { kind: string; layout: Layout | null; blocks: Block[] | null }[] | null;
}

interface TerminalMetadata { title:string; pwd:string; revision:number; state:string; app?:string; message?:string; status_title?:string; progress?:number; bell_count?:number; }
interface View extends Session {
  terminal_metadata?:Record<string,TerminalMetadata>;
  revision: number;
  active_window_id?: string;
  windows: WorkspaceWindow[] | null;
}

interface WorkspaceSnapshot {
  sessions: Session[];
  view: View | null;
}

const sessionLabel = document.querySelector<HTMLElement>("#session-label")!;
const windows = document.querySelector<HTMLElement>("#windows")!;
const workspace = document.querySelector<HTMLElement>("#workspace")!;
const status = document.querySelector<HTMLElement>("#status")!;
const chooser = document.querySelector<HTMLDialogElement>("#chooser")!;
const filter = document.querySelector<HTMLInputElement>("#chooser-filter")!;
const chooserItems = document.querySelector<HTMLElement>("#chooser-items")!;
const actionDialog = document.querySelector<HTMLDialogElement>("#action-dialog")!;
const actionName = document.querySelector<HTMLInputElement>("#action-name")!;
const appearance = matchMedia("(prefers-color-scheme: dark)");

const panes = new Map<string, { element: HTMLElement; bell: HTMLElement; terminal?: WebTerminal }>();
const baseTitle = document.title;
const bellIcon = "🔔";
const pendingBells = new Map<string, number>();
const acknowledgedBells = new Map<string, number>();
const bellKey = (id: string) => `rexweb:bell-ack:${new URL(document.baseURI).pathname}:${id}`;
const rendererChoice = new URLSearchParams(location.search).get('renderer') === 'webgpu' ? 'webgpu' : 'canvas';
const bidiEnabled = new URLSearchParams(location.search).get('bidi') === '1';
function chooseBidi() {
  const url = new URL(location.href);
  if (bidiEnabled) url.searchParams.delete('bidi'); else url.searchParams.set('bidi', '1');
  if (sessionId) url.searchParams.set('session', sessionId);
  location.assign(url.href);
}
function chooseRenderer(renderer: 'canvas' | 'webgpu') {
  const url = new URL(location.href);
  if (renderer === 'canvas') url.searchParams.delete('renderer'); else url.searchParams.set('renderer', renderer);
  if (sessionId) url.searchParams.set('session', sessionId);
  location.assign(url.href);
}
let sessionId = new URLSearchParams(location.search).get("session") ?? "";
let view: View | undefined;
let activeWindow: WorkspaceWindow | undefined;
let workspaceGeneration = 0;
let pollingGeneration: number | undefined;
let acting = false;
let dragging = false;
let sessionList: Session[] = [];
let chooserMode: "sessions" | "commands" = "sessions";
let pendingAction: (() => void) | undefined;

const searchBar = document.querySelector<HTMLElement>("#search-bar")!;
const searchText = document.querySelector<HTMLInputElement>("#search-text")!;
const searchResults =
  document.querySelector<HTMLOutputElement>("#search-results")!;
const searchCase=document.querySelector<HTMLInputElement>('#search-case')!;
const searchWord=document.querySelector<HTMLInputElement>('#search-word')!;
const searchRegex=document.querySelector<HTMLInputElement>('#search-regex')!;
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
  target.search(searchText.value, older, (result) => {
    if (searchBar.hidden || target !== searchTerminal) return;
    searchResults.textContent=result.error?'Invalid expression':result.pending?'Searching…':result.resultCount?`${result.resultIndex+1} / ${result.resultCount}${result.truncated?'+':''}`:'0 matches';
    searchResults.title=result.error??(result.truncated?'Search limit reached; results are partial.':'');
  },{regex:searchRegex.checked,caseSensitive:searchCase.checked,wholeWord:searchWord.checked});
}
for(const option of [searchCase,searchWord,searchRegex])option.addEventListener('change',()=>runSearch());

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

async function exportFocused(format: 'text'|'html'|'vt') {
  const block=activeWindow?.focused_block_id;
  if(!block)return;
  try {
    const query=new URLSearchParams({session:sessionId,block,format,trim:'true'});
    const response=await fetch(endpoint('/api/capture?'+query));
    if(!response.ok){const error=await response.json();throw new Error(error.message??'Capture failed');}
    const url=URL.createObjectURL(await response.blob());
    const link=document.createElement('a');link.href=url;link.download=`terminal.${format==='text'?'txt':format}`;link.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  }catch(error){status.textContent=String(error);}
}

let uploadsEnabled=false;
const uploadInput=document.querySelector<HTMLInputElement>('#upload-file')!;
void fetch(endpoint('/api/capabilities')).then(response=>response.json()).then(value=>{uploadsEnabled=!!value.uploads;});
async function uploadToPane(file:File,session:string,block:string):Promise<string> {
  if(!uploadsEnabled)throw new Error('Uploads are disabled; configure -uploads with web password authentication.');
  const body=new FormData();body.append('file',file,file.name);
  const response=await fetch(endpoint('/api/upload?'+new URLSearchParams({session,block})),{method:'POST',body});
  const result=await response.json();if(!response.ok)throw new Error(result.message??'Upload failed');
  status.textContent=`Uploaded ${result.display_name||result.name}`;return result.path;
}
uploadInput.addEventListener('change',()=>{
  const terminal=panes.get(activeWindow?.focused_block_id??'')?.terminal;
  const files=Array.from(uploadInput.files??[]);uploadInput.value='';
  if(files.length>8){status.textContent='Select at most eight files.';return;}
  if(terminal)void (async()=>{for(const file of files)await terminal.uploadFile(file)})().catch(error=>{status.textContent=String(error);});
});
workspace.addEventListener('upload-error',event=>{status.textContent=(event as CustomEvent).detail;});

function icon(name: string) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.classList.add("icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(svg.namespaceURI, "use");
  use.setAttribute("href", `#icon-${name}`);
  svg.append(use);
  return svg;
}

function terminalTheme() {
  return {
    ...WebTerminal.getTheme("tango")!,
    background: appearance.matches ? "#28282c" : "#f4f4f6",
    foreground: appearance.matches ? "#e2e2e7" : "#424449",
    cursor: appearance.matches ? "#b4aaff" : "#7568ef",
    cursorAccent: appearance.matches ? "#28282c" : "#f4f4f6",
    selectionBackground: appearance.matches ? "#514775" : "#dcd7fa",
    selectionForeground: appearance.matches ? "#ffffff" : "#302d40",
  };
}

function focusTerminal() {
  if (!chooser.open && !actionDialog.open && searchBar.hidden) {
    panes.get(activeWindow?.focused_block_id ?? "")?.terminal?.focus();
  }
}

async function api<T>(path: string, body?: Record<string, unknown>): Promise<T> {
  const response = await fetch(endpoint(path), body && {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message ?? `Request failed (${response.status})`);
  }
  return response.json();
}

function renderBells() {
  const title = pendingBells.size ? `${bellIcon} ${baseTitle}` : baseTitle;
  if (document.title !== title) document.title = title;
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
    try { legacy = storedBellCount(sessionStorage.getItem(key)); } catch { /* Storage is optional. */ }
    seen = legacy;
  }
  try {
    const saved = storedBellCount(localStorage.getItem(key));
    seen = Math.max(seen, saved);
    if (legacy > saved) localStorage.setItem(key, String(legacy));
  } catch { /* Keep the watermark in memory if storage is unavailable. */ }
  acknowledgedBells.set(id, seen);
  return seen;
}

function updateBells(next: View | null) {
  pendingBells.clear();
  // Use the server's pane-lifetime counters, even for panes whose terminal
  // isn't mounted. Neither replay nor unrelated metadata can create a bell.
  for (const [id, { bell_count: count }] of Object.entries(next?.terminal_metadata ?? {})) {
    if (count && count > acknowledgedBell(id)) pendingBells.set(id, count);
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
  try { localStorage.setItem(key, String(seen)); } catch {
    try { sessionStorage.setItem(key, String(seen)); } catch { /* Keep it in memory. */ }
  }
  pendingBells.delete(id);
  renderBells();
}

function updateMetadata(next: View) {
  for(const [id,metadata] of Object.entries(next.terminal_metadata??{})){
    const pane=panes.get(id);if(!pane)continue;
    const label=pane.element.querySelector<HTMLElement>('.pane-label');
    if(label){
      const title=metadata.title||'Shell';const pwd=metadata.pwd||'';
      // Avoid rewrites/relayout on the 1.5s poll when nothing changed.
      if(label.textContent!==title)label.textContent=title;
      if(label.title!==pwd)label.title=pwd;
    }
    const badge=pane.element.querySelector<HTMLElement>('.pane-status');
    if(badge){
      const hidden=!metadata.state||metadata.state==='idle';
      const text=metadata.state+(metadata.progress!==undefined?` ${metadata.progress}%`:'');
      const tip=metadata.message||metadata.status_title||metadata.app||metadata.state;
      if(badge.hidden!==hidden)badge.hidden=hidden;
      if(badge.dataset.state!==metadata.state)badge.dataset.state=metadata.state;
      if(badge.textContent!==text)badge.textContent=text;
      if(badge.title!==tip)badge.title=tip;
    }
  }
}

function selectSession(id: string) {
  if (id === sessionId) return;
  workspaceGeneration++;
  sessionId = id;
  view = undefined;
  render();
  const url = new URL(location.href);
  if (id) url.searchParams.set("session", id);
  else url.searchParams.delete("session");
  history.replaceState(null, "", url);
}

function applyWorkspace({ sessions, view: next }: WorkspaceSnapshot) {
  selectSession(next?.session_id ?? "");
  sessionList = sessions;
  sessionLabel.textContent = next?.label || "Sessions";
  if (next && (!view || next.revision > view.revision)) {
    view = next;
    render();
  }
  if (next) updateMetadata(next);
  updateBells(next);
  status.textContent = next ? "" : "Create or select a session.";
}

async function refresh() {
  const generation = workspaceGeneration;
  if (pollingGeneration === generation || acting || dragging) return;
  pollingGeneration = generation;
  try {
    const snapshot = await api<WorkspaceSnapshot>(`/api/sessions?${new URLSearchParams({ session: sessionId })}`);
    if (generation === workspaceGeneration && !dragging) applyWorkspace(snapshot);
  } catch (error) {
    if (generation === workspaceGeneration) status.textContent = String(error);
  } finally {
    if (pollingGeneration === generation) pollingGeneration = undefined;
  }
}

async function act(op: string, args: Record<string, unknown> = {}) {
  if (acting) return;
  acting = true;
  // A poll begun before this mutation cannot replace the returned workspace.
  const generation = ++workspaceGeneration;
  try {
    const result = await api<{ workspace: WorkspaceSnapshot }>("/api/action", { op, session: sessionId, ...args });
    if (generation === workspaceGeneration) {
      applyWorkspace(result.workspace);
      focusTerminal();
    }
  } catch (error) {
    if (generation === workspaceGeneration) status.textContent = String(error);
  } finally {
    acting = false;
  }
}

function place(element: HTMLElement, [x, y, width, height]: Rect) {
  Object.assign(element.style, {
    left: `${100 * x}%`, top: `${100 * y}%`,
    width: `${100 * width}%`, height: `${100 * height}%`,
  });
}

function mountPane(block: Block, rect: Rect, keep: Set<string>) {
  const id = block.block_id;
  keep.add(id);
  let pane = panes.get(id);
  if (!pane) {
    const element = document.createElement("section");
    element.className = "pane";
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
    const badge=document.createElement('span');badge.className='pane-status';badge.hidden=true;
    title.append(icon("terminal"), label, bell, badge);
    const actions = document.createElement("div");
    actions.className = "pane-actions";
    for (const [op, name, glyph] of [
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
    const terminal = document.createElement("div");
    terminal.className = "webterm-terminal";
    const viewport = document.createElement("div");
    viewport.className = "terminal-viewport";
    viewport.append(terminal);
    element.append(header, viewport);
    workspace.append(element);
    pane = { element, bell };
    panes.set(id, pane);
    element.addEventListener("click", () => acknowledgeBell(id), true);
    element.addEventListener("pointerdown", (event) => {
      if ((event.target as Element).closest("button")) return;
      if (event.pointerType === "mouse") panes.get(id)?.terminal?.focus(true);
      if (activeWindow?.focused_block_id !== id) void act("focus-block", { block: id });
    });
    const url = new URL("api/terminal", document.baseURI);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    url.search = new URLSearchParams({ session: sessionId, block: id }).toString();
    const mounted = pane;
    const ownerSession=sessionId;
    void WebTerminal.create(terminal, url.href, { autofocus: false, fontSize: 14, renderer: rendererChoice, bidi: bidiEnabled, theme: terminalTheme(), uploadFile:file=>uploadToPane(file,ownerSession,id) }).then((instance) => {
      if (panes.get(id) === mounted) {
        mounted.terminal = instance;
        const active = activeWindow?.focused_block_id === id;
        instance.setCursorBlink(active);
        if (active) { focusTerminal(); runSearch(); }
      }
      else instance.dispose();
    }).catch((error) => { terminal.textContent = String(error); });
  }
  pane.element.querySelector(".pane-label")!.textContent = block.label || "Shell";
  const active = activeWindow?.focused_block_id === id;
  pane.element.classList.toggle("active", active);
  pane.terminal?.setCursorBlink(active);
  place(pane.element, rect);
}

function firstBlock(node: Layout): string | null {
  return node.split ? firstBlock(node.split.before) : node.block_id ?? null;
}

function placeDivider(divider: HTMLElement, node: Layout) {
  const { direction, ratio } = node.split!;
  const [x, y, width, height] = node.rect;
  const horizontal = direction === "horizontal";
  place(divider, horizontal ? [x + width * ratio, y, 0, height] : [x, y + height * ratio, width, 0]);
  Object.assign(divider.style, horizontal ?
    { width: "9px", marginLeft: "-4px", cursor: "col-resize" } :
    { height: "9px", marginTop: "-4px", cursor: "row-resize" });
  divider.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
}

function placePreview(node: Layout) {
  if (node.split) {
    const divider = workspace.querySelector<HTMLElement>(`[data-split="${CSS.escape(node.split.split_id)}"]`);
    if (divider) placeDivider(divider, node);
    placePreview(node.split.before);
    placePreview(node.split.after);
  } else if (node.block_id) {
    const pane = panes.get(node.block_id);
    if (pane) place(pane.element, node.rect);
  }
}

function renderLayout(node: Layout, blocks: Map<string, Block>, keep: Set<string>) {
  if (!node.split) {
    const block = node.block_id && blocks.get(node.block_id);
    if (block) mountPane(block, node.rect, keep);
    return;
  }

  const { before, after, direction, ratio, split_id } = node.split;
  renderLayout(before, blocks, keep);
  renderLayout(after, blocks, keep);

  const horizontal = direction === "horizontal";
  const [x, y, width, height] = node.rect;
  const divider = document.createElement("div");
  divider.className = "divider";
  divider.dataset.split = split_id;
  divider.tabIndex = 0;
  divider.setAttribute("role", "separator");
  divider.setAttribute("aria-label", "Resize split");
  divider.setAttribute("aria-orientation", horizontal ? "vertical" : "horizontal");
  placeDivider(divider, node);

  const resize = async (next: number) => {
    const beforeId = firstBlock(before);
    const afterId = firstBlock(after);
    if (beforeId && afterId) {
      await act("resize-split", {
        before: beforeId, after: afterId, direction,
        ratio: Math.min(.95, Math.max(.05, next)),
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
    return Math.min(.95, Math.max(.05, horizontal ? ((event.clientX - box.left) / box.width - x) / width :
      ((event.clientY - box.top) / box.height - y) / height));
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
    if (divider.hasPointerCapture(captured)) divider.releasePointerCapture(captured);
  };
  const cancelDrag = () => endDrag();
  divider.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || dragging || acting) return;
    event.preventDefault();
    pointerId = event.pointerId;
    dragging = true;
    document.body.classList.add(horizontal ? "resizing-columns" : "resizing-rows");
    divider.focus({ preventScroll: true });
    divider.setPointerCapture(event.pointerId);
    window.addEventListener("blur", cancelDrag);
  });
  divider.addEventListener("pointermove", (event) => {
    if (event.pointerId !== pointerId) return;
    event.preventDefault();
    previewRatio = pointerRatio(event);
    if (previewFrame === undefined) previewFrame = requestAnimationFrame(paintPreview);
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
    const step = event.key === (horizontal ? "ArrowLeft" : "ArrowUp") ? -.05 :
      event.key === (horizontal ? "ArrowRight" : "ArrowDown") ? .05 : 0;
    if (step) {
      event.preventDefault();
      void resize(ratio + step);
    }
  });
  workspace.append(divider);
}

function render() {
  const previousBlock = activeWindow?.focused_block_id;
  activeWindow = view?.windows?.find((entry) => entry.window_id === view?.active_window_id);
  windows.replaceChildren(...(view?.windows ?? []).map((entry) => {
    const button = document.createElement("button");
    button.className = "window-tab";
    const label = document.createElement("span");
    label.textContent = entry.label || "Terminal";
    button.title = label.textContent;
    button.append(icon("terminal"), label);
    button.setAttribute("aria-current", String(entry === activeWindow));
    button.addEventListener("click", () => {
      if (entry.window_id !== activeWindow?.window_id) void act("focus-window", { window: entry.window_id });
      else focusTerminal();
    });
    button.addEventListener("dblclick", () => runCommand("rename-window", undefined, entry.label, entry.window_id));
    return button;
  }));
  const focusedSplit = (document.activeElement as HTMLElement | null)?.dataset.split;
  for (const divider of workspace.querySelectorAll(".divider")) divider.remove();
  const keep = new Set<string>();
  for (const layer of activeWindow?.layers ?? []) {
    if (layer.kind === "tiled" && layer.layout) {
      renderLayout(layer.layout, new Map(layer.blocks?.map((block) => [block.block_id, block])), keep);
    }
  }
  for (const [id, pane] of panes) {
    if (keep.has(id)) continue;
    pane.terminal?.dispose();
    pane.element.remove();
    panes.delete(id);
  }
  workspace.querySelector(".empty-state")?.remove();
  if (!keep.size) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    const label = document.createElement("p");
    label.textContent = view ? "Open a terminal to get started" : "Your sessions, ready when you are";
    const button = document.createElement("button");
    button.className = "primary";
    button.textContent = view ? "New tab" : "New session";
    button.addEventListener("click", () => runCommand(view ? "new-window" : "create"));
    empty.append(icon("terminal"), label, button);
    workspace.append(empty);
  }
  if (focusedSplit) {
    workspace.querySelector<HTMLElement>(`[data-split="${CSS.escape(focusedSplit)}"]`)?.focus();
  }
  document.querySelectorAll<HTMLButtonElement>("[data-session]").forEach((button) => {
    button.disabled = !view;
  });
  if (previousBlock !== activeWindow?.focused_block_id) { focusTerminal(); runSearch(); }
}

function runCommand(op: string, block = activeWindow?.focused_block_id, initialName = "", window = activeWindow?.window_id) {
  chooser.close();
  if(op==='upload-file'){uploadInput.click();return;}
  if(op==='previous-prompt'||op==='next-prompt'){
    if(!panes.get(block??'')?.terminal?.navigatePrompt(op==='previous-prompt'))status.textContent='No retained prompt in that direction.';
    focusTerminal();return;
  }
  if(op==='export-text'||op==='export-html'||op==='export-vt'){void exportFocused(op.slice(7) as 'text'|'html'|'vt');return;}
  if (op === "create" || op === "rename" || op === "rename-window" || op === "destroy" || op === "close-block") {
    const renaming = op === "rename" || op === "rename-window";
    const naming = op === "create" || renaming;
    const label = op === "create" ? "New session" : op === "rename-window" ? "Rename tab" : op === "rename" ? "Rename session" :
      op === "destroy" ? "End session?" : "Close pane?";
    document.querySelector("#action-title")!.textContent = label;
    document.querySelector("#action-description")!.textContent = naming ?
      (op === "create" ? "Start a new terminal workspace." : op === "rename-window" ? "Choose a name for this tab." : "Choose a name for this workspace.") :
      (op === "destroy" ? `This will end “${view?.label || "this session"}” and its running programs.` :
        "This will close this terminal and its running program.");
    const nameLabel = document.querySelector<HTMLElement>("#action-label")!;
    nameLabel.hidden = !naming;
    nameLabel.textContent = op === "rename-window" ? "Tab name" : "Session name";
    actionName.hidden = !naming;
    actionName.disabled = !naming;
    actionName.value = op === "rename" ? view?.label ?? "" : op === "rename-window" ? initialName || activeWindow?.label || "" : initialName;
    const submit = document.querySelector<HTMLButtonElement>("#action-submit")!;
    submit.textContent = op === "create" ? "Create session" : renaming ? "Save name" :
      op === "destroy" ? "End session" : "Close pane";
    submit.classList.toggle("danger", !naming);
    const targetSession = sessionId;
    pendingAction = () => void act(op, { session: targetSession, block, ...(op === "rename-window" ? { window } : {}), ...(naming ? { label: actionName.value.trim() } : {}) });
    actionDialog.showModal();
    if (naming) { actionName.focus(); actionName.select(); }
    else actionDialog.querySelector<HTMLButtonElement>("[data-dismiss]")!.focus();
    return;
  }
  if (op === "split-right" || op === "split-down") {
    void act("split", { block, direction: op === "split-right" ? "horizontal" : "vertical" });
  } else void act(op);
}

type Choice = { label: string; glyph: string; run: () => void; current?: boolean; hint?: string; danger?: boolean };

function renderChooser() {
  const query = filter.value.trim().toLocaleLowerCase();
  chooserItems.replaceChildren();
  let choices: Choice[];
  if (chooserMode === "sessions") {
    choices = sessionList.map((session) => ({
      label: session.label || "Shell", glyph: "terminal", current: session.session_id === sessionId,
      hint: session.session_id === sessionId ? "Current" : undefined,
      run: () => { chooser.close(); selectSession(session.session_id); void refresh(); },
    }));
  } else {
    choices = [
      { label: "Change session", glyph: "session", run: () => openChooser("sessions"), hint: "⌘K / Ctrl+K" },
      { label: "New session", glyph: "plus", run: () => runCommand("create") },
      ...(view ? [
        { label: "New tab", glyph: "plus", run: () => runCommand("new-window") },
        { label: "Rename tab", glyph: "terminal", run: () => runCommand("rename-window") },
        { label: rendererChoice === 'webgpu' ? 'Use Canvas renderer (reload)' : 'Try WebGPU compositor (reload)', glyph: 'terminal', run: () => chooseRenderer(rendererChoice === 'webgpu' ? 'canvas' : 'webgpu') },
        { label: bidiEnabled ? 'Disable RTL/BiDi (reload)' : 'Enable RTL/BiDi (reload)', glyph: 'terminal', run: chooseBidi },
        ...(uploadsEnabled?[{label:'Upload files…',glyph:'plus',run:()=>runCommand('upload-file')}]:[]),
        { label: "Previous prompt", glyph: "terminal", run: () => runCommand("previous-prompt") },
        { label: "Next prompt", glyph: "terminal", run: () => runCommand("next-prompt") },
        { label: "Export terminal as text", glyph: "terminal", run: () => runCommand("export-text") },
        { label: "Export terminal as HTML", glyph: "terminal", run: () => runCommand("export-html") },
        { label: "Export terminal as VT", glyph: "terminal", run: () => runCommand("export-vt") },
        { label: "Rename session", glyph: "session", run: () => runCommand("rename") },
        { label: "End session", glyph: "close", run: () => runCommand("destroy"), danger: true },
      ] : []),
      ...(activeWindow?.focused_block_id ? [
        { label: "Split right", glyph: "right", run: () => runCommand("split-right") },
        { label: "Split down", glyph: "down", run: () => runCommand("split-down") },
        { label: "Close pane", glyph: "close", run: () => runCommand("close-block"), danger: true },
      ] : []),
    ];
  }
  choices = choices.filter((choice) => choice.label.toLocaleLowerCase().includes(query));
  const appendChoice = (choice: Choice) => {
    const button = document.createElement("button");
    button.className = "chooser-item";
    if (choice.danger) button.classList.add("danger");
    if (choice.current) button.setAttribute("aria-current", "true");
    const label = document.createElement("span");
    label.textContent = choice.label;
    button.append(icon(choice.glyph), label);
    if (choice.hint) {
      const hint = document.createElement("small");
      hint.textContent = choice.hint;
      button.append(hint);
    }
    button.addEventListener("click", choice.run);
    chooserItems.append(button);
  };
  choices.forEach(appendChoice);
  if (chooserMode === "sessions") {
    const divider = document.createElement("div");
    divider.className = "chooser-divider";
    chooserItems.append(divider);
    appendChoice({ label: query ? `Create “${filter.value.trim()}”` : "New session", glyph: "plus",
      run: () => runCommand("create", undefined, filter.value.trim()) });
    if (!query && view) {
      appendChoice({ label: "Rename session", glyph: "session", run: () => runCommand("rename") });
      appendChoice({ label: "End session", glyph: "close", run: () => runCommand("destroy"), danger: true });
    }
  } else if (!choices.length) {
    const empty = document.createElement("p");
    empty.className = "chooser-empty";
    empty.textContent = "No matching commands";
    chooserItems.append(empty);
  }
}

function openChooser(mode: typeof chooserMode) {
  if (actionDialog.open) return;
  chooserMode = mode;
  document.querySelector("#chooser-title")!.textContent = mode === "sessions" ? "Sessions" : "Commands";
  document.querySelector("#chooser-hint")!.textContent = mode === "sessions" ? "Select a session to resume it" : "↑ ↓ to navigate · enter to run";
  filter.placeholder = mode === "sessions" ? "Filter or create…" : "Type a command…";
  filter.setAttribute("aria-label", mode === "sessions" ? "Filter sessions" : "Filter commands");
  filter.value = "";
  renderChooser();
  if (!chooser.open) chooser.showModal();
  filter.focus();
}

filter.addEventListener("input", renderChooser);
chooser.addEventListener("keydown", (event) => {
  const buttons = [...chooserItems.querySelectorAll<HTMLButtonElement>("button")];
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (!buttons.length) return;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? (index + 1) % buttons.length :
      (index < 0 ? buttons.length - 1 : (index - 1 + buttons.length) % buttons.length);
    buttons[next]?.focus();
  } else if (event.key === "Enter" && document.activeElement === filter) {
    event.preventDefault();
    buttons[0]?.click();
  }
});
document.querySelector("#action-form")!.addEventListener("submit", (event) => {
  event.preventDefault();
  const action = pendingAction;
  actionDialog.close();
  action?.();
});
for (const dialog of [chooser, actionDialog]) {
  dialog.querySelectorAll("[data-dismiss]").forEach((button) => button.addEventListener("click", () => dialog.close()));
  dialog.addEventListener("click", (event) => { if (event.target === dialog) {
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  } });
  dialog.addEventListener("close", () => { if (dialog === actionDialog) pendingAction = undefined; focusTerminal(); });
}
document.querySelector("#session-switcher")!.addEventListener("click", () => openChooser("sessions"));
document.querySelector("#command-palette")!.addEventListener("click", () => openChooser("commands"));
document.querySelectorAll<HTMLButtonElement>("[data-op]").forEach((button) => {
  button.addEventListener("click", () => runCommand(button.dataset.op!));
});
document.addEventListener("keydown", (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
  const key = event.key.toLowerCase();
  if(key==='f'&&!event.shiftKey&&!chooser.open&&!actionDialog.open){event.preventDefault();event.stopPropagation();openSearch();return;}
  if ((key === "k" && !event.shiftKey) || (key === "p" && event.shiftKey)) {
    event.preventDefault();
    event.stopPropagation();
    openChooser(key === "k" ? "sessions" : "commands");
  }
}, true);
appearance.addEventListener("change", () => {
  for (const pane of panes.values()) pane.terminal?.setTheme(terminalTheme());
});

render();
void refresh();
setInterval(() => { if (!document.hidden) void refresh(); }, 1500);
document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh(); });
