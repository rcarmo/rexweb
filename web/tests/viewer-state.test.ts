import { describe, expect, test } from "bun:test";
import {
  VIEWER_CREATOR,
  VIEWER_FLAVOR,
  parseWorkspace,
} from "../src/workspace-state";

describe("viewer workspace state validation", () => {
  test("accepts mixed terminal and io.github.rcarmo.rexweb.viewer panes", () => {
    const snapshot = parseWorkspace(
      {
        instance_id: "inst-1",
        selection: "selected",
        sessions: [{ session_id: "session:1", label: "Work" }],
        view: {
          session_id: "session:1",
          label: "Work",
          revision: 4,
          active_window_id: "window:1",
          terminal_metadata: {
            "block:term": {
              title: "bash",
              pwd: "/work",
              revision: 1,
              state: "idle",
            },
          },
          viewer_metadata: {
            "block:view": {
              generation: 2,
              kind: "html",
              source_kind: "file",
              title: "report.html",
              path: "report.html",
              entry_path: "report.html",
              src: "viewer/tok123/report.html",
              mime: "text/html; charset=utf-8",
              size: 512,
              status: "ready",
              target_block: "split",
              filter: ".ts",
              depth: 2,
            },
          },
          windows: [
            {
              window_id: "window:1",
              label: "Main",
              focused_block_id: "block:view",
              layers: [
                {
                  kind: "tiled",
                  layout: {
                    rect: [0, 0, 1, 1],
                    split: {
                      split_id: "split:1",
                      direction: "horizontal",
                      ratio: 0.5,
                      before: { rect: [0, 0, 0.5, 1], block_id: "block:term" },
                      after: { rect: [0.5, 0, 0.5, 1], block_id: "block:view" },
                    },
                  },
                  blocks: [
                    {
                      block_id: "block:term",
                      label: "shell",
                      creator_name: "com.superlogical.terminal",
                      flavor: "com.superlogical.terminal.shell",
                    },
                    {
                      block_id: "block:view",
                      label: "report.html",
                      creator_name: VIEWER_CREATOR,
                      flavor: VIEWER_FLAVOR,
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
      "session:1",
    );
    expect(snapshot.view?.viewer_metadata?.["block:view"]?.title).toBe(
      "report.html",
    );
  });

  test("rejects viewer panes when viewer_metadata is missing", () => {
    expect(() =>
      parseWorkspace(
        {
          instance_id: "inst-1",
          selection: "selected",
          sessions: [{ session_id: "session:1", label: "Work" }],
          view: {
            session_id: "session:1",
            label: "Work",
            revision: 1,
            active_window_id: "window:1",
            terminal_metadata: {},
            windows: [
              {
                window_id: "window:1",
                label: "Viewer",
                focused_block_id: "block:view",
                layers: [
                  {
                    kind: "tiled",
                    layout: { rect: [0, 0, 1, 1], block_id: "block:view" },
                    blocks: [
                      {
                        block_id: "block:view",
                        label: "report.html",
                        creator_name: VIEWER_CREATOR,
                        flavor: VIEWER_FLAVOR,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
        "session:1",
      ),
    ).toThrow("Unexpected workspace response");
  });
});
