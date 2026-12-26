import { describe, expect, test } from "bun:test";
import {
  DEFAULT_TEXT_SIZE,
  MAX_TEXT_SIZE,
  MIN_TEXT_SIZE,
  clampTextSize,
  nextTextSize,
  parseStoredTextSize,
  textZoomAction,
} from "../src/text-zoom";

const key = (
  overrides: Partial<Parameters<typeof textZoomAction>[0]>,
): Parameters<typeof textZoomAction>[0] => ({
  key: "",
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...overrides,
});

describe("per-pane text zoom keys", () => {
  test("Ctrl++/Ctrl+-/Ctrl+0 on Windows/Linux", () => {
    expect(textZoomAction(key({ key: "+", ctrlKey: true }))).toBe("increase");
    expect(textZoomAction(key({ key: "=", ctrlKey: true }))).toBe("increase");
    expect(textZoomAction(key({ key: "-", ctrlKey: true }))).toBe("decrease");
    expect(textZoomAction(key({ key: "0", ctrlKey: true }))).toBe("reset");
  });

  test("Cmd equivalents on Mac", () => {
    expect(textZoomAction(key({ key: "+", metaKey: true }))).toBe("increase");
    expect(textZoomAction(key({ key: "-", metaKey: true }))).toBe("decrease");
    expect(textZoomAction(key({ key: "0", metaKey: true }))).toBe("reset");
  });

  test("falls back to physical code for layouts and numpads", () => {
    expect(
      textZoomAction(key({ key: "Dead", code: "Equal", ctrlKey: true })),
    ).toBe("increase");
    expect(
      textZoomAction(key({ key: "Dead", code: "Minus", metaKey: true })),
    ).toBe("decrease");
    expect(
      textZoomAction(key({ key: "Dead", code: "Digit0", ctrlKey: true })),
    ).toBe("reset");
    expect(
      textZoomAction(key({ key: "+", code: "NumpadAdd", ctrlKey: true })),
    ).toBe("increase");
    expect(
      textZoomAction(key({ key: "-", code: "NumpadSubtract", ctrlKey: true })),
    ).toBe("decrease");
  });

  test("leaves plain typing, AltGr and other chords alone", () => {
    expect(textZoomAction(key({ key: "+" }))).toBeNull();
    expect(textZoomAction(key({ key: "-", altKey: true }))).toBeNull();
    expect(
      textZoomAction(key({ key: "+", ctrlKey: true, altKey: true })),
    ).toBeNull();
    expect(
      textZoomAction(key({ key: "+", ctrlKey: true, metaKey: true })),
    ).toBeNull();
    expect(textZoomAction(key({ key: "f", ctrlKey: true }))).toBeNull();
    expect(textZoomAction(key({ key: "1", ctrlKey: true }))).toBeNull();
  });
});

describe("per-pane text size bounds", () => {
  test("steps by one pixel and resets to the default", () => {
    expect(nextTextSize(DEFAULT_TEXT_SIZE, "increase")).toBe(
      DEFAULT_TEXT_SIZE + 1,
    );
    expect(nextTextSize(DEFAULT_TEXT_SIZE, "decrease")).toBe(
      DEFAULT_TEXT_SIZE - 1,
    );
    expect(nextTextSize(24, "reset")).toBe(DEFAULT_TEXT_SIZE);
  });

  test("clamps at both ends", () => {
    expect(nextTextSize(MAX_TEXT_SIZE, "increase")).toBe(MAX_TEXT_SIZE);
    expect(nextTextSize(MIN_TEXT_SIZE, "decrease")).toBe(MIN_TEXT_SIZE);
    expect(clampTextSize(1000)).toBe(MAX_TEXT_SIZE);
    expect(clampTextSize(1)).toBe(MIN_TEXT_SIZE);
    expect(clampTextSize(Number.NaN)).toBe(DEFAULT_TEXT_SIZE);
  });

  test("stored sizes must be whole pixels inside the range", () => {
    expect(parseStoredTextSize("18")).toBe(18);
    expect(parseStoredTextSize(String(MIN_TEXT_SIZE))).toBe(MIN_TEXT_SIZE);
    expect(parseStoredTextSize(String(MAX_TEXT_SIZE))).toBe(MAX_TEXT_SIZE);
    expect(parseStoredTextSize(null)).toBeUndefined();
    expect(parseStoredTextSize("")).toBeUndefined();
    expect(parseStoredTextSize("14.5")).toBeUndefined();
    expect(parseStoredTextSize("7")).toBeUndefined();
    expect(parseStoredTextSize("33")).toBeUndefined();
    expect(parseStoredTextSize("large")).toBeUndefined();
  });
});
