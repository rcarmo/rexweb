/**
 * ghostty-web terminal client for webterm.
 *
 * Streams PTY bytes using the workspace WebSocket protocol:
 * - Client → Server: ["stdin", data], ["resize", {width, height}], ["ping", data]
 * - Server → Client: stream metadata, replay, ready, live bytes, pong and exit
 */

import { bindMobileKeyboard, isMobileDevice, type KeyboardBinding } from "./mobile-keyboard";
import { Terminal, FitAddon, Ghostty, SearchAddon, type SearchResults, type SearchOptions, type ITerminalOptions, type ITheme } from "ghostty-web";
import { TerminalViewer } from "../viewer";

/** Maximum queued messages before oldest are dropped */
const MAX_MESSAGE_QUEUE_SIZE = 1000;
/** How often to run periodic resource cleanup (ms) */
const RESOURCE_CLEANUP_INTERVAL_MS = 30_000;
/** Batch stdin writes to reduce per-keystroke overhead and avoid WS/PTY backlogs */
const STDIN_BATCH_DELAY_MS = 10;
/** Flush stdin batch when it gets large (e.g. paste) */
const STDIN_BATCH_MAX_CHARS = 8192;


/** Shared Ghostty WASM load, including concurrent pane mounts. */
let sharedGhostty: Promise<Ghostty> | null = null;

/** Load or reuse the shared Ghostty WASM instance */
async function getSharedGhostty(): Promise<Ghostty> {
  if (!sharedGhostty) {
    const wasmPath = getWasmPath();
    console.log("[webterm] Loading shared Ghostty WASM:", wasmPath);
    sharedGhostty = Ghostty.load(wasmPath).catch((error) => {
      sharedGhostty = null;
      throw error;
    });
  }
  return sharedGhostty;
}

/** Default font stack - prefers system monospace, falls back through programming fonts */
const DEFAULT_FONT_FAMILY =
  'ui-monospace, "SFMono-Regular", "FiraCode Nerd Font", "FiraMono Nerd Font", ' +
  '"Fira Code", "Roboto Mono", Menlo, Monaco, Consolas, "Liberation Mono", ' +
  '"DejaVu Sans Mono", "Courier New", monospace';

/** Predefined terminal themes */
const THEMES: Record<string, ITheme> = {
  // Tango - default theme (GNOME/xterm.js colors)
  tango: {
    background: "#000000",
    foreground: "#d3d7cf",
    cursor: "#d3d7cf",
    cursorAccent: "#000000",
    selectionBackground: "#d3d7cf",
    selectionForeground: "#000000",
    black: "#2e3436",
    red: "#cc0000",
    green: "#4e9a06",
    yellow: "#c4a000",
    blue: "#3465a4",
    magenta: "#75507b",
    cyan: "#06989a",
    white: "#d3d7cf",
    brightBlack: "#555753",
    brightRed: "#ef2929",
    brightGreen: "#8ae234",
    brightYellow: "#fce94f",
    brightBlue: "#729fcf",
    brightMagenta: "#ad7fa8",
    brightCyan: "#34e2e2",
    brightWhite: "#eeeeec",
  },
  // Classic xterm (VGA colors, pure black background)
  xterm: {
    background: "#000000",
    foreground: "#e5e5e5",
    cursor: "#e5e5e5",
    cursorAccent: "#000000",
    selectionBackground: "#e5e5e5",
    selectionForeground: "#000000",
    black: "#000000",
    red: "#cd0000",
    green: "#00cd00",
    yellow: "#cdcd00",
    blue: "#0000cd",
    magenta: "#cd00cd",
    cyan: "#00cdcd",
    white: "#e5e5e5",
    brightBlack: "#4d4d4d",
    brightRed: "#ff0000",
    brightGreen: "#00ff00",
    brightYellow: "#ffff00",
    brightBlue: "#0000ff",
    brightMagenta: "#ff00ff",
    brightCyan: "#00ffff",
    brightWhite: "#ffffff",
  },
  // Monokai Classic
  monokai: {
    background: "#272822",
    foreground: "#fdfff1",
    cursor: "#fdfff1",
    cursorAccent: "#272822",
    selectionBackground: "#fdfff1",
    selectionForeground: "#272822",
    black: "#272822",
    red: "#f92672",
    green: "#a6e22e",
    yellow: "#e6db74",
    blue: "#fd971f",
    magenta: "#ae81ff",
    cyan: "#66d9ef",
    white: "#fdfff1",
    brightBlack: "#6e7066",
    brightRed: "#f92672",
    brightGreen: "#a6e22e",
    brightYellow: "#e6db74",
    brightBlue: "#fd971f",
    brightMagenta: "#ae81ff",
    brightCyan: "#66d9ef",
    brightWhite: "#fdfff1",
  },
  // Monokai Pro
  "monokai-pro": {
    background: "#2d2a2e",
    foreground: "#fcfcfa",
    cursor: "#fcfcfa",
    cursorAccent: "#2d2a2e",
    selectionBackground: "#fcfcfa",
    selectionForeground: "#2d2a2e",
    black: "#403e41",
    red: "#ff6188",
    green: "#a9dc76",
    yellow: "#ffd866",
    blue: "#fc9867",
    magenta: "#ab9df2",
    cyan: "#78dce8",
    white: "#fcfcfa",
    brightBlack: "#727072",
    brightRed: "#ff6188",
    brightGreen: "#a9dc76",
    brightYellow: "#ffd866",
    brightBlue: "#fc9867",
    brightMagenta: "#ab9df2",
    brightCyan: "#78dce8",
    brightWhite: "#fcfcfa",
  },
  // Monokai Pro Ristretto (warmer variant)
  ristretto: {
    background: "#2d2525",
    foreground: "#fff1f3",
    cursor: "#fff1f3",
    cursorAccent: "#2d2525",
    selectionBackground: "#fff1f3",
    selectionForeground: "#2d2525",
    black: "#2c2525",
    red: "#fd6883",
    green: "#adda78",
    yellow: "#f9cc6c",
    blue: "#f38d70",
    magenta: "#a8a9eb",
    cyan: "#85dacc",
    white: "#f9f8f5",
    brightBlack: "#655761",
    brightRed: "#fd6883",
    brightGreen: "#adda78",
    brightYellow: "#f9cc6c",
    brightBlue: "#f38d70",
    brightMagenta: "#a8a9eb",
    brightCyan: "#85dacc",
    brightWhite: "#f9f8f5",
  },
  // Dark themes
  dark: {
    background: "#1e1e1e",
    foreground: "#d4d4d4",
    cursor: "#aeafad",
    cursorAccent: "#1e1e1e",
    selectionBackground: "#d4d4d4",
    selectionForeground: "#1e1e1e",
    black: "#000000",
    red: "#cd3131",
    green: "#0dbc79",
    yellow: "#e5e510",
    blue: "#2472c8",
    magenta: "#bc3fbc",
    cyan: "#11a8cd",
    white: "#e5e5e5",
    brightBlack: "#666666",
    brightRed: "#f14c4c",
    brightGreen: "#23d18b",
    brightYellow: "#f5f543",
    brightBlue: "#3b8eea",
    brightMagenta: "#d670d6",
    brightCyan: "#29b8db",
    brightWhite: "#ffffff",
  },
  light: {
    background: "#ffffff",
    foreground: "#383a42",
    cursor: "#526eff",
    cursorAccent: "#ffffff",
    selectionBackground: "#383a42",
    selectionForeground: "#ffffff",
    black: "#000000",
    red: "#e45649",
    green: "#50a14f",
    yellow: "#c18401",
    blue: "#4078f2",
    magenta: "#a626a4",
    cyan: "#0184bc",
    white: "#a0a1a7",
    brightBlack: "#5c6370",
    brightRed: "#e06c75",
    brightGreen: "#98c379",
    brightYellow: "#d19a66",
    brightBlue: "#61afef",
    brightMagenta: "#c678dd",
    brightCyan: "#56b6c2",
    brightWhite: "#ffffff",
  },
  dracula: {
    background: "#282a36",
    foreground: "#f8f8f2",
    cursor: "#f8f8f2",
    cursorAccent: "#282a36",
    selectionBackground: "#f8f8f2",
    selectionForeground: "#282a36",
    black: "#21222c",
    red: "#ff5555",
    green: "#50fa7b",
    yellow: "#f1fa8c",
    blue: "#bd93f9",
    magenta: "#ff79c6",
    cyan: "#8be9fd",
    white: "#f8f8f2",
    brightBlack: "#6272a4",
    brightRed: "#ff6e6e",
    brightGreen: "#69ff94",
    brightYellow: "#ffffa5",
    brightBlue: "#d6acff",
    brightMagenta: "#ff92df",
    brightCyan: "#a4ffff",
    brightWhite: "#ffffff",
  },
  catppuccin: {
    background: "#1e1e2e",
    foreground: "#cdd6f4",
    cursor: "#f5e0dc",
    cursorAccent: "#1e1e2e",
    selectionBackground: "#cdd6f4",
    selectionForeground: "#1e1e2e",
    black: "#45475a",
    red: "#f38ba8",
    green: "#a6e3a1",
    yellow: "#f9e2af",
    blue: "#89b4fa",
    magenta: "#f5c2e7",
    cyan: "#94e2d5",
    white: "#bac2de",
    brightBlack: "#585b70",
    brightRed: "#f38ba8",
    brightGreen: "#a6e3a1",
    brightYellow: "#f9e2af",
    brightBlue: "#89b4fa",
    brightMagenta: "#f5c2e7",
    brightCyan: "#94e2d5",
    brightWhite: "#a6adc8",
  },
  nord: {
    background: "#2e3440",
    foreground: "#d8dee9",
    cursor: "#d8dee9",
    cursorAccent: "#2e3440",
    selectionBackground: "#d8dee9",
    selectionForeground: "#2e3440",
    black: "#3b4252",
    red: "#bf616a",
    green: "#a3be8c",
    yellow: "#ebcb8b",
    blue: "#81a1c1",
    magenta: "#b48ead",
    cyan: "#88c0d0",
    white: "#e5e9f0",
    brightBlack: "#4c566a",
    brightRed: "#bf616a",
    brightGreen: "#a3be8c",
    brightYellow: "#ebcb8b",
    brightBlue: "#81a1c1",
    brightMagenta: "#b48ead",
    brightCyan: "#8fbcbb",
    brightWhite: "#eceff4",
  },
  gruvbox: {
    background: "#282828",
    foreground: "#ebdbb2",
    cursor: "#ebdbb2",
    cursorAccent: "#282828",
    selectionBackground: "#ebdbb2",
    selectionForeground: "#282828",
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
  solarized: {
    background: "#002b36",
    foreground: "#839496",
    cursor: "#839496",
    cursorAccent: "#002b36",
    selectionBackground: "#839496",
    selectionForeground: "#002b36",
    black: "#073642",
    red: "#dc322f",
    green: "#859900",
    yellow: "#b58900",
    blue: "#268bd2",
    magenta: "#d33682",
    cyan: "#2aa198",
    white: "#eee8d5",
    brightBlack: "#586e75",
    brightRed: "#cb4b16",
    brightGreen: "#586e75",
    brightYellow: "#657b83",
    brightBlue: "#839496",
    brightMagenta: "#6c71c4",
    brightCyan: "#93a1a1",
    brightWhite: "#fdf6e3",
  },
  tokyo: {
    background: "#1a1b26",
    foreground: "#a9b1d6",
    cursor: "#c0caf5",
    cursorAccent: "#1a1b26",
    selectionBackground: "#a9b1d6",
    selectionForeground: "#1a1b26",
    black: "#15161e",
    red: "#f7768e",
    green: "#9ece6a",
    yellow: "#e0af68",
    blue: "#7aa2f7",
    magenta: "#bb9af7",
    cyan: "#7dcfff",
    white: "#a9b1d6",
    brightBlack: "#414868",
    brightRed: "#f7768e",
    brightGreen: "#9ece6a",
    brightYellow: "#e0af68",
    brightBlue: "#7aa2f7",
    brightMagenta: "#bb9af7",
    brightCyan: "#7dcfff",
    brightWhite: "#c0caf5",
  },
  // Miasma - earthy warm tones
  miasma: {
    background: "#222222",
    foreground: "#c2c2b0",
    cursor: "#c2c2b0",
    cursorAccent: "#222222",
    selectionBackground: "#c2c2b0",
    selectionForeground: "#222222",
    black: "#000000",
    red: "#685742",
    green: "#5f875f",
    yellow: "#b36d43",
    blue: "#78824b",
    magenta: "#bb7744",
    cyan: "#c9a554",
    white: "#d7c483",
    brightBlack: "#666666",
    brightRed: "#685742",
    brightGreen: "#5f875f",
    brightYellow: "#b36d43",
    brightBlue: "#78824b",
    brightMagenta: "#bb7744",
    brightCyan: "#c9a554",
    brightWhite: "#d7c483",
  },
  // GitHub Dark Dimmed
  github: {
    background: "#1c2128",
    foreground: "#adbac7",
    cursor: "#adbac7",
    cursorAccent: "#1c2128",
    selectionBackground: "#adbac7",
    selectionForeground: "#1c2128",
    black: "#545d68",
    red: "#f47067",
    green: "#57ab5a",
    yellow: "#c69026",
    blue: "#539bf5",
    magenta: "#b083f0",
    cyan: "#39c5cf",
    white: "#909dab",
    brightBlack: "#636e7b",
    brightRed: "#ff938a",
    brightGreen: "#6bc46d",
    brightYellow: "#daaa3f",
    brightBlue: "#6cb6ff",
    brightMagenta: "#dcbdfb",
    brightCyan: "#56d4dd",
    brightWhite: "#cdd9e5",
  },
  // Gotham - dark blue-cyan
  gotham: {
    background: "#0c1014",
    foreground: "#99d1ce",
    cursor: "#99d1ce",
    cursorAccent: "#0c1014",
    selectionBackground: "#99d1ce",
    selectionForeground: "#0c1014",
    black: "#0c1014",
    red: "#c23127",
    green: "#2aa889",
    yellow: "#edb443",
    blue: "#195466",
    magenta: "#4e5166",
    cyan: "#33859e",
    white: "#99d1ce",
    brightBlack: "#0c1014",
    brightRed: "#c23127",
    brightGreen: "#2aa889",
    brightYellow: "#edb443",
    brightBlue: "#195466",
    brightMagenta: "#4e5166",
    brightCyan: "#33859e",
    brightWhite: "#99d1ce",
  },
};


/** Configuration options passed via data attributes or window config */
interface TerminalConfig {
  renderer?: ITerminalOptions['renderer'];
  bidi?: boolean;
  uploadFile?: (file:File)=>Promise<string>;
  autofocus?: boolean;
  fontFamily?: string;
  fontSize?: number;
  scrollback?: number;
  theme?: ITheme;
}

/** Parse configuration from element data attributes */
function parseConfig(element: HTMLElement): TerminalConfig {
  const config: TerminalConfig = {};

  if (element.dataset.fontFamily) {
    let fontFamily = element.dataset.fontFamily;
    // Resolve CSS variables - Canvas 2D context doesn't understand var(--name) syntax
    if (fontFamily.startsWith("var(")) {
      const varMatch = fontFamily.match(/var\(([^)]+)\)/);
      if (varMatch) {
        const varName = varMatch[1].trim();
        const resolved = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
        if (resolved) {
          fontFamily = resolved;
        } else {
          console.warn(`[webterm] CSS variable ${varName} not found, using default font`);
          fontFamily = DEFAULT_FONT_FAMILY;
        }
      }
    }
    config.fontFamily = fontFamily;
  }
  if (element.dataset.fontSize) {
    config.fontSize = parseInt(element.dataset.fontSize, 10);
  }
  if (element.dataset.scrollback) {
    config.scrollback = parseInt(element.dataset.scrollback, 10);
  }
  if (element.dataset.theme) {
    const themeName = element.dataset.theme.toLowerCase();
    if (themeName in THEMES) {
      config.theme = THEMES[themeName];
    } else {
      // Try parsing as JSON for custom themes
      try {
        config.theme = JSON.parse(element.dataset.theme) as ITheme;
      } catch (e) {
        console.warn(`[webterm] Unknown theme "${element.dataset.theme}"`, e);
      }
    }
  }

  return config;
}

/** Get WASM path based on script location */
function getWasmPath(): string {
  // Try to find the script element and derive path from it
  const scripts = document.querySelectorAll('script[src*="terminal.js"]');
  if (scripts.length > 0) {
    const scriptSrc = (scripts[0] as HTMLScriptElement).src;
    const basePath = scriptSrc.substring(0, scriptSrc.lastIndexOf('/') + 1);
    return basePath + 'ghostty-vt.wasm';
  }
  // Fallback to common static paths
  return new URL('static/js/ghostty-vt.wasm', document.baseURI).href;
}

/**
 * WebTerminal - wraps ghostty-web with WebSocket communication.
 */
class WebTerminal {
  private terminal: Terminal;
  private fitAddon: FitAddon;
  private socket: WebSocket | null = null;
  private socketGeneration = 0;
  private disposed = false;
  private element: HTMLElement;
  private wsUrl: string;
  private reconnectAttempts = 0;
  private reconnectTimer: number | undefined;
  private readyTimer: number | undefined;
  private workspaceAvailable = true;
  private heartbeatIntervalMs = 15000;
  private stallTimeoutMs = 45000;
  private heartbeatTimer: number | undefined;
  private lastMessageAt = 0;
  private lastPongAt = 0;
  private messageQueue: [string, unknown][] = [];

  // Stdin batching (coalesces key repeats into fewer WS frames)
  private pendingStdin = "";
  private pendingStdinTimer: number | undefined;

  private lastValidSize: { cols: number; rows: number } | null = null;
  private mobileKeyboard?: KeyboardBinding;
  private fontFamily: string;
  private fontSize: number;
  private cleanupTimer: number | undefined;
  private resizeObserver: ResizeObserver | null = null;
  private boundHandlers: {
    target: EventTarget;
    type: string;
    handler: EventListener;
    options?: boolean | AddEventListenerOptions;
  }[] = [];
  private streamOffset: number | undefined;
  private streamEpoch = 0;
  private connectPending = false;
  private searchAddon = new SearchAddon();
  private uploadHandler?: (file:File)=>Promise<string>;
  private searchListener?: (result: SearchResults) => void;
  private mobilePositionFrame?: number;
  private composing = false;
  private copyStaged = false;
  private viewer?: TerminalViewer;
  private resumeButton?: HTMLButtonElement;
  private browserViewer = false;
  private viewerMoved = false;
  private takingOver = false;
  private ready = false;
  private browserTheme?: ITheme;
  private exited = false;

  private constructor(
    container: HTMLElement,
    wsUrl: string,
    terminal: Terminal,
    fitAddon: FitAddon,
    fontFamily: string,
    fontSize: number,
    private readonly autofocus: boolean,
    theme?: ITheme,
  ) {
    this.element = container;
    this.wsUrl = wsUrl;
    this.terminal = terminal;
    this.fitAddon = fitAddon;
    this.fontFamily = fontFamily;
    this.fontSize = fontSize;
    this.browserTheme = theme;
  }

  /** Register an event listener that will be removed on dispose */
  private addTrackedListener(
    target: EventTarget,
    type: string,
    handler: EventListener,
    options?: boolean | AddEventListenerOptions,
  ): void {
    target.addEventListener(type, handler, options);
    this.boundHandlers.push({ target, type, handler, options });
  }

  /** Create and initialize a WebTerminal instance */
  static async create(
    container: HTMLElement,
    wsUrl: string,
    config: TerminalConfig,
  ): Promise<WebTerminal> {
    const ghostty = await getSharedGhostty();

    // Build terminal options
    const themeToUse = config.theme ?? THEMES.tango;
    const fontFamily = config.fontFamily?.trim() || DEFAULT_FONT_FAMILY;
    const fontSize = config.fontSize ?? 16;

    const defaultScrollback = isMobileDevice() ? 200 : 1000;
    const options: ITerminalOptions = {
      fontFamily,
      fontSize,
      renderer: config.renderer,
      bidi: config.bidi,
      scrollback: config.scrollback ?? defaultScrollback,
      cursorBlink: config.autofocus ?? true,
      cursorStyle: "block",
      theme: themeToUse,
      ghostty,
      emitTerminalResponses: false,
    };

    const terminal = new Terminal(options);
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);

    // Open terminal (initializes rendering - WASM already loaded)
    // openAsync calls focus() internally, including a delayed second focus in
    // the pinned fork. Suppress that container focus before it can steal focus
    // from a pane selected by the workspace (or from a host/search dialog).
    terminal.focus = () => {
      if (config.autofocus ?? true) terminal.textarea?.focus({ preventScroll: true });
    };
    await terminal.openAsync(container);

    const instance = new WebTerminal(
      container,
      wsUrl,
      terminal,
      fitAddon,
      fontFamily,
      fontSize,
      config.autofocus ?? true,
      themeToUse,
    );
    instance.uploadHandler=config.uploadFile;
    instance.initialize();
    return instance;
  }

  /** Initialize event handlers and connect */
  private initialize(): void {
    // Wait for fonts to load before fitting to ensure correct measurements
    //
    // FONT INITIALIZATION (ghostty-web):
    // The font stack is set in two places:
    // 1. At Terminal construction time via ITerminalOptions.fontFamily
    // 2. After web fonts load via terminal.loadFonts()
    //    - Re-measures font metrics and triggers a full re-render
    this.waitForFonts().then(() => {
      if (this.disposed) return;
      if (
        typeof (this.terminal as unknown as { loadFonts?: () => void })
          .loadFonts === "function"
      ) {
        (this.terminal as unknown as { loadFonts: () => void }).loadFonts();
      }
      this.fit();
    });

    // Setup resize observer (we use our own fit method, not FitAddon's)
    this.setupResizeObserver();

    // Handle window resize (some browsers don't trigger ResizeObserver on window resize)
    this.addTrackedListener(window, "resize", () => {
      this.fit();
    });

    this.terminal.loadAddon(this.searchAddon);
    this.searchAddon.onDidChangeResults((result) =>
      this.searchListener?.(result),
    );
    this.terminal.onWriteError(() => this.failStream());
    this.terminal.onWriteParsed(() => this.positionInput());
    this.terminal.onScroll(() => this.positionInput());

    // Handle terminal input
    this.terminal.onData((data) => {
      if (!this.ready) return;
      this.sendStdin(data);
    });

    // Handle resize
    this.terminal.onResize((size) => {
      if (this.isValidSize(size.cols, size.rows)) {
        this.lastValidSize = { cols: size.cols, rows: size.rows };
        this.send(["resize", { width: size.cols, height: size.rows, cell_width:Math.round(this.terminal.renderer?.charWidth??0),cell_height:Math.round(this.terminal.renderer?.charHeight??0) }]);
        this.positionInput();
      }
    });

    // Setup mobile keyboard support
    if (isMobileDevice())
      this.mobileKeyboard = bindMobileKeyboard(
        this.element,
        (text) => {
          this.terminal.clearSelection();
          this.sendStdin(text);
        },
        (text) => {
          if (this.ready) this.terminal.paste(text);
        },
        () => this.cursorAnchor(),
        () => this.terminal.getSelection(),
        () => this.terminal.copySelection(),
        files=>this.uploadFiles(files),
      );
    // Ghostty's focus() targets its contenteditable container, but its native
    // beforeinput/composition listeners belong to the textarea. Use one actual
    // editing surface so IMEs, dictation and insertText follow the same path.
    this.element.contentEditable = "false";
    this.element.tabIndex = -1;
    this.element.setAttribute("role", "group");
    this.element.setAttribute("aria-label", "Terminal");
    this.element.removeAttribute("aria-multiline");
    if (!this.mobileKeyboard && this.terminal.textarea) {
      const input = this.terminal.textarea;
      Object.assign(input.style, {
        clipPath: "none", height: "20px", padding: "0", margin: "0",
        border: "0", outline: "none", fontFamily: this.fontFamily,
        fontSize: `${this.fontSize}px`, caretColor: "transparent",
      });
      this.addTrackedListener(input, "focus", () => this.updateInputPosition());
      this.addTrackedListener(input, "compositionstart", () => {
        this.updateInputPosition();
        this.composing = true;
        this.copyStaged = false;
      });
      this.addTrackedListener(input, "compositionupdate", ((event: CompositionEvent) => {
        this.terminal.setPreedit(event.data);
      }) as EventListener);
      this.addTrackedListener(input, "compositionend", () => {
        this.composing = false;
        this.terminal.clearPreedit();
        this.positionInput();
      });
      this.addTrackedListener(input, "input", () => {
        if (!this.composing) input.value = "";
      });
      this.addTrackedListener(input, "blur", () => {
        if (!this.composing) { input.value = ""; this.terminal.clearPreedit(); }
      });
      this.addTrackedListener(this.element, "mousedown", (event) => {
        event.preventDefault();
        this.focus(true);
      });
      // SelectionManager temporarily moves the same textarea for native copy.
      // Restore the caret box after its document-level click/copy cleanup.
      this.addTrackedListener(this.element, "click", () => this.positionInput());
      this.addTrackedListener(document, "scroll", () => this.positionInput(), { capture: true, passive: true });
      this.updateInputPosition();
    }
    this.setupTouchSelection();
    this.addTrackedListener(this.element,'paste',((event:ClipboardEvent)=>{
      const files=Array.from(event.clipboardData?.files??[]);
      if(files.length){event.preventDefault();event.stopImmediatePropagation();this.uploadFiles(files);}
    }) as EventListener,{capture:true});
    this.addTrackedListener(this.element,'dragover',((event:DragEvent)=>{
      if(event.dataTransfer?.types.includes('Files'))event.preventDefault();
    }) as EventListener);
    this.addTrackedListener(this.element,'drop',((event:DragEvent)=>{
      const files=Array.from(event.dataTransfer?.files??[]);if(files.length){event.preventDefault();event.stopPropagation();this.uploadFiles(files);}
    }) as EventListener);
    this.addTrackedListener(this.element, "contextmenu", () => {
      if (this.mobileKeyboard) this.mobileKeyboard.prepareCopy();
      else this.prepareNativeCopy();
    });
    this.addTrackedListener(this.element, "copy", ((event: ClipboardEvent) => {
      const text = this.terminal.getSelection();
      if (text && event.clipboardData) {
        event.preventDefault();
        event.stopPropagation();
        event.clipboardData.setData("text/plain", text);
        if (this.terminal.textarea && !this.composing) this.terminal.textarea.value = "";
        this.copyStaged = false;
        this.positionInput();
      }
    }) as EventListener);
    this.addTrackedListener(
      this.element,
      "keydown",
      ((event: KeyboardEvent) => {
        // Let the browser handle candidate selection. In particular, the Enter
        // accepting a candidate must not also execute the shell command.
        if (this.composing || event.isComposing || event.keyCode === 229) {
          event.stopPropagation();
          return;
        }
        if (
          this.copyStaged &&
          !(
            (event.ctrlKey || event.metaKey) &&
            event.key.toLowerCase() === "c"
          ) &&
          this.terminal.textarea
        ) {
          this.terminal.textarea.value = "";
          this.copyStaged = false;
        }
      }) as EventListener,
      { capture: true },
    );

    // Start periodic resource cleanup
    this.startResourceCleanup();

    // A browser tab/iframe hands off its viewer instead of fighting the
    // server's single-connection guard. No PTY or server layout is recreated.
    const viewerURL = new URL(this.wsUrl, location.href);
    const key = JSON.stringify([viewerURL.pathname, ...['host', 'session', 'block'].map(k => viewerURL.searchParams.get(k) || '')]);
    this.viewer = new TerminalViewer(key, () => {
      if (this.resumeButton) {
        this.resumeButton.disabled = true;
        this.resumeButton.textContent = 'Connecting…';
      }
      this.reconnectAttempts = 0; this.connect();
    }, () => this.pauseViewer());
    // Connect WebSocket
    this.connect();

    const restorePresentation = () => {
      if (document.hidden) return;
      this.fit();
      this.terminal.refresh();
      // Repaint locally. Returning to a tab at the same size must not signal
      // the running application or disturb its input.
      if (!this.ready) this.connect();
      if (this.autofocus || this.element.contains(document.activeElement)) this.focus();
    };

    this.addTrackedListener(document, "visibilitychange", () => {
      if (document.hidden) {
        this.stopHeartbeatWatchdog();
        this.cancelReconnect();
      } else {
        if (this.ready) {
          this.checkHeartbeat();
          if (this.ready) this.startHeartbeatWatchdog();
        }
        restorePresentation();
      }
    });
    this.addTrackedListener(window, "focus", restorePresentation);
    // Safari can restore tabs via bfcache without a focus event.
    this.addTrackedListener(window, "pageshow", restorePresentation);
  }

  private setupTouchSelection(): void {
    const canvas = this.element.querySelector("canvas");
    if (!canvas) return;

    const dispatchMouse = (
      type: "mousedown" | "mousemove" | "mouseup",
      touch: Touch,
    ) => {
      const rect = canvas.getBoundingClientRect();
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: touch.clientX,
        clientY: touch.clientY,
        button: 0,
        buttons: type === "mouseup" ? 0 : 1,
      });
      canvas.dispatchEvent(event);
    };

    this.addTrackedListener(
      canvas,
      "touchstart",
      ((e: TouchEvent) => {
        if (e.touches.length !== 1) return;
        dispatchMouse("mousedown", e.touches[0]);
        e.preventDefault();
      }) as EventListener,
      { passive: false },
    );

    this.addTrackedListener(
      canvas,
      "touchmove",
      ((e: TouchEvent) => {
        if (e.touches.length !== 1) return;
        dispatchMouse("mousemove", e.touches[0]);
        e.preventDefault();
      }) as EventListener,
      { passive: false },
    );

    this.addTrackedListener(
      canvas,
      "touchend",
      ((e: TouchEvent) => {
        const touch = e.changedTouches[0];
        if (!touch) return;
        dispatchMouse("mouseup", touch);
        e.preventDefault();
      }) as EventListener,
      { passive: false },
    );
  }

  /** Wait for fonts to be loaded */
  private async waitForFonts(): Promise<void> {
    if (!("fonts" in document)) {
      return;
    }
    try {
      await document.fonts.ready;
    } catch {
      // Ignore font loading errors
    }
  }

  /**
   * Custom fit method that doesn't reserve space for scrollbar.
   * The FitAddon subtracts 15px for a scrollbar, but ghostty-web
   * uses canvas rendering without a visible scrollbar.
   */
  private fit(): void {
    // Try to get metrics from renderer (private but accessible at runtime)
    const termAny = this.terminal as unknown as Record<string, unknown>;
    const renderer = termAny.renderer as
      | { getMetrics?: () => { width: number; height: number } }
      | undefined;

    let cellWidth: number;
    let cellHeight: number;

    if (renderer?.getMetrics) {
      const metrics = renderer.getMetrics();
      if (metrics && metrics.width > 0 && metrics.height > 0) {
        cellWidth = metrics.width;
        cellHeight = metrics.height;
      } else {
        // Fall back to measuring
        const dims = this.measureCellSize();
        if (!dims) {
          this.fitAddon.fit();
          return;
        }
        cellWidth = dims.width;
        cellHeight = dims.height;
      }
    } else {
      // Fall back to measuring
      const dims = this.measureCellSize();
      if (!dims) {
        this.fitAddon.fit();
        return;
      }
      cellWidth = dims.width;
      cellHeight = dims.height;
    }

    const style = window.getComputedStyle(this.element);
    const paddingTop = parseInt(style.paddingTop) || 0;
    const paddingBottom = parseInt(style.paddingBottom) || 0;
    const paddingLeft = parseInt(style.paddingLeft) || 0;
    const paddingRight = parseInt(style.paddingRight) || 0;

    const availableWidth =
      this.element.clientWidth - paddingLeft - paddingRight;
    const availableHeight =
      this.element.clientHeight - paddingTop - paddingBottom;

    if (availableWidth <= 0 || availableHeight <= 0) {
      return;
    }

    const cols = Math.max(2, Math.floor(availableWidth / cellWidth));
    const rows = Math.max(1, Math.floor(availableHeight / cellHeight));

    if (cols !== this.terminal.cols || rows !== this.terminal.rows) {
      this.terminal.resize(cols, rows);
    }
  }

  /** Measure cell size by creating a test character */
  private measureCellSize(): { width: number; height: number } | null {
    const testElement = document.createElement("span");
    testElement.style.visibility = "hidden";
    testElement.style.position = "absolute";
    testElement.style.fontFamily = this.fontFamily;
    testElement.style.fontSize = `${this.fontSize}px`;
    testElement.style.lineHeight = "normal";
    testElement.textContent = "W";

    document.body.appendChild(testElement);
    const width = testElement.offsetWidth;
    const height = testElement.offsetHeight;
    document.body.removeChild(testElement);

    if (width > 0 && height > 0) {
      return { width, height };
    }
    return null;
  }

  /** Setup resize observer for container */
  private setupResizeObserver(): void {
    this.resizeObserver = new ResizeObserver(() => {
      // Keep terminal dimensions following live pane drags, at most 20 times per second.
      if (this.resizeTimer !== undefined) return;
      this.resizeTimer = window.setTimeout(() => {
        this.resizeTimer = undefined;
        this.fit();
      }, 50);
    });
    this.resizeObserver.observe(this.element);
  }

  private resizeTimer: number | undefined;

  /** Validate terminal dimensions */
  private isValidSize(cols: number, rows: number): boolean {
    return cols >= 2 && cols <= 500 && rows >= 1 && rows <= 500;
  }

  private canConnect(): boolean {
    return this.workspaceAvailable && !document.hidden && !this.disposed && !this.exited && !this.viewerMoved &&
      (!this.viewer || this.viewer.active);
  }

  /** Connect only after the previous transport's parser callbacks finish. */
  connect(takeover = false): void {
    if (!this.canConnect() || this.socket || this.connectPending) return;
    this.takingOver = takeover;
    if (takeover) this.updateViewerAction();
    this.cancelReconnect();
    this.connectPending = true;
    const epoch = this.streamEpoch;
    this.terminal.write("", () => {
      if (epoch !== this.streamEpoch) return;
      this.connectPending = false;
      if (this.canConnect() && !this.socket) this.openSocket(takeover);
      else if (takeover) {
        this.takingOver = false;
        this.updateViewerAction();
      }
    });
  }

  private openSocket(takeover: boolean): void {
    const gen = ++this.socketGeneration;
    const url = new URL(this.wsUrl, window.location.href);
    if (this.streamOffset !== undefined) url.searchParams.set("offset", String(this.streamOffset));
    if (takeover) url.searchParams.set("takeover", "1");
    const socket = this.socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    this.lastMessageAt = Date.now();
    this.lastPongAt = 0;
    this.readyTimer = window.setTimeout(() => {
      if (this.socket === socket && !this.ready) this.dropSocket(socket);
    }, 25000);
    socket.addEventListener("close", event => this.dropSocket(socket, event.code === 4001));
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket || gen !== this.socketGeneration) return;
      this.handleMessage(event.data, gen);
    });
  }

  private clearReadyDeadline(): void {
    window.clearTimeout(this.readyTimer);
    this.readyTimer = undefined;
  }

  private dropSocket(socket: WebSocket, moved = false): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.viewerMoved = moved;
    this.takingOver = false;
    this.ready = false;
    this.pendingStdin = "";
    window.clearTimeout(this.pendingStdinTimer);
    this.pendingStdinTimer = undefined;
    this.messageQueue.length = 0;
    this.clearReadyDeadline();
    this.stopHeartbeatWatchdog();
    socket.close();
    this.element.classList.remove("-connected");
    if (!this.exited) {
      this.element.classList.add("-disconnected");
      this.updateViewerAction();
      this.scheduleReconnect();
    }
  }

  setWorkspaceAvailable(available: boolean): void {
    if (this.workspaceAvailable === available) return;
    this.workspaceAvailable = available;
    if (!available) {
      this.cancelReconnect();
      this.pendingStdin = "";
      window.clearTimeout(this.pendingStdinTimer);
      this.pendingStdinTimer = undefined;
      this.messageQueue.length = 0;
    } else if (this.ready) this.sendSize();
    else this.connect();
    this.updateViewerAction();
  }

  setViewerBusy(busy: boolean, browser: boolean): void {
    if (this.element.classList.contains("-viewer-busy") !== busy)
      this.element.classList.toggle("-viewer-busy", busy);
    if (this.browserViewer !== browser) {
      this.browserViewer = browser;
      this.updateViewerAction();
    }
  }

  private pauseViewer(): void {
    this.flushStdin();
    this.ready = false;
    this.messageQueue.length = 0;
    this.cancelReconnect(); this.clearReadyDeadline(); this.stopHeartbeatWatchdog();
    const socket = this.socket; this.socket = null; socket?.close();
    this.element.classList.remove('-connected', '-disconnected');
    this.element.classList.add('-paused');
    this.takingOver = false;
    this.updateViewerAction();
  }

  private updateViewerAction(): void {
    const localPause = !this.viewer?.active && this.element.classList.contains('-paused');
    const remotePause = this.viewer?.active && this.element.classList.contains('-disconnected') &&
      (this.browserViewer || this.viewerMoved);
    if ((!localPause && !remotePause) || this.exited) {
      this.resumeButton?.remove(); this.resumeButton = undefined;
      return;
    }
    if (!this.resumeButton) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'terminal-resume';
      // Register directly: the button is frequently remounted and has the
      // same lifetime as its listener, not the terminal's listener registry.
      button.addEventListener('click', () => {
        if (!this.workspaceAvailable || this.ready || this.takingOver) return;
        if (!this.viewer?.active) {
          this.viewerMoved = false;
          this.viewer?.resume();
        } else {
          if (this.connectPending) return;
          const takeover = this.browserViewer;
          if (this.socket) this.dropSocket(this.socket);
          this.viewerMoved = false;
          this.connect(takeover);
        }
        this.focus();
      });
      this.element.append(button); this.resumeButton = button;
    }
    const remoteLabel = this.takingOver ? 'Connecting…' : this.browserViewer ? 'Take over here' : 'Reconnect here';
    const text = localPause ? 'Active in another tab · Resume here' : remoteLabel;
    if (this.resumeButton.textContent !== text) this.resumeButton.textContent = text;
    const label = localPause ? 'Resume terminal in this tab' : remoteLabel;
    if (this.resumeButton.getAttribute('aria-label') !== label) this.resumeButton.setAttribute('aria-label', label);
    const disabled = !this.workspaceAvailable || this.takingOver;
    if (this.resumeButton.disabled !== disabled) this.resumeButton.disabled = disabled;
  }

  /** History and live bytes share the same cursor. Only live output may generate input. */
  private handleMessage(data: string | ArrayBuffer, generation: number): void {
    this.lastMessageAt = Date.now();
    if (data instanceof ArrayBuffer) {
      if (this.streamOffset === undefined) return;
      const bytes = new Uint8Array(data);
      const epoch = this.streamEpoch;
      try {
        this.terminal.write(bytes, () => {
          if (
            epoch === this.streamEpoch &&
            generation === this.socketGeneration &&
            this.streamOffset !== undefined
          )
            this.streamOffset += bytes.byteLength;
        });
      } catch {
        this.failStream();
      }
      return;
    }

    const [kind, payload] = JSON.parse(data) as [string, unknown];
    switch (kind) {
      case "stream": {
        const stream = payload as { offset: number; reset: boolean; alternate_screen?: boolean; mouse_modes?: number[] };
        this.streamEpoch++;
        this.ready = false;
        if (stream.reset && this.streamOffset !== undefined)
          this.terminal.reset();
        this.streamOffset = stream.offset;
        // Seed the alternate buffer and mouse reporting before truncated
        // replay. Don't count these synthetic bytes or interrupt a partial
        // sequence between retained and live bytes.
        if (stream.reset) {
          const modes = [...(stream.mouse_modes ?? [])];
          if (stream.alternate_screen) modes.unshift(1049);
          if (modes.length) this.terminal.write(`\x1b[?${modes.join(";")}h`);
        }
        break;
      }
      case "ready": {
        const epoch = this.streamEpoch;
        this.terminal.write("", () => {
          if (
            this.disposed ||
            epoch !== this.streamEpoch ||
            generation !== this.socketGeneration ||
            this.socket?.readyState !== WebSocket.OPEN
          )
            return;
          this.clearReadyDeadline();
          this.fit();
          this.ready = true;
          this.takingOver = false;
          this.reconnectAttempts = 0;
          this.element.classList.add("-connected");
          this.element.classList.remove("-disconnected", "-paused");
          this.resumeButton?.remove(); this.resumeButton = undefined;
          if (!document.hidden) this.startHeartbeatWatchdog();
          this.sendTheme();
          this.sendSize();
          if (!document.hidden) this.terminal.refresh();
          if (this.autofocus) this.focus();
        });
        break;
      }
      case "pong":
        this.lastPongAt = Date.now();
        break;
      case "exit":
        this.ready = false;
        this.exited = true;
        this.updateViewerAction();
        this.clearReadyDeadline();
        this.cancelReconnect();
        this.element.classList.add("-exited");
        break;
    }
  }

  private failStream(): void {
    if (this.disposed) return;
    this.ready = false;
    this.connectPending = false;
    this.takingOver = false;
    this.streamEpoch++;
    this.streamOffset = undefined;
    this.pendingStdin = "";
    this.terminal.reset();
    if (this.socket) this.dropSocket(this.socket);
    else this.scheduleReconnect();
  }

  private cursorAnchor(): { left: number; top: number; height: number } {
    const renderer = this.terminal.renderer;
    const canvas = renderer?.getCanvas();
    const rect = (canvas ?? this.element).getBoundingClientRect();
    const metrics = renderer?.getMetrics() ?? { width: 1, height: 16 };
    const cursor = this.terminal.getVisualCursor();
    return {
      left: rect.left + cursor.x * metrics.width,
      top: rect.top + cursor.y * metrics.height,
      height: metrics.height,
    };
  }

  private positionInput(): void {
    if (this.mobilePositionFrame !== undefined) return;
    this.mobilePositionFrame = requestAnimationFrame(() => {
      this.mobilePositionFrame = undefined;
      if (!this.disposed) this.updateInputPosition();
    });
  }

  private updateInputPosition(): void {
    if (this.mobileKeyboard) { this.mobileKeyboard.updatePosition(); return; }
    const input = this.terminal.textarea;
    if (!input || this.composing || this.disposed) return;
    const anchor = this.cursorAnchor();
    const rect = this.element.getBoundingClientRect();
    // The textarea is positioned in the same coordinate system as its canvas,
    // including inside an iframe or a split. No viewport-fixed fake input.
    input.style.position = "absolute";
    input.style.width = "1px";
    input.style.zIndex = "0";
    input.style.pointerEvents = "none";
    input.style.left = `${Math.max(0, Math.min(rect.width - 2, anchor.left - rect.left))}px`;
    input.style.top = `${Math.max(0, Math.min(rect.height - anchor.height, anchor.top - rect.top))}px`;
    input.style.height = `${anchor.height}px`;
    input.style.lineHeight = `${anchor.height}px`;
  }

  private prepareNativeCopy(): void {
    const text = this.terminal.getSelection();
    const input = this.terminal.textarea;
    if (!text || !input) return;
    input.value = text;
    this.copyStaged = true;
    input.focus({ preventScroll: true });
    input.select();
  }

  search(
    text: string,
    older?: boolean,
    onResults?: (result: SearchResults) => void,
    options:SearchOptions={},
  ): boolean {
    if (this.disposed) return false;
    this.searchListener = onResults;
    return older === undefined
      ? this.searchAddon.refresh(text,options)
      : older
        ? this.searchAddon.findNext(text,options)
        : this.searchAddon.findPrevious(text,options);
  }

  async uploadFile(file:File):Promise<void> {
    if(!this.uploadHandler)throw new Error('Uploads are not configured.');
    if(file.size>16*1024*1024)throw new Error('File exceeds 16 MiB.');
    const path=await this.uploadHandler(file);
    if(!this.disposed && this.ready)this.terminal.paste("'"+path.replaceAll("'","'\\''")+"' ");
  }
  private uploadFiles(files:File[]):void {
    if(files.length>8){this.element.dispatchEvent(new CustomEvent('upload-error',{detail:'Paste at most eight files.',bubbles:true}));return;}
    void (async()=>{for(const file of files)await this.uploadFile(file)})().catch(error=>this.element.dispatchEvent(new CustomEvent('upload-error',{detail:String(error),bubbles:true})));
  }

  navigatePrompt(older=true):boolean {return !this.disposed&&this.terminal.scrollToPrompt(older);}

  clearSearch(): void {
    this.searchListener = undefined;
    if (!this.disposed) this.searchAddon.clearDecorations();
  }

  private sendSize(): void {
    const { cols, rows } = this.terminal;
    if (this.isValidSize(cols, rows)) this.send(["resize", {
      width: cols, height: rows, cell_width: Math.round(this.terminal.renderer?.charWidth ?? 0),
      cell_height: Math.round(this.terminal.renderer?.charHeight ?? 0),
    }]);
  }

  private checkHeartbeat(): void {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return;
    if (Date.now() - Math.max(this.lastMessageAt, this.lastPongAt) > this.stallTimeoutMs) {
      this.dropSocket(this.socket);
      return;
    }
    this.send(["ping", String(Date.now())]);
  }

  private startHeartbeatWatchdog(): void {
    this.stopHeartbeatWatchdog();
    this.heartbeatTimer = window.setInterval(() => this.checkHeartbeat(), this.heartbeatIntervalMs);
  }

  private stopHeartbeatWatchdog(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  /** Start periodic resource cleanup to prevent memory leaks */
  private startResourceCleanup(): void {
    this.cleanupTimer = window.setInterval(() => {
      this.trimMessageQueue();
    }, RESOURCE_CLEANUP_INTERVAL_MS);
  }

  /** Stop periodic resource cleanup */
  private stopResourceCleanup(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  /** Drop oldest messages when the queue exceeds the cap */
  private trimMessageQueue(): void {
    if (this.messageQueue.length > MAX_MESSAGE_QUEUE_SIZE) {
      const dropped = this.messageQueue.length - MAX_MESSAGE_QUEUE_SIZE;
      this.messageQueue = this.messageQueue.slice(-MAX_MESSAGE_QUEUE_SIZE);
      console.warn(`[webterm] Trimmed ${dropped} stale messages from queue`);
    }
  }

  /** Queue stdin data for batched sending */
  private sendStdin(data: string): void {
    if (!this.workspaceAvailable || !data || !this.ready || this.socket?.readyState !== WebSocket.OPEN) {
      return;
    }

    this.pendingStdin += data;

    // Flush immediately for large payloads (e.g. paste) to avoid excessive buffering.
    if (this.pendingStdin.length >= STDIN_BATCH_MAX_CHARS) {
      this.flushStdin();
      return;
    }

    if (this.pendingStdinTimer) {
      return;
    }

    this.pendingStdinTimer = window.setTimeout(() => {
      this.pendingStdinTimer = undefined;
      this.flushStdin();
    }, STDIN_BATCH_DELAY_MS);
  }

  private flushStdin(): void {
    if (this.pendingStdinTimer) {
      clearTimeout(this.pendingStdinTimer);
      this.pendingStdinTimer = undefined;
    }
    if (this.socket?.readyState !== WebSocket.OPEN) {
      this.pendingStdin = "";
    }
    if (!this.pendingStdin) {
      return;
    }
    const chunk = this.pendingStdin;
    this.pendingStdin = "";
    // Bound JSON messages below the server's 64 KiB read limit, including
    // worst-case escaping, without splitting UTF-16 surrogate pairs.
    for (let start = 0; start < chunk.length; ) {
      let end = Math.min(start + STDIN_BATCH_MAX_CHARS, chunk.length);
      const last = chunk.charCodeAt(end - 1);
      if (end < chunk.length && last >= 0xd800 && last <= 0xdbff) end--;
      this.send(["stdin", chunk.slice(start, end)]);
      start = end;
    }
  }

  /** Send message to server with queueing support */
  private send(message: [string, unknown]): void {
    if (!this.ready || (!this.workspaceAvailable && message[0] !== "ping")) return;
    // Preserve ordering: flush any pending stdin before non-stdin messages (resize/ping/etc).
    if (message[0] !== "stdin" && this.pendingStdin) {
      this.flushStdin();
    }

    if (this.messageQueue.length >= MAX_MESSAGE_QUEUE_SIZE) {
      this.messageQueue = this.messageQueue.slice(
        -Math.floor(MAX_MESSAGE_QUEUE_SIZE / 2),
      );
      console.warn("[webterm] Message queue overflow; trimmed old messages");
    }
    this.messageQueue.push(message);
    this.processMessageQueue();
  }

  /** Process queued messages when WebSocket is ready */
  private processMessageQueue(): void {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return;
    }

    while (this.messageQueue.length > 0) {
      const message = this.messageQueue.shift();
      try {
        if (message) {
          this.socket.send(JSON.stringify(message));
        }
      } catch (e) {
        console.error("Failed to send terminal message:", e);
        if (message && message[0] !== "stdin") {
          this.messageQueue.unshift(message);
        }
        break;
      }
    }
  }

  private cancelReconnect(): void {
    window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  /** A stale viewer can hold the pane for 45s. Keep trying while the active
   * document is eligible, with a single timer and a capped delay. */
  private scheduleReconnect(): void {
    if (!this.canConnect() || this.reconnectTimer !== undefined) return;
    const attempt = this.reconnectAttempts++;
    const cap = 1000 * 2 ** Math.min(attempt, 3);
    const delay = attempt === 0 ? cap : Math.round(cap * (0.75 + Math.random() * 0.25));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  /** Clean up resources */
  dispose(): void {
    this.viewer?.dispose(); this.resumeButton?.remove();
    this.disposed = true;
    this.streamEpoch++;
    this.searchListener = undefined;
    if (this.mobilePositionFrame !== undefined)
      cancelAnimationFrame(this.mobilePositionFrame);
    this.socketGeneration++;
    this.cancelReconnect();
    this.clearReadyDeadline();
    this.stopResourceCleanup();
    this.stopHeartbeatWatchdog();
    if (this.pendingStdinTimer) {
      clearTimeout(this.pendingStdinTimer);
      this.pendingStdinTimer = undefined;
    }
    this.pendingStdin = "";
    if (this.resizeTimer !== undefined) {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = undefined;
    }
    this.socket?.close();
    this.socket = null;
    this.messageQueue.length = 0;
    // Remove all tracked event listeners
    for (const { target, type, handler, options } of this.boundHandlers) {
      target.removeEventListener(type, handler, options);
    }
    this.boundHandlers.length = 0;
    // Disconnect resize observer
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.mobileKeyboard?.dispose();
    this.mobileKeyboard = undefined;
    this.fitAddon.dispose();
    this.terminal.dispose();
  }

  /** The workspace controls which pane's cursor blinks, independently of DOM focus. */
  setCursorBlink(enabled: boolean): void {
    if (!this.disposed && this.terminal.options.cursorBlink !== enabled) {
      this.terminal.options.cursorBlink = enabled;
    }
  }

  /** Restore focus after workspace navigation or a dialog closes. */
  focus(activate = false): void {
    if (this.disposed) return;
    if (this.mobileKeyboard) this.mobileKeyboard.focus();
    else {
      this.updateInputPosition();
      this.terminal.textarea?.focus({ preventScroll: true });
    }
    if (activate && this.workspaceAvailable) this.viewer?.resume();
  }

  /** Set terminal theme dynamically (accesses private renderer) */
  setTheme(theme: ITheme): void {
    // Use the Terminal's options proxy so handleOptionChange fires,
    // which updates the renderer theme AND triggers a re-render.
    (this.terminal as unknown as { options: { theme: ITheme } }).options.theme = theme;
    this.browserTheme = theme;
    this.sendTheme();
  }

  private sendTheme(): void {
    const theme = this.browserTheme;
    if (!theme || !this.ready) return;
    const palette = [theme.black, theme.red, theme.green, theme.yellow, theme.blue, theme.magenta,
      theme.cyan, theme.white, theme.brightBlack, theme.brightRed, theme.brightGreen,
      theme.brightYellow, theme.brightBlue, theme.brightMagenta, theme.brightCyan, theme.brightWhite];
    if (!theme.foreground || !theme.background || palette.some(color => !color)) return;
    this.send(["theme", { foreground: theme.foreground, background: theme.background, palette }]);
  }

  /** Get a named theme from the built-in themes */
  static getTheme(name: string): ITheme | undefined {
    return THEMES[name.toLowerCase()];
  }
}

// Store instances for potential external access
const instances: Map<HTMLElement, WebTerminal> = new Map();

// Periodically sweep stale terminal instances whose containers were removed from the DOM
setInterval(() => {
  for (const [el, terminal] of instances) {
    if (!el.isConnected) {
      terminal.dispose();
      instances.delete(el);
      console.log("[webterm] Cleaned up stale terminal instance");
    }
  }
}, RESOURCE_CLEANUP_INTERVAL_MS);

/** Initialize all terminal containers on page load */
async function initTerminals(): Promise<void> {
  const containers = document.querySelectorAll<HTMLElement>(".webterm-terminal");

  for (const el of containers) {
    const wsUrl = el.dataset.sessionWebsocketUrl;
    if (!wsUrl) {
      console.error("[webterm] Missing data-session-websocket-url on terminal container");
      continue;
    }

    const config = parseConfig(el);
    try {
      const terminal = await WebTerminal.create(el, wsUrl, config);
      instances.set(el, terminal);
    } catch (e) {
      console.error("[webterm] Failed to create terminal:", e);
    }
  }
}

// Auto-initialize on DOM ready
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => initTerminals());
} else {
  initTerminals();
}

// Export for potential external use
export { WebTerminal, initTerminals, instances, THEMES };
