import { describe, expect, test } from "bun:test";
import {
  completeDirectoryInput,
  highlightDirectoryMatch,
  resolveSubmittedDirectory,
} from "../src/directory-typeahead";

describe("directory typeahead helpers", () => {
  test("highlights basename, word-boundary, path-segment, and absolute leaf matches", () => {
    expect(
      highlightDirectoryMatch("projects/qwen4-zhouyi-engine", "zhouyi"),
    ).toEqual([
      { text: "projects/qwen4-", match: false },
      { text: "zhouyi", match: true },
      { text: "-engine", match: false },
    ]);

    expect(highlightDirectoryMatch("web/src/webterm", "w/s/w")).toEqual([
      { text: "w", match: true },
      { text: "eb/", match: false },
      { text: "s", match: true },
      { text: "rc/", match: false },
      { text: "w", match: true },
      { text: "ebterm", match: false },
    ]);

    expect(
      highlightDirectoryMatch(
        "/home/me/projects/qwen4-zhouyi-engine",
        "/home/me/proj",
      ),
    ).toEqual([
      { text: "/home/me/", match: false },
      { text: "proj", match: true },
      { text: "ects/qwen4-zhouyi-engine", match: false },
    ]);

    expect(highlightDirectoryMatch("docs", "")).toEqual([
      { text: "docs", match: false },
    ]);
  });

  test("completes directory input with trailing slash for Tab drill-down", () => {
    expect(completeDirectoryInput("proj", "projects")).toBe("projects/");
    expect(completeDirectoryInput("projects", "projects")).toBe("projects/");
    expect(completeDirectoryInput("projects/", "projects")).toBeNull();
    expect(completeDirectoryInput("", ".")).toBeNull();
    expect(completeDirectoryInput("/", "/")).toBeNull();
  });

  test("resolves submitted directory from active suggestion or fallback", () => {
    expect(
      resolveSubmittedDirectory(
        "zhouyi",
        ["projects/qwen4-zhouyi-engine", "projects"],
        0,
        false,
        "",
      ),
    ).toBe("projects/qwen4-zhouyi-engine");

    expect(
      resolveSubmittedDirectory(
        "web",
        ["web", "web/src", "web/vendor"],
        2,
        false,
        "",
      ),
    ).toBe("web/vendor");

    // Stale suggestions are ignored in favour of explicit input or fallback.
    expect(
      resolveSubmittedDirectory("custom/dir", ["web"], 0, true, "/home/me"),
    ).toBe("custom/dir");
    expect(resolveSubmittedDirectory("   ", [], -1, false, "/home/me")).toBe(
      "/home/me",
    );
    expect(resolveSubmittedDirectory("", [], -1, false, "")).toBe(".");
  });
});
