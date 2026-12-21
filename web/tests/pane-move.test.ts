import { describe, expect, test } from "bun:test";
import { neighbour, paneSlots, splitTarget } from "../src/pane-move";
import type { WorkspaceWindow } from "../src/workspace-state";

const window: WorkspaceWindow = {
  window_id: "tab",
  label: "Tab",
  focused_block_id: "left",
  layers: [
    {
      kind: "tiled",
      blocks: [],
      layout: {
        rect: [0, 0, 1, 1],
        split: {
          split_id: "root",
          direction: "horizontal",
          ratio: 0.4,
          before: { rect: [0, 0, 0.4, 1], block_id: "left" },
          after: {
            rect: [0.4, 0, 0.6, 1],
            split: {
              split_id: "stack",
              direction: "vertical",
              ratio: 0.6,
              before: { rect: [0.4, 0, 0.6, 0.6], block_id: "top" },
              after: { rect: [0.4, 0.6, 0.6, 0.4], block_id: "bottom" },
            },
          },
        },
      },
    },
  ],
};

describe("pane placement", () => {
  test("directional swaps use shared edges and largest overlap", () => {
    expect(neighbour(window, "left", "Right")).toBe("top");
    expect(neighbour(window, "bottom", "Left")).toBe("left");
    expect(neighbour(window, "top", "Down")).toBe("bottom");
    expect(neighbour(window, "bottom", "Up")).toBe("top");
    expect(neighbour(window, "bottom", "Right")).toBeUndefined();
  });
  test("drop previews occupy the half beside the selected edge", () => {
    const [left] = paneSlots(window);
    expect(splitTarget(left, 0.37, 0.5)).toEqual({
      anchor: "left",
      direction: "horizontal",
      side: "after",
      rect: [0.2, 0, 0.2, 1],
    });
    expect(splitTarget(left, 0.2, 0.05)).toEqual({
      anchor: "left",
      direction: "vertical",
      side: "before",
      rect: [0, 0, 0.4, 0.5],
    });
    expect(paneSlots({ ...window, zoomed_block_id: "left" }, true)).toEqual([
      { id: "left", rect: [0, 0, 1, 1] },
    ]);
  });
});
