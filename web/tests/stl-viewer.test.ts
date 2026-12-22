import { describe, expect, test } from "bun:test";
import { parseStlBuffer } from "../src/stl-viewer";

describe("STL CAD parser (binary and ASCII)", () => {
  test("parses ASCII STL geometry, computes normals, and centres on y = 0", () => {
    const ascii = new TextEncoder().encode(
      [
        "solid wedge",
        "facet normal 0 0 0",
        "  outer loop",
        "    vertex -5 10 -2",
        "    vertex 15 10 -2",
        "    vertex -5 30 8",
        "  endloop",
        "endfacet",
        "endsolid wedge",
      ].join("\n"),
    );
    const parsed = parseStlBuffer(ascii.buffer);
    expect(parsed.triangles).toBe(1);
    expect(parsed.size).toEqual([20, 20, 10]);
    expect(parsed.vertices.length).toBe(18);
    // Minimum Y vertex (10) rests on y = 0 after normalisation.
    expect(parsed.vertices[1]).toBeCloseTo(0, 5);
    // Zero facet normal is recomputed to unit length.
    const nx = parsed.vertices[3],
      ny = parsed.vertices[4],
      nz = parsed.vertices[5];
    expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 5);
  });

  test("parses binary STL in a single typed-array pass with high throughput", () => {
    const triCount = 50_000;
    const buf = new ArrayBuffer(84 + triCount * 50);
    const view = new DataView(buf);
    view.setUint32(80, triCount, true);
    for (let t = 0; t < triCount; t++) {
      const off = 84 + t * 50;
      view.setFloat32(off + 12, 0, true);
      view.setFloat32(off + 16, 0, true);
      view.setFloat32(off + 20, 0, true);
      view.setFloat32(off + 24, 40, true);
      view.setFloat32(off + 28, 0, true);
      view.setFloat32(off + 32, 0, true);
      view.setFloat32(off + 36, 0, true);
      view.setFloat32(off + 40, 25, true);
      view.setFloat32(off + 44, 10, true);
    }
    const t0 = performance.now();
    const parsed = parseStlBuffer(buf);
    const elapsedMs = performance.now() - t0;
    expect(parsed.triangles).toBe(triCount);
    expect(parsed.size).toEqual([40, 25, 10]);
    expect(parsed.vertices.length).toBe(triCount * 18);
    expect(elapsedMs).toBeLessThan(250);
  });
});
