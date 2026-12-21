import type { Layout, Rect } from "./layout";
import type { WorkspaceWindow } from "./workspace-state";

export const directions = ["Left", "Right", "Up", "Down"] as const;
export type Direction = (typeof directions)[number];
export type Slot = { id: string; rect: Rect };

export function paneSlots(window: WorkspaceWindow, visible = false): Slot[] {
  if (visible && window.zoomed_block_id)
    return [{ id: window.zoomed_block_id, rect: [0, 0, 1, 1] }];
  const slots: Slot[] = [];
  function visit(node: Layout) {
    if (node.split) {
      visit(node.split.before);
      visit(node.split.after);
    } else if (node.block_id)
      slots.push({ id: node.block_id, rect: node.rect });
  }
  for (const layer of window.layers) visit(layer.layout);
  return slots;
}

// A tiled neighbour shares the relevant edge. Prefer the largest overlap;
// equal overlaps keep layout order (top/left before bottom/right).
export function neighbour(
  window: WorkspaceWindow,
  block: string,
  direction: Direction,
): string | undefined {
  const slots = paneSlots(window);
  const from = slots.find((slot) => slot.id === block)?.rect;
  if (!from) return;
  const axis = direction === "Left" || direction === "Right" ? 0 : 1;
  const other = 1 - axis;
  const before = direction === "Left" || direction === "Up";
  const edge = from[axis] + (before ? 0 : from[axis + 2]);
  let overlap = 1e-8;
  let best: string | undefined;
  for (const slot of slots) {
    const r = slot.rect;
    if (
      slot.id === block ||
      Math.abs(r[axis] + (before ? r[axis + 2] : 0) - edge) > 1e-8
    )
      continue;
    const shared =
      Math.min(from[other] + from[other + 2], r[other] + r[other + 2]) -
      Math.max(from[other], r[other]);
    if (shared > overlap + 1e-8) {
      best = slot.id;
      overlap = shared;
    }
  }
  return best;
}

export function splitTarget(slot: Slot, x: number, y: number) {
  const [left, top, width, height] = slot.rect;
  const dx = (x - left) / width,
    dy = (y - top) / height;
  const vertical = Math.min(dy, 1 - dy) < Math.min(dx, 1 - dx);
  const before = (vertical ? dy : dx) < 0.5;
  const rect: Rect = vertical
    ? [left, top + (before ? 0 : height / 2), width, height / 2]
    : [left + (before ? 0 : width / 2), top, width / 2, height];
  return {
    rect,
    anchor: slot.id,
    direction: vertical ? "vertical" : "horizontal",
    side: before ? "before" : "after",
  };
}
