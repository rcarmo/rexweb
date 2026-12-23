import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  classifyTreeItemKind,
  ensureHighlightsReady,
  joinDirectoryViewerPath,
  parentDirectoryViewerPath,
  renderMarkdownHtml,
  resolveRelativeWorkspacePath,
} from "../src/pierre-viewers";

const highlightsLoaded = (async () => {
  const wasmBytes = await Bun.file(
    resolve(
      import.meta.dir,
      "../node_modules/@pierre/highlights/dist/highlights.wasm",
    ),
  ).arrayBuffer();
  await ensureHighlightsReady(new WebAssembly.Module(wasmBytes));
})();

describe("Markdown (Words + Pele Mermaid + Pierre Highlights) & Tree paths", () => {
  test("renders GFM, Pele Mermaid SVG, Pierre syntax tokens, and math while stripping raw scripts", async () => {
    await highlightsLoaded;
    const md = [
      "# Architecture",
      "",
      "| Service | Port |",
      "| --- | --- |",
      "| Gateway | 8080 |",
      "",
      "Inline math: $e^{i\\pi} + 1 = 0$.",
      "",
      "![Diagram](./images/arch.svg)",
      "",
      "[Unsafe](javascript:alert(1))",
      "<script>window.__xss = true;</script>",
      "",
      "```ts",
      "export const answer: number = 42;",
      "```",
      "",
      "```mermaid",
      "flowchart LR",
      "  Browser[Browser UI] --> Gateway[Go Server]",
      "```",
    ].join("\n");

    const darkHtml = renderMarkdownHtml(
      md,
      false,
      "https://localhost:8443/rex/viewer/tok123/docs/guide.md",
    );
    const lightHtml = renderMarkdownHtml(
      md,
      true,
      "https://localhost:8443/rex/viewer/tok123/docs/guide.md",
    );

    expect(darkHtml).toContain("Architecture");
    expect(darkHtml).toContain("<table");
    expect(darkHtml).toContain('data-markdown="mermaid"');
    expect(darkHtml).toContain("<svg");
    expect(darkHtml).toContain("Browser UI");
    expect(darkHtml).toContain('data-markdown="code-block"');
    expect(darkHtml).toContain("style=");
    expect(darkHtml).not.toEqual(lightHtml);

    // Relative image resolved against capability URL; XSS script & javascript: dropped.
    expect(darkHtml).toContain(
      "https://localhost:8443/rex/viewer/tok123/docs/images/arch.svg",
    );
    expect(darkHtml).not.toContain("<script");
    expect(darkHtml).not.toContain("window.__xss");
    expect(darkHtml).not.toContain("javascript:");
  });

  test("resolves directory and relative Markdown paths safely", () => {
    expect(joinDirectoryViewerPath(".", "docs/guide.md")).toBe("docs/guide.md");
    expect(joinDirectoryViewerPath("docs", "api/spec.md")).toBe(
      "docs/api/spec.md",
    );
    expect(joinDirectoryViewerPath("/var/log", "nginx/access.log")).toBe(
      "/var/log/nginx/access.log",
    );

    expect(parentDirectoryViewerPath(".")).toBeNull();
    expect(parentDirectoryViewerPath("/")).toBeNull();
    expect(parentDirectoryViewerPath("docs")).toBe(".");
    expect(parentDirectoryViewerPath("docs/api")).toBe("docs");
    expect(parentDirectoryViewerPath("/home/me/pi-roam")).toBe("/home/me");
    expect(parentDirectoryViewerPath("/var")).toBe("/");

    expect(resolveRelativeWorkspacePath("docs/guide.md", "./intro.md")).toBe(
      "docs/intro.md",
    );
    expect(
      resolveRelativeWorkspacePath("docs/sub/guide.md", "../part.step"),
    ).toBe("docs/part.step");
    expect(
      resolveRelativeWorkspacePath("docs/guide.md", "../../outside.md"),
    ).toBeNull();
    expect(
      resolveRelativeWorkspacePath("docs/guide.md", "https://example.com"),
    ).toBeNull();
  });

  test("classifies file-tree rows into themed outline icon categories", () => {
    expect(classifyTreeItemKind("docs/images", true)).toBe("folder");
    expect(classifyTreeItemKind("cad/pin.step", false)).toBe("cad");
    expect(classifyTreeItemKind("cad/surface.iges", false)).toBe("cad");
    expect(classifyTreeItemKind("cad/part.stl", false)).toBe("cad");
    expect(classifyTreeItemKind("README.md", false)).toBe("markdown");
    expect(classifyTreeItemKind("internal/server.go", false)).toBe("code");
    expect(classifyTreeItemKind("Makefile", false)).toBe("code");
    expect(classifyTreeItemKind("package.json", false)).toBe("config");
    expect(classifyTreeItemKind(".gitignore", false)).toBe("config");
    expect(classifyTreeItemKind("site/index.html", false)).toBe("web");
    expect(classifyTreeItemKind("site/assets/shape.svg", false)).toBe("image");
    expect(classifyTreeItemKind("docs/manual.pdf", false)).toBe("pdf");
    expect(classifyTreeItemKind("media/clip.mp4", false)).toBe("media");
    expect(classifyTreeItemKind("notes.txt", false)).toBe("file");
  });
});
