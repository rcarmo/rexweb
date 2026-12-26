/**
 * Per-terminal-pane text zoom.
 *
 * Browser presentation state only: the Go service owns layout and PTYs, so a
 * pane's font size never leaves the browser. Sizes are clamped so a pane
 * always keeps a usable grid, and reset returns to the workspace default.
 */
export const DEFAULT_TEXT_SIZE = 14;
export const MIN_TEXT_SIZE = 8;
export const MAX_TEXT_SIZE = 32;
export const TEXT_SIZE_STEP = 1;

export type TextZoomAction = "increase" | "decrease" | "reset";

/** Clamp a candidate font size to the supported range (whole pixels). */
export function clampTextSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_TEXT_SIZE;
  return Math.min(MAX_TEXT_SIZE, Math.max(MIN_TEXT_SIZE, Math.round(size)));
}

/** Parse a stored size, rejecting anything outside the supported range. */
export function parseStoredTextSize(value: string | null): number | undefined {
  if (value === null) return undefined;
  const size = Number(value);
  if (!Number.isInteger(size) || size < MIN_TEXT_SIZE || size > MAX_TEXT_SIZE)
    return undefined;
  return size;
}

/** Apply a zoom action to a current size, clamped to the supported range. */
export function nextTextSize(current: number, action: TextZoomAction): number {
  switch (action) {
    case "increase":
      return clampTextSize(current + TEXT_SIZE_STEP);
    case "decrease":
      return clampTextSize(current - TEXT_SIZE_STEP);
    case "reset":
      return DEFAULT_TEXT_SIZE;
  }
}

interface ZoomKeyEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

/**
 * Map a keydown to a text-zoom action, or null when it is not our chord.
 *
 * Ctrl on Windows/Linux and Cmd on Mac, matching the Ctrl+F / Cmd+F search
 * convention. Shift is allowed because "+" needs it on many layouts; Alt is
 * not, so AltGr combinations that type characters stay untouched. Matching
 * on `code` as well as `key` covers layouts where the shifted glyph differs
 * (e.g. Ctrl+= producing "+" only with Shift on US layouts) and numpads.
 */
export function textZoomAction(event: ZoomKeyEvent): TextZoomAction | null {
  if (event.altKey || !(event.ctrlKey || event.metaKey)) return null;
  if (event.ctrlKey && event.metaKey) return null;
  switch (event.key) {
    case "+":
    case "=":
      return "increase";
    case "-":
    case "_":
      return "decrease";
    case "0":
      return "reset";
  }
  switch (event.code) {
    case "Equal":
    case "NumpadAdd":
      return "increase";
    case "Minus":
    case "NumpadSubtract":
      return "decrease";
    case "Digit0":
    case "Numpad0":
      return "reset";
  }
  return null;
}
