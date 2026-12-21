import { paneSlots, splitTarget, type Slot } from "./pane-move";
import type { Rect } from "./layout";
import type { WorkspaceWindow } from "./workspace-state";

type Snapshot = {
  session: string;
  revision: number;
  active: string;
  windows: WorkspaceWindow[];
  titles: Record<string, { title: string }>;
};
type Target =
  | { op: "move-block"; anchor_block: string; direction: string; side: string }
  | { op: "move-block-to-new-tab"; before: string };

function place(element: HTMLElement, [x, y, w, h]: Rect) {
  element.style.left = `${x * 100}%`;
  element.style.top = `${y * 100}%`;
  element.style.width = `${w * 100}%`;
  element.style.height = `${h * 100}%`;
}

export function installPaneDrag(
  workspace: HTMLElement,
  tabs: HTMLElement,
  snapshot: () => Snapshot | undefined,
  matches: (start: Snapshot) => boolean,
  commit: (start: Snapshot, block: string, target: Target) => void,
) {
  const preview = document.createElement("div");
  preview.className = "pane-drag-preview";
  preview.hidden = true;
  preview.setAttribute("aria-hidden", "true");
  const highlight = document.createElement("div");
  highlight.className = "pane-drag-highlight";
  highlight.hidden = true;
  highlight.setAttribute("aria-hidden", "true");
  workspace.append(preview, highlight);

  let press:
    | {
        pointer: number;
        block: string;
        start: Snapshot;
        x: number;
        y: number;
        body: boolean;
      }
    | undefined;
  let dragging = false,
    suppressClick = false;
  let frame: number | undefined, hover: number | undefined;
  let hoverId: string | undefined, previewId: string | undefined;
  let marked: HTMLElement | undefined;
  let target: Target | undefined;
  let targetKey = "",
    x = 0,
    y = 0;
  const slots = new Map<string, Slot[]>();
  const getSlots = (window: WorkspaceWindow) => {
    let result = slots.get(window.window_id);
    if (!result) {
      result = paneSlots(window, true);
      slots.set(window.window_id, result);
    }
    return result;
  };
  function current() {
    return press && matches(press.start);
  }
  function clearHover() {
    window.clearTimeout(hover);
    hover = undefined;
    hoverId = undefined;
  }
  function showPreview(window?: WorkspaceWindow) {
    if (previewId === window?.window_id) return;
    previewId = window?.window_id;
    preview.hidden = !window;
    preview.replaceChildren();
    if (!window) return;
    for (const slot of getSlots(window)) {
      const pane = document.createElement("div");
      pane.className = "pane-drag-slot";
      pane.textContent =
        press?.start.titles[slot.id]?.title ||
        window.layers[0]?.blocks.find((block) => block.block_id === slot.id)
          ?.label ||
        "Terminal";
      place(pane, slot.rect);
      preview.append(pane);
    }
  }
  function mark(element?: HTMLElement, position?: string) {
    if (marked !== element) marked?.removeAttribute("data-pane-drop");
    marked = element;
    if (marked && marked.dataset.paneDrop !== position)
      marked.dataset.paneDrop = position;
  }
  function pick(next?: Target, rect?: Rect) {
    const key = !next
      ? ""
      : next.op === "move-block-to-new-tab"
        ? `gap:${next.before}`
        : `${next.anchor_block}:${next.direction}:${next.side}:${rect ? "edge" : "tab"}`;
    if (key === targetKey) return;
    targetKey = key;
    target = next;
    highlight.hidden = !rect;
    if (rect) place(highlight, rect);
  }
  function finish() {
    if (!press) return;
    const pointer = press.pointer;
    press = undefined;
    dragging = false;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    clearHover();
    showPreview();
    mark();
    pick();
    slots.clear();
    document.body.classList.remove("pane-dragging");
    if (workspace.hasPointerCapture(pointer))
      workspace.releasePointerCapture(pointer);
  }
  function paint() {
    frame = undefined;
    if (!press || !dragging) return;
    if (!current()) {
      finish();
      return;
    }
    const { start, block } = press;
    const tabBar = tabs.getBoundingClientRect();
    if (
      x >= tabBar.left &&
      x < tabBar.right &&
      y >= tabBar.top &&
      y < tabBar.bottom
    ) {
      const buttons = tabs.querySelectorAll<HTMLElement>("[data-window]");
      for (let i = 0; i < buttons.length; i++) {
        const button = buttons[i],
          r = button.getBoundingClientRect();
        if (x >= r.right) continue;
        if (x < r.left + 10 || x >= r.right - 10) {
          const before = x < r.left + 10;
          clearHover();
          showPreview();
          mark(button, before ? "before" : "after");
          pick({
            op: "move-block-to-new-tab",
            before: (before ? button : buttons[i + 1])?.dataset.window ?? "",
          });
          return;
        }
        const window = start.windows.find(
          (item) => item.window_id === button.dataset.window,
        );
        if (window && window.window_id !== start.active) {
          if (hoverId !== window.window_id) {
            clearHover();
            showPreview();
            hoverId = window.window_id;
            hover = globalThis.setTimeout(() => {
              if (current()) showPreview(window);
            }, 320);
          }
          mark(button, "into");
          pick({
            op: "move-block",
            anchor_block: window.focused_block_id,
            direction: "horizontal",
            side: "after",
          });
        } else {
          clearHover();
          showPreview();
          mark();
          pick();
        }
        return;
      }
      clearHover();
      showPreview();
      mark(buttons[buttons.length - 1], "after");
      pick({ op: "move-block-to-new-tab", before: "" });
      return;
    }
    clearHover();
    mark();
    const rect = workspace.getBoundingClientRect();
    const px = (x - rect.left) / rect.width,
      py = (y - rect.top) / rect.height;
    // Keep a hovered tab's preview while crossing the gap below the tab bar.
    if (px < 0 || px >= 1 || py < 0 || py >= 1) {
      pick();
      return;
    }
    const window = start.windows.find(
      (item) => item.window_id === (previewId ?? start.active),
    );
    const slot =
      window &&
      getSlots(window).find(
        ({ rect: r }) =>
          px >= r[0] && px < r[0] + r[2] && py >= r[1] && py < r[1] + r[3],
      );
    if (!slot || slot.id === block) {
      pick();
      return;
    }
    const split = splitTarget(slot, px, py);
    pick(
      {
        op: "move-block",
        anchor_block: split.anchor,
        direction: split.direction,
        side: split.side,
      },
      split.rect,
    );
  }

  // Keep the normal click path; do not focus another pane until a click or
  // a committed drop. Prevent mouse-reporting mousedown for Command drags.
  workspace.addEventListener(
    "pointerdown",
    (event) => {
      suppressClick = false;
      const hit = event.target as Element;
      if (
        event.button !== 0 ||
        press ||
        !event.isPrimary ||
        hit.closest("button, input, a, .divider")
      )
        return;
      const pane = hit.closest<HTMLElement>("[data-block]");
      const header = hit.closest(".pane-header");
      if (
        !pane?.dataset.block ||
        (!header && (!event.metaKey || event.pointerType !== "mouse"))
      )
        return;
      const start = snapshot();
      if (!start) return;
      press = {
        pointer: event.pointerId,
        block: pane.dataset.block,
        start,
        x: event.clientX,
        y: event.clientY,
        body: !header,
      };
      event.stopPropagation();
    },
    true,
  );
  workspace.addEventListener(
    "mousedown",
    (event) => {
      if (press?.body) event.stopPropagation();
    },
    true,
  );
  document.addEventListener(
    "pointermove",
    (event) => {
      if (!press || event.pointerId !== press.pointer) return;
      if (
        !dragging &&
        Math.max(
          Math.abs(event.clientX - press.x),
          Math.abs(event.clientY - press.y),
        ) < 6
      )
        return;
      if (!current()) {
        finish();
        return;
      }
      if (!dragging) {
        dragging = true;
        suppressClick = true;
        workspace.setPointerCapture(event.pointerId);
        document.body.classList.add("pane-dragging");
      }
      event.preventDefault();
      event.stopPropagation();
      x = event.clientX;
      y = event.clientY;
      if (frame === undefined) frame = requestAnimationFrame(paint);
    },
    true,
  );
  document.addEventListener(
    "pointerup",
    (event) => {
      if (!press || event.pointerId !== press.pointer) return;
      if (!dragging) {
        finish();
        return;
      }
      if (frame !== undefined) cancelAnimationFrame(frame);
      x = event.clientX;
      y = event.clientY;
      paint();
      const source = press,
        drop = target;
      finish();
      event.preventDefault();
      event.stopPropagation();
      if (source && drop) commit(source.start, source.block, drop);
    },
    true,
  );
  workspace.addEventListener(
    "click",
    (event) => {
      if (suppressClick) {
        suppressClick = false;
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && press) {
        finish();
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );
  workspace.addEventListener("lostpointercapture", finish);
  document.addEventListener("pointercancel", finish);
  window.addEventListener("blur", finish);
  return { cancel: finish };
}
