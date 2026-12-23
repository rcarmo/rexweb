import type { ITheme } from "ghostty-web";

export type ThemeAppearance = "dark" | "light";

export type ThemeId =
  | "midnight"
  | "github-light"
  | "monokai-pro"
  | "alucard"
  | "solarized-dark"
  | "solarized-light"
  | "nord"
  | "nord-light"
  | "catppuccin-mocha"
  | "catppuccin-latte"
  | "cappuccino"
  | "crema";

export type ThemePreference = "auto" | ThemeId;

export interface WorkspaceTheme {
  readonly id: ThemeId;
  readonly label: string;
  readonly appearance: ThemeAppearance;
  readonly complement: ThemeId;
  readonly chrome: string;
  readonly surface: string;
  readonly raised: string;
  readonly line: string;
  readonly text: string;
  readonly muted: string;
  readonly accent: string;
  readonly accentContrast: string;
  readonly danger: string;
  readonly terminal: Required<
    Pick<
      ITheme,
      | "background"
      | "foreground"
      | "cursor"
      | "cursorAccent"
      | "selectionBackground"
      | "selectionForeground"
      | "black"
      | "red"
      | "green"
      | "yellow"
      | "blue"
      | "magenta"
      | "cyan"
      | "white"
      | "brightBlack"
      | "brightRed"
      | "brightGreen"
      | "brightYellow"
      | "brightBlue"
      | "brightMagenta"
      | "brightCyan"
      | "brightWhite"
    >
  >;
}

export const DEFAULT_DARK_THEME: ThemeId = "midnight";
export const DEFAULT_LIGHT_THEME: ThemeId = "github-light";

/**
 * Curated paired dark/light palettes adapted directly from rcarmo/kintsugi
 * (design-system.css and kintsugiObservableTerminalTheme).
 */
export const WORKSPACE_THEMES: readonly WorkspaceTheme[] = [
  {
    id: "midnight",
    label: "GitHub Dark",
    appearance: "dark",
    complement: "github-light",
    chrome: "#12171e",
    surface: "#0d1117",
    raised: "#1c2128",
    line: "#222a33",
    text: "#e6edf3",
    muted: "#6e7681",
    accent: "#58a6ff",
    accentContrast: "#0d1117",
    danger: "#f85149",
    terminal: {
      background: "#0d1117",
      foreground: "#8b949e",
      cursor: "#58a6ff",
      cursorAccent: "#0d1117",
      selectionBackground: "#1f3a5f",
      selectionForeground: "#e6edf3",
      black: "#12171e",
      red: "#f85149",
      green: "#3fb950",
      yellow: "#d29922",
      blue: "#58a6ff",
      magenta: "#bc8cff",
      cyan: "#58a6ff",
      white: "#8b949e",
      brightBlack: "#6e7681",
      brightRed: "#f85149",
      brightGreen: "#3fb950",
      brightYellow: "#d29922",
      brightBlue: "#58a6ff",
      brightMagenta: "#bc8cff",
      brightCyan: "#58a6ff",
      brightWhite: "#e6edf3",
    },
  },
  {
    id: "github-light",
    label: "GitHub Light",
    appearance: "light",
    complement: "midnight",
    chrome: "#ffffff",
    surface: "#f6f8fa",
    raised: "#ffffff",
    line: "#eaedf0",
    text: "#24292f",
    muted: "#57606a",
    accent: "#0969da",
    accentContrast: "#ffffff",
    danger: "#cf222e",
    terminal: {
      background: "#f6f8fa",
      foreground: "#24292f",
      cursor: "#0969da",
      cursorAccent: "#f6f8fa",
      selectionBackground: "#cce2ff",
      selectionForeground: "#24292f",
      black: "#24292f",
      red: "#cf222e",
      green: "#116329",
      yellow: "#4d2d00",
      blue: "#0969da",
      magenta: "#8250df",
      cyan: "#1b7c83",
      white: "#6e7781",
      brightBlack: "#57606a",
      brightRed: "#a40e26",
      brightGreen: "#1a7f37",
      brightYellow: "#633c01",
      brightBlue: "#2189fb",
      brightMagenta: "#9e70f0",
      brightCyan: "#3192aa",
      brightWhite: "#818a93",
    },
  },
  {
    id: "monokai-pro",
    label: "Monokai Pro",
    appearance: "dark",
    complement: "alucard",
    chrome: "#363237",
    surface: "#2d2a2e",
    raised: "#363237",
    line: "#444046",
    text: "#fcfcfa",
    muted: "#c1c0c0",
    accent: "#ff6188",
    accentContrast: "#2d2a2e",
    danger: "#ff4f5e",
    terminal: {
      background: "#2d2a2e",
      foreground: "#fcfcfa",
      cursor: "#ff6188",
      cursorAccent: "#2d2a2e",
      selectionBackground: "#5b424b",
      selectionForeground: "#fcfcfa",
      black: "#c1c0c0",
      red: "#ff6975",
      green: "#a9dc76",
      yellow: "#ffd866",
      blue: "#ff668b",
      magenta: "#ff668b",
      cyan: "#78dce8",
      white: "#fcfcfa",
      brightBlack: "#cccbca",
      brightRed: "#fe838d",
      brightGreen: "#b8e28e",
      brightYellow: "#fede81",
      brightBlue: "#fe819f",
      brightMagenta: "#fe819f",
      brightCyan: "#90e2eb",
      brightWhite: "#fcfcfa",
    },
  },
  {
    id: "alucard",
    label: "Alucard",
    appearance: "light",
    complement: "monokai-pro",
    chrome: "#fffbeb",
    surface: "#f7f2de",
    raised: "#fffdf5",
    line: "#e9e7e5",
    text: "#1f1f1f",
    muted: "#6c664b",
    accent: "#644ac9",
    accentContrast: "#ffffff",
    danger: "#cb3a2a",
    terminal: {
      background: "#f7f2de",
      foreground: "#1f1f1f",
      cursor: "#644ac9",
      cursorAccent: "#f7f2de",
      selectionBackground: "#dcd4f5",
      selectionForeground: "#1f1f1f",
      black: "#1f1f1f",
      red: "#cb3a2a",
      green: "#14710a",
      yellow: "#846e15",
      blue: "#644ac9",
      magenta: "#a3144d",
      cyan: "#036a96",
      white: "#1f1f1f",
      brightBlack: "#6c664b",
      brightRed: "#d74c3d",
      brightGreen: "#198d0c",
      brightYellow: "#9d831a",
      brightBlue: "#7862d0",
      brightMagenta: "#bf185a",
      brightCyan: "#047fb4",
      brightWhite: "#2c2b31",
    },
  },
  {
    id: "solarized-dark",
    label: "Solarized Dark",
    appearance: "dark",
    complement: "solarized-light",
    chrome: "#073642",
    surface: "#002b36",
    raised: "#0b3c4a",
    line: "#0f3b46",
    text: "#eee8d5",
    muted: "#93a1a1",
    accent: "#268bd2",
    accentContrast: "#ffffff",
    danger: "#e25754",
    terminal: {
      background: "#002b36",
      foreground: "#b3c1c3",
      cursor: "#268bd2",
      cursorAccent: "#002b36",
      selectionBackground: "#0d4a5e",
      selectionForeground: "#fdf6e3",
      black: "#073642",
      red: "#dc322f",
      green: "#859900",
      yellow: "#b58900",
      blue: "#268bd2",
      magenta: "#d33682",
      cyan: "#2aa198",
      white: "#eee8d5",
      brightBlack: "#4f7683",
      brightRed: "#cb4b16",
      brightGreen: "#5d747b",
      brightYellow: "#657b83",
      brightBlue: "#839496",
      brightMagenta: "#6c71c4",
      brightCyan: "#93a1a1",
      brightWhite: "#fdf6e3",
    },
  },
  {
    id: "solarized-light",
    label: "Solarized Light",
    appearance: "light",
    complement: "solarized-dark",
    chrome: "#fdf6e3",
    surface: "#f5efdc",
    raised: "#fefbf4",
    line: "#f0e9d6",
    text: "#4f646b",
    muted: "#657b83",
    accent: "#1f78b4",
    accentContrast: "#ffffff",
    danger: "#dc322f",
    terminal: {
      background: "#f5efdc",
      foreground: "#4f646b",
      cursor: "#1f78b4",
      cursorAccent: "#f5efdc",
      selectionBackground: "#d2e3ec",
      selectionForeground: "#073642",
      black: "#073642",
      red: "#dc322f",
      green: "#7a8c05",
      yellow: "#a67d03",
      blue: "#2689cf",
      magenta: "#d33682",
      cyan: "#1c938b",
      white: "#888374",
      brightBlack: "#002b36",
      brightRed: "#cb4b16",
      brightGreen: "#586e75",
      brightYellow: "#657b83",
      brightBlue: "#778788",
      brightMagenta: "#6c71c4",
      brightCyan: "#788686",
      brightWhite: "#898372",
    },
  },
  {
    id: "nord",
    label: "Nord",
    appearance: "dark",
    complement: "nord-light",
    chrome: "#333a47",
    surface: "#2e3440",
    raised: "#3b4252",
    line: "#414a5b",
    text: "#eceff4",
    muted: "#818ea4",
    accent: "#88c0d0",
    accentContrast: "#2e3440",
    danger: "#d57780",
    terminal: {
      background: "#2e3440",
      foreground: "#c4ccd9",
      cursor: "#88c0d0",
      cursorAccent: "#2e3440",
      selectionBackground: "#434c5e",
      selectionForeground: "#eceff4",
      black: "#333a47",
      red: "#d57780",
      green: "#a3be8c",
      yellow: "#ebcb8b",
      blue: "#88c0d0",
      magenta: "#b48ead",
      cyan: "#88c0d0",
      white: "#c4ccd9",
      brightBlack: "#818ea4",
      brightRed: "#d57780",
      brightGreen: "#a3be8c",
      brightYellow: "#ebcb8b",
      brightBlue: "#88c0d0",
      brightMagenta: "#b48ead",
      brightCyan: "#88c0d0",
      brightWhite: "#eceff4",
    },
  },
  {
    id: "nord-light",
    label: "Nord Light",
    appearance: "light",
    complement: "nord",
    chrome: "#f0f1f3",
    surface: "#e7e8ea",
    raised: "#fafafa",
    line: "#bdc4cf",
    text: "#1f252e",
    muted: "#4c566a",
    accent: "#3f638a",
    accentContrast: "#ffffff",
    danger: "#a33f49",
    terminal: {
      background: "#e7e8ea",
      foreground: "#1f252e",
      cursor: "#3f638a",
      cursorAccent: "#e7e8ea",
      selectionBackground: "#cad5e3",
      selectionForeground: "#1f252e",
      black: "#3b4252",
      red: "#bf616a",
      green: "#6e8659",
      yellow: "#987b3f",
      blue: "#6482a0",
      magenta: "#977492",
      cyan: "#528795",
      white: "#7c7f86",
      brightBlack: "#4c566a",
      brightRed: "#bf616a",
      brightGreen: "#6e8659",
      brightYellow: "#987b3f",
      brightBlue: "#6482a0",
      brightMagenta: "#977492",
      brightCyan: "#5d8686",
      brightWhite: "#7d7f84",
    },
  },
  {
    id: "catppuccin-mocha",
    label: "Catppuccin Mocha",
    appearance: "dark",
    complement: "catppuccin-latte",
    chrome: "#181825",
    surface: "#1e1e2e",
    raised: "#313244",
    line: "#585b70",
    text: "#d0d9f7",
    muted: "#a6adc8",
    accent: "#89b4fa",
    accentContrast: "#181825",
    danger: "#f38ba8",
    terminal: {
      background: "#1e1e2e",
      foreground: "#cdd6f4",
      cursor: "#89b4fa",
      cursorAccent: "#1e1e2e",
      selectionBackground: "#3b4261",
      selectionForeground: "#cdd6f4",
      black: "#a6adc8",
      red: "#f38ba8",
      green: "#a6e3a1",
      yellow: "#f9e2af",
      blue: "#89b4fa",
      magenta: "#cba6f7",
      cyan: "#f9e2af",
      white: "#cdd6f4",
      brightBlack: "#adb4d0",
      brightRed: "#ec99b6",
      brightGreen: "#ade1b0",
      brightYellow: "#f1e0bb",
      brightBlue: "#95baf9",
      brightMagenta: "#cbaff6",
      brightCyan: "#f1e0bb",
      brightWhite: "#cdd6f4",
    },
  },
  {
    id: "catppuccin-latte",
    label: "Catppuccin Latte",
    appearance: "light",
    complement: "catppuccin-mocha",
    chrome: "#eff1f5",
    surface: "#e6e9ef",
    raised: "#f9f9fb",
    line: "#d1d4dc",
    text: "#4c4f69",
    muted: "#555871",
    accent: "#1d62eb",
    accentContrast: "#ffffff",
    danger: "#d20f39",
    terminal: {
      background: "#e6e9ef",
      foreground: "#4c4f69",
      cursor: "#1d62eb",
      cursorAccent: "#e6e9ef",
      selectionBackground: "#ccd6f6",
      selectionForeground: "#4c4f69",
      black: "#5c5f77",
      red: "#d20f39",
      green: "#3a9027",
      yellow: "#b47009",
      blue: "#1e66f5",
      magenta: "#c457a8",
      cyan: "#168d93",
      white: "#7b7f8c",
      brightBlack: "#6c6f85",
      brightRed: "#de293e",
      brightGreen: "#3a9027",
      brightYellow: "#b0720b",
      brightBlue: "#456eff",
      brightMagenta: "#c656a5",
      brightCyan: "#178d96",
      brightWhite: "#7c7f8a",
    },
  },
  {
    id: "cappuccino",
    label: "Cappuccino",
    appearance: "dark",
    complement: "crema",
    chrome: "#312619",
    surface: "#2b2018",
    raised: "#3a2e21",
    line: "#46382a",
    text: "#f3e8db",
    muted: "#8e745c",
    accent: "#d8a373",
    accentContrast: "#2b2018",
    danger: "#d98b76",
    terminal: {
      background: "#2b2018",
      foreground: "#c2a98f",
      cursor: "#d8a373",
      cursorAccent: "#2b2018",
      selectionBackground: "#4d392b",
      selectionForeground: "#f3e8db",
      black: "#312619",
      red: "#d98b76",
      green: "#b5c98f",
      yellow: "#e0b07a",
      blue: "#d8a373",
      magenta: "#c9a0dc",
      cyan: "#d8a373",
      white: "#c2a98f",
      brightBlack: "#8e745c",
      brightRed: "#d98b76",
      brightGreen: "#b5c98f",
      brightYellow: "#e0b07a",
      brightBlue: "#d8a373",
      brightMagenta: "#c9a0dc",
      brightCyan: "#d8a373",
      brightWhite: "#f3e8db",
    },
  },
  {
    id: "crema",
    label: "Crema",
    appearance: "light",
    complement: "cappuccino",
    chrome: "#fbf6ef",
    surface: "#f3ebe1",
    raised: "#fffcf8",
    line: "#eae0d4",
    text: "#2b2018",
    muted: "#7d6650",
    accent: "#9a5a2a",
    accentContrast: "#ffffff",
    danger: "#a8442f",
    terminal: {
      background: "#f3ebe1",
      foreground: "#4a3b2e",
      cursor: "#9a5a2a",
      cursorAccent: "#f3ebe1",
      selectionBackground: "#e4d1bc",
      selectionForeground: "#2b2018",
      black: "#2b2018",
      red: "#a8442f",
      green: "#4f6b2a",
      yellow: "#8a5a12",
      blue: "#9a5a2a",
      magenta: "#7d4f96",
      cyan: "#9a5a2a",
      white: "#4a3b2e",
      brightBlack: "#7d6650",
      brightRed: "#a8442f",
      brightGreen: "#4f6b2a",
      brightYellow: "#8a5a12",
      brightBlue: "#9a5a2a",
      brightMagenta: "#7d4f96",
      brightCyan: "#9a5a2a",
      brightWhite: "#2b2018",
    },
  },
];

const THEME_BY_ID = new Map<string, WorkspaceTheme>(
  WORKSPACE_THEMES.map((theme) => [theme.id, theme]),
);

const THEME_ALIASES: Record<string, ThemeId> = {
  "github-dark": "midnight",
  monokai: "monokai-pro",
};

export const TERMINAL_THEMES: Readonly<Record<ThemeId, ITheme>> =
  Object.fromEntries(
    WORKSPACE_THEMES.map((theme) => [theme.id, theme.terminal]),
  ) as Record<ThemeId, ITheme>;

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === "string" && THEME_BY_ID.has(value);
}

export function getWorkspaceTheme(name: string): WorkspaceTheme | undefined {
  const key = name.trim().toLowerCase();
  const mapped = THEME_ALIASES[key] ?? key;
  return THEME_BY_ID.get(mapped);
}

export function parseThemePreference(value: unknown): ThemePreference {
  if (
    value === "auto" ||
    value === null ||
    value === undefined ||
    value === ""
  ) {
    return "auto";
  }
  if (typeof value === "string") {
    const found = getWorkspaceTheme(value);
    if (found) return found.id;
  }
  return "auto";
}

export function resolveWorkspaceTheme(
  preference: ThemePreference,
  prefersDark: boolean,
): WorkspaceTheme {
  if (preference !== "auto") {
    const explicit = THEME_BY_ID.get(preference);
    if (explicit) return explicit;
  }
  return THEME_BY_ID.get(
    prefersDark ? DEFAULT_DARK_THEME : DEFAULT_LIGHT_THEME,
  )!;
}

export function applyDocumentTheme(doc: Document, theme: WorkspaceTheme): void {
  const root = doc.documentElement;
  root.dataset.theme = theme.id;
  const scheme = theme.appearance === "light" ? "only light" : "dark";
  root.style.colorScheme = scheme;
  root.style.setProperty("--chrome", theme.chrome);
  root.style.setProperty("--surface", theme.surface);
  root.style.setProperty("--raised", theme.raised);
  root.style.setProperty(
    "--hover",
    `color-mix(in srgb, ${theme.text} 8%, ${theme.chrome})`,
  );
  root.style.setProperty("--text", theme.text);
  root.style.setProperty("--muted", theme.muted);
  root.style.setProperty("--line", theme.line);
  root.style.setProperty("--accent", theme.accent);
  root.style.setProperty("--accent-contrast", theme.accentContrast);
  root.style.setProperty(
    "--accent-soft",
    `color-mix(in srgb, ${theme.accent} 16%, ${theme.raised})`,
  );
  root.style.setProperty("--danger", theme.danger);
  root.style.setProperty("--success", theme.terminal.green);
  root.style.setProperty("--warning", theme.terminal.yellow);
  root.style.setProperty("--ansi-red", theme.terminal.red);
  root.style.setProperty("--ansi-green", theme.terminal.green);
  root.style.setProperty("--ansi-yellow", theme.terminal.yellow);
  root.style.setProperty("--ansi-blue", theme.terminal.blue);
  root.style.setProperty("--ansi-magenta", theme.terminal.magenta);
  root.style.setProperty("--ansi-cyan", theme.terminal.cyan);
  for (const meta of doc.querySelectorAll<HTMLMetaElement>(
    'meta[name="theme-color"]',
  )) {
    meta.content = theme.chrome;
  }
  let colorSchemeMeta = doc.querySelector<HTMLMetaElement>(
    'meta[name="color-scheme"]',
  );
  if (!colorSchemeMeta) {
    colorSchemeMeta = doc.createElement("meta");
    colorSchemeMeta.name = "color-scheme";
    doc.head.append(colorSchemeMeta);
  }
  colorSchemeMeta.content = scheme;
}
