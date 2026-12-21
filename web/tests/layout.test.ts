import { describe, expect, test } from "bun:test";
import { previewSplit, type Layout } from "../src/layout";

const layout: Layout = {
  rect: [0.2, 0.1, 0.8, 0.9],
  split: {
    split_id: "columns",
    direction: "horizontal",
    ratio: 0.5,
    before: { block_id: "left", rect: [0.2, 0.1, 0.4, 0.9] },
    after: {
      rect: [0.6, 0.1, 0.4, 0.9],
      split: {
        split_id: "rows",
        direction: "vertical",
        ratio: 0.4,
        before: { block_id: "top-right", rect: [0.6, 0.1, 0.4, 0.36] },
        after: { block_id: "bottom-right", rect: [0.6, 0.46, 0.4, 0.54] },
      },
    },
  },
};

function expectRect(actual: number[], expected: number[]) {
  actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index]));
}

describe("live split preview", () => {
  test("resizes a nested layout within its parent without changing the daemon view", () => {
    const original = structuredClone(layout);
    const preview = previewSplit(layout, 0.75);
    expectRect(preview.split!.before.rect, [0.2, 0.1, 0.6, 0.9]);
    expectRect(preview.split!.after.rect, [0.8, 0.1, 0.2, 0.9]);
    expectRect(preview.split!.after.split!.before.rect, [0.8, 0.1, 0.2, 0.36]);
    expectRect(preview.split!.after.split!.after.rect, [0.8, 0.46, 0.2, 0.54]);
    expect(preview.split!.after.split!.ratio).toBe(0.4);
    expect(layout).toEqual(original);
  });

  test("clamps vertical drags at the same limits as the committed resize", () => {
    const rows = layout.split!.after;
    const low = previewSplit(rows, -1);
    const high = previewSplit(rows, 2);
    expect(low.split!.ratio).toBe(0.05);
    expect(high.split!.ratio).toBe(0.95);
    expectRect(low.split!.before.rect, [0.6, 0.1, 0.4, 0.045]);
    expectRect(high.split!.after.rect, [0.6, 0.955, 0.4, 0.045]);
  });
});
