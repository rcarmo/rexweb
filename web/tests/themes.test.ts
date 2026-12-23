import { describe, expect, test } from "bun:test";
import {
  DEFAULT_DARK_THEME,
  DEFAULT_LIGHT_THEME,
  WORKSPACE_THEMES,
  getWorkspaceTheme,
  isThemeId,
  parseThemePreference,
  resolveWorkspaceTheme,
} from "../src/themes";

const HEX = /^#[0-9a-f]{6}$/;

describe("workspace theme palettes", () => {
  test("pairs every dark theme with a light complement and validates all 16 ANSI colours", () => {
    expect(WORKSPACE_THEMES.length).toBe(14);
    const dark = WORKSPACE_THEMES.filter((t) => t.appearance === "dark");
    const light = WORKSPACE_THEMES.filter((t) => t.appearance === "light");
    expect(dark.length).toBe(7);
    expect(light.length).toBe(7);

    for (const theme of WORKSPACE_THEMES) {
      const complement = getWorkspaceTheme(theme.complement);
      expect(complement).toBeDefined();
      expect(complement!.complement).toBe(theme.id);
      expect(complement!.appearance).not.toBe(theme.appearance);
      for (const hex of [
        theme.chrome,
        theme.surface,
        theme.raised,
        theme.line,
        theme.lineStrong,
        theme.text,
        theme.muted,
        theme.accent,
        theme.accentContrast,
        theme.danger,
        ...Object.values(theme.syntax),
        ...Object.values(theme.terminal),
      ]) {
        expect(hex).toMatch(HEX);
      }
    }
  });

  test("enforces only known theme IDs and rejects legacy or arbitrary values", () => {
    expect(isThemeId("monokai-pro")).toBe(true);
    expect(isThemeId("alucard")).toBe(true);
    expect(isThemeId("gruvbox-dark")).toBe(true);
    expect(isThemeId("gruvbox-light")).toBe(true);
    expect(isThemeId("solarized-dark")).toBe(true);
    expect(isThemeId("solarized-light")).toBe(true);
    expect(isThemeId("midnight")).toBe(true);
    expect(isThemeId("github-light")).toBe(true);

    expect(isThemeId("tango")).toBe(false);
    expect(isThemeId("xterm")).toBe(false);
    expect(getWorkspaceTheme("tango")).toBeUndefined();
    expect(parseThemePreference("tango")).toBe("auto");
    expect(parseThemePreference('{"background":"#000"}')).toBe("auto");
    expect(parseThemePreference("monokai")).toBe("monokai-pro");
    expect(parseThemePreference("gruvbox")).toBe("gruvbox-dark");
    expect(parseThemePreference("github-dark")).toBe("midnight");

    expect(resolveWorkspaceTheme("auto", true).id).toBe(DEFAULT_DARK_THEME);
    expect(resolveWorkspaceTheme("auto", false).id).toBe(DEFAULT_LIGHT_THEME);
    expect(resolveWorkspaceTheme("solarized-light", true).id).toBe(
      "solarized-light",
    );
  });
});
