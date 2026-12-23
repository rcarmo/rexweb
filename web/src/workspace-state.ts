import type { Layout } from "./layout";

export const VIEWER_CREATOR = "io.github.rcarmo.rexweb.viewer";
export const VIEWER_FLAVOR = "io.github.rcarmo.rexweb.viewer.view";

export interface Block {
  block_id: string;
  label: string;
  creator_name?: string;
  flavor?: string;
}
export interface Session {
  session_id: string;
  label: string;
}
export interface WorkspaceWindow {
  window_id: string;
  label: string;
  focused_block_id: string;
  zoomed_block_id?: string;
  layers: { kind: "tiled"; layout: Layout; blocks: Block[] }[];
}
export interface TerminalMetadata {
  title: string;
  pwd: string;
  revision: number;
  state: string;
  app?: string;
  message?: string;
  status_title?: string;
  progress?: number;
  bell_count?: number;
  viewer_busy?: boolean;
  browser_viewer?: boolean;
}
export interface ViewerMetadata {
  generation: number;
  kind: string;
  source_kind: string;
  title: string;
  path?: string;
  entry_path?: string;
  url?: string;
  src: string;
  mime: string;
  size?: number;
  status: string;
  error?: string;
  target_block?: string;
  filter?: string;
  depth?: number;
}
export interface View extends Session {
  terminal_metadata: Record<string, TerminalMetadata>;
  viewer_metadata?: Record<string, ViewerMetadata>;
  revision: number;
  active_window_id: string;
  windows: WorkspaceWindow[];
}
export interface WorkspaceSnapshot {
  instance_id: string;
  sessions: Session[];
  selection: "selected" | "empty" | "missing";
  view: View | null;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const id = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;
const revision = (value: unknown): boolean =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const labels = (
  value: unknown,
  key: string,
): value is Record<string, unknown> =>
  record(value) && id(value[key]) && typeof value.label === "string";

function layout(value: unknown, remaining: Set<string>, depth = 0): boolean {
  if (
    depth > 64 ||
    !record(value) ||
    !Array.isArray(value.rect) ||
    value.rect.length !== 4 ||
    !value.rect.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)
  )
    return false;
  if (value.split == null)
    return id(value.block_id) && remaining.delete(value.block_id);
  const split = value.split;
  return (
    value.block_id == null &&
    record(split) &&
    id(split.split_id) &&
    (split.direction === "horizontal" || split.direction === "vertical") &&
    typeof split.ratio === "number" &&
    split.ratio > 0 &&
    split.ratio < 1 &&
    layout(split.before, remaining, depth + 1) &&
    layout(split.after, remaining, depth + 1)
  );
}

function validView(view: unknown, sessions: Set<string>): boolean {
  if (
    !labels(view, "session_id") ||
    !sessions.has(view.session_id as string) ||
    !revision(view.revision) ||
    !Array.isArray(view.windows) ||
    typeof view.active_window_id !== "string" ||
    !record(view.terminal_metadata)
  )
    return false;
  const windows = new Set<string>();
  const allBlocks = new Set<string>();
  const terminalPanes = new Set<string>();
  const viewerPanes = new Set<string>();
  const blocks = new Set<string>();
  for (const window of view.windows) {
    if (
      !labels(window, "window_id") ||
      windows.has(window.window_id as string) ||
      !Array.isArray(window.layers) ||
      window.layers.length !== 1
    )
      return false;
    windows.add(window.window_id as string);
    const layer = window.layers[0];
    if (
      !record(layer) ||
      layer.kind !== "tiled" ||
      !Array.isArray(layer.blocks) ||
      !layer.blocks.length
    )
      return false;
    for (const block of layer.blocks) {
      if (
        !labels(block, "block_id") ||
        allBlocks.has(block.block_id as string) ||
        (block.creator_name !== undefined &&
          typeof block.creator_name !== "string") ||
        (block.flavor !== undefined && typeof block.flavor !== "string")
      )
        return false;
      const blockId = block.block_id as string;
      blocks.add(blockId);
      allBlocks.add(blockId);
      if (block.creator_name === VIEWER_CREATOR) viewerPanes.add(blockId);
      else terminalPanes.add(blockId);
    }
    if (
      !blocks.has(window.focused_block_id as string) ||
      (window.zoomed_block_id !== undefined &&
        window.zoomed_block_id !== window.focused_block_id) ||
      !layout(layer.layout, blocks) ||
      blocks.size
    )
      return false;
  }
  if (
    windows.size
      ? !windows.has(view.active_window_id)
      : view.active_window_id !== ""
  )
    return false;
  if (Object.keys(view.terminal_metadata).length !== terminalPanes.size)
    return false;
  for (const pane of terminalPanes) {
    const meta = view.terminal_metadata[pane];
    if (
      !record(meta) ||
      !revision(meta.revision) ||
      typeof meta.title !== "string" ||
      typeof meta.pwd !== "string" ||
      typeof meta.state !== "string" ||
      (meta.bell_count !== undefined && !revision(meta.bell_count)) ||
      (meta.progress !== undefined && !revision(meta.progress)) ||
      (meta.viewer_busy !== undefined &&
        typeof meta.viewer_busy !== "boolean") ||
      (meta.browser_viewer !== undefined &&
        typeof meta.browser_viewer !== "boolean") ||
      (meta.app !== undefined && typeof meta.app !== "string") ||
      (meta.message !== undefined && typeof meta.message !== "string") ||
      (meta.status_title !== undefined && typeof meta.status_title !== "string")
    )
      return false;
  }
  if (viewerPanes.size > 0 || view.viewer_metadata !== undefined) {
    if (!record(view.viewer_metadata)) return false;
    if (Object.keys(view.viewer_metadata).length !== viewerPanes.size)
      return false;
    for (const vid of viewerPanes) {
      const meta = view.viewer_metadata[vid];
      if (
        !record(meta) ||
        !revision(meta.generation) ||
        typeof meta.kind !== "string" ||
        typeof meta.source_kind !== "string" ||
        typeof meta.title !== "string" ||
        typeof meta.src !== "string" ||
        typeof meta.mime !== "string" ||
        typeof meta.status !== "string" ||
        (meta.path !== undefined && typeof meta.path !== "string") ||
        (meta.entry_path !== undefined &&
          typeof meta.entry_path !== "string") ||
        (meta.url !== undefined && typeof meta.url !== "string") ||
        (meta.size !== undefined && !revision(meta.size)) ||
        (meta.error !== undefined && typeof meta.error !== "string") ||
        (meta.target_block !== undefined &&
          typeof meta.target_block !== "string") ||
        (meta.filter !== undefined && typeof meta.filter !== "string") ||
        (meta.depth !== undefined && !revision(meta.depth))
      )
        return false;
    }
  }
  return true;
}

/** Validate the snapshot before replacing any view. Null permits a confirmed end action's next selection. */
export function parseWorkspace(
  value: unknown,
  requested: string | null,
): WorkspaceSnapshot {
  const invalid = () => new Error("Unexpected workspace response");
  if (
    !record(value) ||
    !id(value.instance_id) ||
    !Array.isArray(value.sessions)
  )
    throw invalid();
  const sessions = new Set<string>();
  for (const session of value.sessions) {
    if (
      !labels(session, "session_id") ||
      sessions.has(session.session_id as string)
    )
      throw invalid();
    sessions.add(session.session_id as string);
  }
  switch (value.selection) {
    case "selected":
      if (
        !validView(value.view, sessions) ||
        (requested && (value.view as View).session_id !== requested)
      )
        throw invalid();
      break;
    case "missing":
      if (!requested || value.view !== null || sessions.has(requested))
        throw invalid();
      break;
    case "empty":
      if (requested || value.view !== null || sessions.size) throw invalid();
      break;
    default:
      throw invalid();
  }
  return value as unknown as WorkspaceSnapshot;
}
