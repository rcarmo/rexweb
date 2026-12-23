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
  | "gruvbox-dark"
  | "gruvbox-light"
  | "cappuccino"
  | "crema";

export type ThemePreference = "auto" | ThemeId;

export interface ThemeSyntaxPalette {
  readonly keyword: string;
  readonly string: string;
  readonly number: string;
  readonly comment: string;
  readonly function: string;
  readonly variable: string;
  readonly type: string;
  readonly literal: string;
  readonly attribute: string;
  readonly tag: string;
  readonly constant: string;
  readonly punctuation: string;
  readonly link: string;
  readonly codeSurface?: string;
}

export interface WorkspaceTheme {
  readonly id: ThemeId;
  readonly label: string;
  readonly appearance: ThemeAppearance;
  readonly complement: ThemeId;
  readonly chrome: string;
  readonly surface: string;
  readonly raised: string;
  readonly line: string;
  readonly lineStrong: string;
  readonly text: string;
  readonly muted: string;
  readonly accent: string;
  readonly accentContrast: string;
  readonly danger: string;
  readonly syntax: ThemeSyntaxPalette;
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
 * Paired dark/light workspace and terminal colour palettes.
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
    lineStrong: "#363c46",
    text: "#e6edf3",
    muted: "#6e7681",
    accent: "#58a6ff",
    accentContrast: "#0d1117",
    danger: "#f85149",
    syntax: {
      keyword: "#ff7b72",
      string: "#a5d6ff",
      number: "#79c0ff",
      comment: "#8b949e",
      function: "#d2a8ff",
      variable: "#ffa657",
      type: "#7ee787",
      literal: "#79c0ff",
      attribute: "#79c0ff",
      tag: "#7ee787",
      constant: "#79c0ff",
      punctuation: "#e6edf3",
      link: "#79c0ff",
    },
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
    lineStrong: "#d9dfe5",
    text: "#24292f",
    muted: "#57606a",
    accent: "#0969da",
    accentContrast: "#ffffff",
    danger: "#cf222e",
    syntax: {
      keyword: "#cf222e",
      string: "#0a3069",
      number: "#0550ae",
      comment: "#6e7781",
      function: "#8250df",
      variable: "#c65608",
      type: "#e16209",
      literal: "#0550ae",
      attribute: "#0550ae",
      tag: "#cf222e",
      constant: "#0550ae",
      punctuation: "#24292f",
      link: "#0550ae",
    },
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
    lineStrong: "#69666a",
    text: "#fcfcfa",
    muted: "#c1c0c0",
    accent: "#ff6188",
    accentContrast: "#2d2a2e",
    danger: "#ff4f5e",
    syntax: {
      keyword: "#ff6188",
      string: "#ffd866",
      number: "#ab9df2",
      comment: "#8f8b8f",
      function: "#a9dc76",
      variable: "#fcfcfa",
      type: "#78dce8",
      literal: "#ab9df2",
      attribute: "#78dce8",
      tag: "#78dce8",
      constant: "#ab9df2",
      punctuation: "#fcfcfa",
      link: "#ffd866",
      codeSurface: "#2d2a2e",
    },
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
    lineStrong: "#d9d8e1",
    text: "#1f1f1f",
    muted: "#6c664b",
    accent: "#644ac9",
    accentContrast: "#ffffff",
    danger: "#cb3a2a",
    syntax: {
      keyword: "#a3144d",
      string: "#846e15",
      number: "#a34d14",
      comment: "#6c664b",
      function: "#14710a",
      variable: "#a34d14",
      type: "#036a96",
      literal: "#644ac9",
      attribute: "#14710a",
      tag: "#a3144d",
      constant: "#644ac9",
      punctuation: "#1f1f1f",
      link: "#14710a",
    },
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
    lineStrong: "#154048",
    text: "#eee8d5",
    muted: "#93a1a1",
    accent: "#268bd2",
    accentContrast: "#ffffff",
    danger: "#e25754",
    syntax: {
      keyword: "#859900",
      string: "#2aa198",
      number: "#d33682",
      comment: "#5b7178",
      function: "#268bd2",
      variable: "#839496",
      type: "#cb4b16",
      literal: "#cb4b16",
      attribute: "#268bd2",
      tag: "#859900",
      constant: "#cb4b16",
      punctuation: "#839496",
      link: "#268bd2",
    },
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
    lineStrong: "#e6decc",
    text: "#4f646b",
    muted: "#657b83",
    accent: "#1f78b4",
    accentContrast: "#ffffff",
    danger: "#dc322f",
    syntax: {
      keyword: "#798c00",
      string: "#26928a",
      number: "#d33682",
      comment: "#7a8686",
      function: "#2589cf",
      variable: "#61767e",
      type: "#cb4b16",
      literal: "#c74a16",
      attribute: "#2178b5",
      tag: "#6a7a00",
      constant: "#c74a16",
      punctuation: "#61767e",
      link: "#2178b5",
    },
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
    lineStrong: "#4c566a",
    text: "#eceff4",
    muted: "#818ea4",
    accent: "#88c0d0",
    accentContrast: "#2e3440",
    danger: "#d57780",
    syntax: {
      keyword: "#81a1c1",
      string: "#a3be8c",
      number: "#b48ead",
      comment: "#7b889e",
      function: "#88c0d0",
      variable: "#d08770",
      type: "#8fbcbb",
      literal: "#b48ead",
      attribute: "#88c0d0",
      tag: "#81a1c1",
      constant: "#b48ead",
      punctuation: "#eceff4",
      link: "#88c0d0",
    },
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
    lineStrong: "#858fa2",
    text: "#1f252e",
    muted: "#4c566a",
    accent: "#3f638a",
    accentContrast: "#ffffff",
    danger: "#a33f49",
    syntax: {
      keyword: "#516579",
      string: "#3c4b31",
      number: "#745c70",
      comment: "#596275",
      function: "#496870",
      variable: "#845140",
      type: "#4f6867",
      literal: "#785a73",
      attribute: "#3e6470",
      tag: "#42668c",
      constant: "#785a73",
      punctuation: "#1f252e",
      link: "#3e6470",
    },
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
    lineStrong: "#6f748a",
    text: "#d0d9f7",
    muted: "#a6adc8",
    accent: "#89b4fa",
    accentContrast: "#181825",
    danger: "#f38ba8",
    syntax: {
      keyword: "#cba6f7",
      string: "#a6e3a1",
      number: "#fab387",
      comment: "#9399b2",
      function: "#89b4fa",
      variable: "#cdd6f4",
      type: "#f9e2af",
      literal: "#fab387",
      attribute: "#89b4fa",
      tag: "#f9e2af",
      constant: "#fab387",
      punctuation: "#9399b2",
      link: "#89b4fa",
      codeSurface: "#1e1e2e",
    },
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
    lineStrong: "#b9bdc9",
    text: "#4c4f69",
    muted: "#555871",
    accent: "#1d62eb",
    accentContrast: "#ffffff",
    danger: "#d20f39",
    syntax: {
      keyword: "#8839ef",
      string: "#3a9127",
      number: "#d95509",
      comment: "#7b7e92",
      function: "#1e66f5",
      variable: "#4c4f69",
      type: "#b27117",
      literal: "#bc4a08",
      attribute: "#1d64f0",
      tag: "#8839ef",
      constant: "#bc4a08",
      punctuation: "#6b6d7e",
      link: "#1d64f0",
    },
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
    lineStrong: "#574536",
    text: "#f3e8db",
    muted: "#8e745c",
    accent: "#d8a373",
    accentContrast: "#2b2018",
    danger: "#d98b76",
    syntax: {
      keyword: "#e5786d",
      string: "#d8c06f",
      number: "#e0b07a",
      comment: "#8e745c",
      function: "#c9a0dc",
      variable: "#d8a373",
      type: "#b5c98f",
      literal: "#e0b07a",
      attribute: "#d8a373",
      tag: "#b5c98f",
      constant: "#e0b07a",
      punctuation: "#f3e8db",
      link: "#d8a373",
    },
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
    lineStrong: "#ddd0bf",
    text: "#2b2018",
    muted: "#7d6650",
    accent: "#9a5a2a",
    accentContrast: "#ffffff",
    danger: "#a8442f",
    syntax: {
      keyword: "#c4665d",
      string: "#91804a",
      number: "#9d7b55",
      comment: "#8e745c",
      function: "#9576a3",
      variable: "#9a5a2a",
      type: "#798660",
      literal: "#9a5a12",
      attribute: "#9a5a2a",
      tag: "#4f6b2a",
      constant: "#9a5a12",
      punctuation: "#2b2018",
      link: "#9a5a2a",
    },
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
  {
    id: "gruvbox-dark",
    label: "Gruvbox Dark",
    appearance: "dark",
    complement: "gruvbox-light",
    chrome: "#1d2021",
    surface: "#282828",
    raised: "#32302f",
    line: "#3c3836",
    lineStrong: "#504945",
    text: "#ebdbb2",
    muted: "#928374",
    accent: "#fe8019",
    accentContrast: "#1d2021",
    danger: "#fb4934",
    syntax: {
      keyword: "#fb4934",
      string: "#b8bb26",
      number: "#d3869b",
      comment: "#928374",
      function: "#fabd2f",
      variable: "#83a598",
      type: "#8ec07c",
      literal: "#d3869b",
      attribute: "#fe8019",
      tag: "#8ec07c",
      constant: "#d3869b",
      punctuation: "#ebdbb2",
      link: "#83a598",
    },
    terminal: {
      background: "#282828",
      foreground: "#ebdbb2",
      cursor: "#fe8019",
      cursorAccent: "#282828",
      selectionBackground: "#504945",
      selectionForeground: "#fbf1c7",
      black: "#282828",
      red: "#cc241d",
      green: "#98971a",
      yellow: "#d79921",
      blue: "#458588",
      magenta: "#b16286",
      cyan: "#689d6a",
      white: "#a89984",
      brightBlack: "#928374",
      brightRed: "#fb4934",
      brightGreen: "#b8bb26",
      brightYellow: "#fabd2f",
      brightBlue: "#83a598",
      brightMagenta: "#d3869b",
      brightCyan: "#8ec07c",
      brightWhite: "#ebdbb2",
    },
  },
  {
    id: "gruvbox-light",
    label: "Gruvbox Light",
    appearance: "light",
    complement: "gruvbox-dark",
    chrome: "#f2e5bc",
    surface: "#fbf1c7",
    raised: "#f9f5d7",
    line: "#ebdbb2",
    lineStrong: "#d5c4a1",
    text: "#3c3836",
    muted: "#7c6f64",
    accent: "#af3a03",
    accentContrast: "#fbf1c7",
    danger: "#9d0006",
    syntax: {
      keyword: "#9d0006",
      string: "#79740e",
      number: "#8f3f71",
      comment: "#928374",
      function: "#b57614",
      variable: "#076678",
      type: "#427b58",
      literal: "#8f3f71",
      attribute: "#af3a03",
      tag: "#427b58",
      constant: "#8f3f71",
      punctuation: "#3c3836",
      link: "#076678",
    },
    terminal: {
      background: "#fbf1c7",
      foreground: "#3c3836",
      cursor: "#af3a03",
      cursorAccent: "#fbf1c7",
      selectionBackground: "#d5c4a1",
      selectionForeground: "#282828",
      black: "#3c3836",
      red: "#cc241d",
      green: "#98971a",
      yellow: "#d79921",
      blue: "#458588",
      magenta: "#b16286",
      cyan: "#689d6a",
      white: "#7c6f64",
      brightBlack: "#928374",
      brightRed: "#9d0006",
      brightGreen: "#79740e",
      brightYellow: "#b57614",
      brightBlue: "#076678",
      brightMagenta: "#8f3f71",
      brightCyan: "#427b58",
      brightWhite: "#282828",
    },
  },
];

const THEME_BY_ID = new Map<string, WorkspaceTheme>(
  WORKSPACE_THEMES.map((theme) => [theme.id, theme]),
);

const THEME_ALIASES: Record<string, ThemeId> = {
  "github-dark": "midnight",
  monokai: "monokai-pro",
  gruvbox: "gruvbox-dark",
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
  root.style.setProperty("--line-strong", theme.lineStrong);
  root.style.setProperty("--accent", theme.accent);
  root.style.setProperty("--accent-contrast", theme.accentContrast);
  root.style.setProperty(
    "--accent-soft",
    `color-mix(in srgb, ${theme.accent} 16%, ${theme.raised})`,
  );
  root.style.setProperty("--danger", theme.danger);
  root.style.setProperty("--success", theme.terminal.green);
  root.style.setProperty("--warning", theme.terminal.yellow);
  root.style.setProperty("--selection-bg", theme.terminal.selectionBackground);
  root.style.setProperty("--selection-fg", theme.terminal.selectionForeground);
  root.style.setProperty("--ansi-black", theme.terminal.black);
  root.style.setProperty("--ansi-red", theme.terminal.red);
  root.style.setProperty("--ansi-green", theme.terminal.green);
  root.style.setProperty("--ansi-yellow", theme.terminal.yellow);
  root.style.setProperty("--ansi-blue", theme.terminal.blue);
  root.style.setProperty("--ansi-magenta", theme.terminal.magenta);
  root.style.setProperty("--ansi-cyan", theme.terminal.cyan);
  root.style.setProperty("--ansi-white", theme.terminal.white);
  root.style.setProperty("--ansi-bright-black", theme.terminal.brightBlack);
  root.style.setProperty("--ansi-bright-red", theme.terminal.brightRed);
  root.style.setProperty("--ansi-bright-green", theme.terminal.brightGreen);
  root.style.setProperty("--ansi-bright-yellow", theme.terminal.brightYellow);
  root.style.setProperty("--ansi-bright-blue", theme.terminal.brightBlue);
  root.style.setProperty("--ansi-bright-magenta", theme.terminal.brightMagenta);
  root.style.setProperty("--ansi-bright-cyan", theme.terminal.brightCyan);
  root.style.setProperty("--ansi-bright-white", theme.terminal.brightWhite);

  const isLight = theme.appearance === "light";
  root.style.setProperty(
    "--region-header-surface",
    isLight
      ? `color-mix(in srgb, ${theme.surface} 98.4%, #000 1.6%)`
      : `color-mix(in srgb, ${theme.surface} 82%, #000 6%)`,
  );
  root.style.setProperty(
    "--source-surface",
    theme.syntax.codeSurface ??
      (isLight
        ? `color-mix(in srgb, ${theme.surface} 97.8%, #000 2.2%)`
        : `color-mix(in srgb, ${theme.surface} 72%, #000 8%)`),
  );
  root.style.setProperty(
    "--code-surface",
    theme.syntax.codeSurface ??
      (isLight
        ? `color-mix(in srgb, ${theme.surface} 96.6%, #000 3.4%)`
        : `color-mix(in srgb, ${theme.surface} 45%, #000 14%)`),
  );

  root.style.setProperty("--syntax-keyword", theme.syntax.keyword);
  root.style.setProperty("--syntax-string", theme.syntax.string);
  root.style.setProperty("--syntax-string-expression", theme.syntax.string);
  root.style.setProperty("--syntax-number", theme.syntax.number);
  root.style.setProperty("--syntax-comment", theme.syntax.comment);
  root.style.setProperty("--syntax-function", theme.syntax.function);
  root.style.setProperty("--syntax-variable", theme.syntax.variable);
  root.style.setProperty("--syntax-type", theme.syntax.type);
  root.style.setProperty("--syntax-literal", theme.syntax.literal);
  root.style.setProperty("--syntax-attribute", theme.syntax.attribute);
  root.style.setProperty("--syntax-tag", theme.syntax.tag);
  root.style.setProperty("--syntax-constant", theme.syntax.constant);
  root.style.setProperty("--syntax-punctuation", theme.syntax.punctuation);
  root.style.setProperty("--syntax-link", theme.syntax.link);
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
