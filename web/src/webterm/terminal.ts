/**
 * ghostty-web terminal client for webterm.
 *
 * Streams PTY bytes using the workspace WebSocket protocol:
 * - Client → Server: ["stdin", data], ["resize", {width, height}], ["ping", data]
 * - Server → Client: stream metadata, replay, ready, live bytes, pong and exit
 */

import {
  bindMobileKeyboard,
  isMobileDevice,
  shouldUploadClipboard,
  type KeyboardBinding,
} from "./mobile-keyboard";
import {
  Terminal,
  FitAddon,
  Ghostty,
  SearchAddon,
  type SearchResults,
  type SearchOptions,
  type ITerminalOptions,
  type ITheme,
} from "ghostty-web";
import {
  DEFAULT_DARK_THEME,
  TERMINAL_THEMES,
  getWorkspaceTheme,
} from "../themes";
import { TerminalViewer } from "../viewer";

/** Maximum queued messages before oldest are dropped */
const MAX_MESSAGE_QUEUE_SIZE = 1000;
/** How often to run periodic resource cleanup (ms) */
const RESOURCE_CLEANUP_INTERVAL_MS = 30_000;
/** Batch stdin writes to reduce per-keystroke overhead and avoid WS/PTY backlogs */
const STDIN_BATCH_DELAY_MS = 10;
/** Flush stdin batch when it gets large (e.g. paste) */
const STDIN_BATCH_MAX_CHARS = 8192;
/** Bound OSC 52 base64 payload buffered per clipboard write (~192 KiB decoded UTF-8). */
const MAX_OSC52_BASE64_BYTES = 262_144;
/** Keep ghostty-web's 8 MiB WriteQueue below its RangeError ceiling. */
const PARSER_IN_FLIGHT_LIMIT = 4 * 1024 * 1024;
/** Hard client staging ceiling for bursty multi-image streams or snapshots. */
const PARSER_STAGED_LIMIT = 128 * 1024 * 1024;
/** Desktop Kitty storage matches server VT (96 MiB > Pi's 64 MiB offscreen cache + active viewport). */
const DESKTOP_KITTY_STORAGE_LIMIT = 96 * 1024 * 1024;
const MOBILE_KITTY_STORAGE_LIMIT = 32 * 1024 * 1024;
const vtTextEncoder = new TextEncoder();

interface StagedWrite {
  data: string | Uint8Array;
  weight: number;
  callback?: () => void;
}
const MODIFIER_ONLY_KEYS = new Set([
  "Control",
  "Shift",
  "Meta",
  "Alt",
  "AltGraph",
  "CapsLock",
]);

/** Shared Ghostty WASM load, including concurrent pane mounts. */
let sharedGhostty: Promise<Ghostty> | null = null;
let sharedFontWarmup: Promise<unknown> | null = null;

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

const THEMES: Readonly<Record<string, ITheme>> = TERMINAL_THEMES;

/** Configuration options passed via data attributes or window config */
interface TerminalConfig {
  renderer?: ITerminalOptions["renderer"];
  bidi?: boolean;
  canUpload?: () => boolean;
  uploadFile?: (file: File) => Promise<string>;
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
        const resolved = getComputedStyle(document.documentElement)
          .getPropertyValue(varName)
          .trim();
        if (resolved) {
          fontFamily = resolved;
        } else {
          console.warn(
            `[webterm] CSS variable ${varName} not found, using default font`,
          );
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
    const resolved = getWorkspaceTheme(element.dataset.theme);
    if (resolved) {
      config.theme = resolved.terminal;
    } else {
      console.warn(`[webterm] Unsupported theme "${element.dataset.theme}"`);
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
    const basePath = scriptSrc.substring(0, scriptSrc.lastIndexOf("/") + 1);
    return basePath + "ghostty-vt.wasm";
  }
  // Fallback to common static paths
  return new URL("static/js/ghostty-vt.wasm", document.baseURI).href;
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
  private canUploadHandler?: () => boolean;
  private uploadHandler?: (file: File) => Promise<string>;
  private searchListener?: (result: SearchResults) => void;
  private mobilePositionFrame?: number;
  private composing = false;
  private copyStaged = false;
  private copyStagedText = "";
  private internalCopyInFlight = false;
  private mouseTrackingDrag = false;
  private liveStream = false;
  private osc52State = 0;
  private osc52TargetBytes = 0;
  private osc52Buffer: number[] = [];
  private viewer?: TerminalViewer;
  private resumeButton?: HTMLButtonElement;
  private browserViewer = false;
  private viewerMoved = false;
  private takingOver = false;
  private retriedTakeoverAuth = false;
  private ready = false;
  private replaying = false;
  private parked = false;
  private pendingFontsLoaded = false;
  private desiredCursorBlink?: boolean;
  private browserTheme?: ITheme;
  private exited = false;
  private inFlightWriteBytes = 0;
  private stagedWriteBytes = 0;
  private stagedWrites: StagedWrite[] = [];
  private stagedWriteHead = 0;
  private writeResetEpoch = 0;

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
    // Build terminal options and warm the embedded font alongside WASM init so
    // the initial mount measures the same cell grid as later tab remounts.
    const themeToUse = config.theme ?? TERMINAL_THEMES[DEFAULT_DARK_THEME];
    const fontFamily = config.fontFamily?.trim() || DEFAULT_FONT_FAMILY;
    const fontSize = config.fontSize ?? 16;
    if (!sharedFontWarmup) {
      sharedFontWarmup =
        "fonts" in document
          ? Promise.race([
              document.fonts
                .load(`${fontSize}px ${fontFamily}`)
                .then(() => document.fonts.ready)
                .catch(() => undefined),
              new Promise((resolve) => setTimeout(resolve, 300)),
            ])
          : Promise.resolve();
    }
    const [ghostty] = await Promise.all([getSharedGhostty(), sharedFontWarmup]);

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
      // Keep copy on the browser's trusted copy event. Direct Clipboard API
      // writes lose activation in Safari and while a TUI keeps repainting.
      copyMode: "native",
      copyOnSelect: false,
    };

    const terminal = new Terminal(options);
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);

    // Open terminal (initializes rendering - WASM already loaded)
    // openAsync calls focus() internally, including a delayed second focus in
    // the pinned fork. Suppress that container focus before it can steal focus
    // from a pane selected by the workspace (or from a host/search dialog).
    terminal.focus = () => {
      if (config.autofocus ?? true)
        terminal.textarea?.focus({ preventScroll: true });
    };
    container.classList.add("-replaying");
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
    instance.canUploadHandler = config.canUpload;
    instance.uploadHandler = config.uploadFile;
    instance.initialize();
    return instance;
  }

  /** Initialize event handlers and connect */
  private initialize(): void {
    this.replaying = true;
    this.element.classList.add("-replaying");
    this.applyKittyStorageLimit();
    this.terminal.suspend();

    // Fit immediately when mounted into an already laid-out pane so initial
    // replay parses at the real grid size rather than the 80×24 default.
    this.fit();

    // Wait for fonts to load before fitting to ensure correct measurements
    //
    // FONT INITIALIZATION (ghostty-web):
    // The font stack is set in two places:
    // 1. At Terminal construction time via ITerminalOptions.fontFamily
    // 2. After web fonts load via terminal.loadFonts()
    //    - Re-measures font metrics and triggers a full re-render
    void this.waitForFonts().then(() => {
      if (this.disposed) return;
      if (this.replaying) {
        this.pendingFontsLoaded = true;
        return;
      }
      this.applyLoadedFonts();
      this.fit();
    });

    // Setup resize observer (we use our own fit method, not FitAddon's)
    this.setupResizeObserver();

    // Handle window resize (some browsers don't trigger ResizeObserver on window resize)
    this.addTrackedListener(window, "resize", () => {
      if (!this.replaying) this.fit();
    });

    this.terminal.loadAddon(this.searchAddon);
    this.searchAddon.onDidChangeResults((result) =>
      this.searchListener?.(result),
    );
    this.terminal.onWriteError(() => this.failStream());
    this.terminal.onWriteParsed(() => {
      if (!this.replaying) this.positionInput();
    });
    this.terminal.onScroll(() => this.positionInput());
    this.terminal.onSelectionChange(() => {
      const text = this.terminal.getSelection();
      if (text) {
        this.copyStagedText = text;
        this.mobileKeyboard?.stageCopy(text);
        this.writeClipboard(text);
      }
    });

    // Handle terminal input
    this.terminal.onData((data) => {
      if (!this.ready) return;
      this.sendStdin(data);
    });

    // Handle resize
    this.terminal.onResize((size) => {
      if (this.isValidSize(size.cols, size.rows)) {
        this.lastValidSize = { cols: size.cols, rows: size.rows };
        this.send([
          "resize",
          {
            width: size.cols,
            height: size.rows,
            cell_width: Math.round(this.terminal.renderer?.charWidth ?? 0),
            cell_height: Math.round(this.terminal.renderer?.charHeight ?? 0),
          },
        ]);
        this.positionInput();
      }
    });

    // Setup mobile keyboard support
    if (isMobileDevice())
      this.mobileKeyboard = bindMobileKeyboard(
        this.element,
        (text) => {
          this.terminal.clearSelection();
          this.copyStagedText = "";
          this.sendStdin(text);
        },
        (text) => {
          if (this.ready) this.terminal.paste(text);
        },
        () => this.cursorAnchor(),
        () => this.copyStagedText || this.terminal.getSelection(),
        () => this.terminal.clearSelection(),
        () => this.canUpload(),
        (files) => this.uploadFiles(files),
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
        clipPath: "inset(50%)",
        height: "20px",
        padding: "0",
        margin: "0",
        border: "0",
        outline: "none",
        color: "transparent",
        background: "transparent",
        fontFamily: this.fontFamily,
        fontSize: `${this.fontSize}px`,
        caretColor: "transparent",
        userSelect: "none",
      });
      this.addTrackedListener(input, "focus", () => this.updateInputPosition());
      this.addTrackedListener(input, "compositionstart", () => {
        this.updateInputPosition();
        input.style.clipPath = "none";
        this.composing = true;
        this.copyStaged = false;
        this.copyStagedText = "";
      });
      this.addTrackedListener(input, "compositionupdate", ((
        event: CompositionEvent,
      ) => {
        this.terminal.setPreedit(event.data);
      }) as EventListener);
      this.addTrackedListener(input, "compositionend", () => {
        this.composing = false;
        input.style.clipPath = "inset(50%)";
        this.terminal.clearPreedit();
        this.positionInput();
      });
      this.addTrackedListener(input, "input", () => {
        if (!this.composing) input.value = "";
      });
      this.addTrackedListener(input, "blur", () => {
        if (!this.composing) {
          input.value = "";
          input.style.clipPath = "inset(50%)";
          this.terminal.clearPreedit();
        }
      });
      this.addTrackedListener(this.element, "mousedown", ((
        event: MouseEvent,
      ) => {
        const secondaryMacClick =
          event.ctrlKey && /Mac|iPhone|iPad/.test(navigator.platform);
        if (event.button === 0 && !secondaryMacClick) {
          this.copyStaged = false;
          this.copyStagedText = "";
          if (
            !event.shiftKey &&
            !event.altKey &&
            this.terminal.hasMouseTracking()
          ) {
            this.mouseTrackingDrag = true;
          }
        }
        event.preventDefault();
        this.focus(true);
      }) as EventListener);
      // Forward drag motion when a mouse-tracking gesture (e.g. Pi fullscreen
      // selection auto-scroll) crosses outside the terminal container.
      this.addTrackedListener(document, "mousemove", ((event: MouseEvent) => {
        if (!this.mouseTrackingDrag) return;
        if ((event.buttons & 1) === 0) {
          this.mouseTrackingDrag = false;
          return;
        }
        if (this.element.contains(event.target as Node)) return;
        const canvas = this.terminal.renderer?.getCanvas();
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const clientX = Math.max(
          rect.left,
          Math.min(rect.right - 1, event.clientX),
        );
        const clientY = Math.max(
          rect.top,
          Math.min(rect.bottom - 1, event.clientY),
        );
        this.element.dispatchEvent(
          new MouseEvent("mousemove", {
            bubbles: false,
            cancelable: true,
            clientX,
            clientY,
            button: 0,
            buttons: event.buttons,
            shiftKey: event.shiftKey,
            altKey: event.altKey,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
          }),
        );
      }) as EventListener);
      this.addTrackedListener(document, "mouseup", ((event: MouseEvent) => {
        this.mouseTrackingDrag = false;
        if (
          event.button === 0 &&
          (event.shiftKey || event.altKey) &&
          !this.disposed
        ) {
          const text = this.terminal.getSelection();
          if (text) {
            this.copyStagedText = text;
            this.mobileKeyboard?.stageCopy(text);
            this.writeClipboard(text);
          }
        }
      }) as EventListener);
      this.addTrackedListener(window, "blur", () => {
        this.mouseTrackingDrag = false;
      });
      // SelectionManager temporarily moves the same textarea for native copy.
      // Restore the caret box after its document-level click/copy cleanup.
      this.addTrackedListener(this.element, "click", () =>
        this.positionInput(),
      );
      this.addTrackedListener(document, "scroll", () => this.positionInput(), {
        capture: true,
        passive: true,
      });
      this.updateInputPosition();
    }
    this.setupTouchSelection();
    this.addTrackedListener(
      this.element,
      "paste",
      ((event: ClipboardEvent) => {
        const files = shouldUploadClipboard(
          event.clipboardData,
          this.canUpload(),
        );
        if (files.length) {
          event.preventDefault();
          event.stopImmediatePropagation();
          this.uploadFiles(files);
        }
      }) as EventListener,
      { capture: true },
    );
    this.addTrackedListener(this.element, "dragover", ((event: DragEvent) => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    }) as EventListener);
    this.addTrackedListener(this.element, "drop", ((event: DragEvent) => {
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length) {
        event.preventDefault();
        event.stopPropagation();
        this.uploadFiles(files);
      }
    }) as EventListener);
    this.addTrackedListener(this.element, "contextmenu", () => {
      if (this.mobileKeyboard) this.mobileKeyboard.prepareCopy();
      else this.prepareNativeCopy();
    });
    this.addTrackedListener(this.element, "copy", ((event: ClipboardEvent) => {
      const text = this.copyStagedText || this.terminal.getSelection();
      if (text && event.clipboardData) {
        event.preventDefault();
        event.stopPropagation();
        event.clipboardData.setData("text/plain", text);
        if (this.terminal.textarea && !this.composing)
          this.terminal.textarea.value = "";
        this.copyStaged = false;
        if (!this.internalCopyInFlight) {
          this.copyStagedText = "";
        }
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
        if (MODIFIER_ONLY_KEYS.has(event.key)) {
          return;
        }
        const keyLower = event.key.toLowerCase();
        const copyChord =
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          (event.code === "KeyC" || keyLower === "c");
        if (copyChord) {
          const selected = this.copyStagedText || this.terminal.getSelection();
          if (selected) {
            this.copyStagedText = selected;
            this.prepareNativeCopy();
            // execCommand runs inside this trusted key event and reaches the
            // browser-owned copy handler. Prevent a failed/continuing Ctrl+C
            // only after the copy event succeeded.
            if (document.execCommand("copy")) {
              if (event.ctrlKey && !event.shiftKey && !event.metaKey) {
                this.terminal.clearSelection();
                this.copyStagedText = "";
              } else {
                this.copyStagedText = selected;
              }
              event.preventDefault();
              event.stopImmediatePropagation();
              return;
            }
          }
          if (this.terminal.textarea) this.terminal.textarea.value = "";
          this.copyStaged = false;
          this.copyStagedText = "";
          if (event.metaKey || event.shiftKey) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
          }
          return;
        }
        const pasteChord =
          (event.ctrlKey || event.metaKey) &&
          !event.altKey &&
          (event.code === "KeyV" || keyLower === "v");
        if (pasteChord) {
          if (this.terminal.textarea && !this.composing) {
            this.terminal.textarea.value = "";
            if (
              !this.mobileKeyboard &&
              document.activeElement !== this.terminal.textarea
            ) {
              this.terminal.textarea.focus({ preventScroll: true });
            }
          }
          this.copyStaged = false;
          return;
        }
        if (this.terminal.textarea && !this.composing) {
          this.terminal.textarea.value = "";
        }
        this.copyStaged = false;
        this.copyStagedText = "";
      }) as EventListener,
      { capture: true },
    );

    // Start periodic resource cleanup
    this.startResourceCleanup();

    // A browser tab/iframe hands off its viewer instead of fighting the
    // server's single-connection guard. No PTY or server layout is recreated.
    const viewerURL = new URL(this.wsUrl, location.href);
    const key = JSON.stringify([
      viewerURL.pathname,
      ...["host", "session", "block"].map(
        (k) => viewerURL.searchParams.get(k) || "",
      ),
    ]);
    this.viewer = new TerminalViewer(
      key,
      () => {
        if (this.resumeButton) {
          this.resumeButton.disabled = true;
          this.resumeButton.textContent = "Connecting…";
        }
        this.reconnectAttempts = 0;
        this.connect();
      },
      () => this.pauseViewer(),
    );
    this.terminal.suspend();
    // Connect WebSocket
    this.connect();

    const restore = () => this.restorePresentation();

    this.addTrackedListener(document, "visibilitychange", () => {
      if (document.hidden) {
        this.terminal.suspend();
        this.stopHeartbeatWatchdog();
        this.cancelReconnect();
      } else {
        if (this.ready && this.socket?.readyState === WebSocket.OPEN) {
          // Pings were paused while hidden; reset the client activity baseline
          // before probing so an idle standard shell is never dropped on wake.
          this.lastMessageAt = Date.now();
          this.send(["ping", String(Date.now())]);
          this.startHeartbeatWatchdog();
        }
        restore();
      }
    });
    this.addTrackedListener(window, "focus", restore);
    // Safari can restore tabs via bfcache without a focus event.
    this.addTrackedListener(window, "pageshow", restore);
  }

  isParked(): boolean {
    return this.parked;
  }

  setParked(parked: boolean): void {
    if (this.parked === parked || this.disposed) return;
    this.parked = parked;
    if (parked) {
      this.flushStdin();
      this.ready = false;
      this.liveStream = false;
      this.replaying = false;
      this.connectPending = false;
      this.takingOver = false;
      this.streamEpoch++;
      this.resetOsc52();
      this.messageQueue.length = 0;
      this.cancelReconnect();
      this.clearReadyDeadline();
      this.stopHeartbeatWatchdog();
      const socket = this.socket;
      this.socket = null;
      socket?.close();
      this.element.classList.remove(
        "-connected",
        "-disconnected",
        "-replaying",
      );
      this.terminal.suspend();
    } else {
      this.updateViewerAction();
      if (this.exited) {
        this.repaintCanvasSurface();
      } else {
        this.connect();
      }
    }
  }

  private repaintCanvasSurface(): void {
    if (
      this.disposed ||
      document.hidden ||
      this.parked ||
      this.replaying ||
      (!this.ready && !this.exited)
    )
      return;
    this.fit();
    const termAny = this.terminal as unknown as {
      cols: number;
      rows: number;
      renderer?: {
        device?: unknown;
        resize?: (cols: number, rows: number) => void;
      };
      renderFrame?: (force?: boolean) => void;
    };
    // Browsers can discard a background tab's GPU 2D canvas texture or reset its
    // 2D context transform/textBaseline without changing canvas.width. Re-prime
    // the 2D surface directly on the renderer without signalling a PTY resize.
    if (termAny.renderer && !termAny.renderer.device) {
      termAny.renderer.resize?.(termAny.cols, termAny.rows);
    }
    this.terminal.resume();
    if (typeof termAny.renderFrame === "function") {
      termAny.renderFrame(true);
    } else {
      this.terminal.refresh();
    }
  }

  /** Repaint locally after tab switch, visibility restore or pane unzoom without signalling the PTY. */
  restorePresentation(): void {
    if (this.disposed || document.hidden || this.parked) return;
    this.repaintCanvasSurface();
    if (!this.ready) this.connect();
    if (this.autofocus || this.element.contains(document.activeElement)) {
      this.focus();
    }
    requestAnimationFrame(() => {
      this.repaintCanvasSurface();
    });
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
      Object.defineProperties(event, {
        offsetX: { value: touch.clientX - rect.left },
        offsetY: { value: touch.clientY - rect.top },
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
      { getMetrics?: () => { width: number; height: number } } | undefined;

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

  private applyLoadedFonts(): void {
    if (
      typeof (this.terminal as unknown as { loadFonts?: () => void })
        .loadFonts === "function"
    ) {
      (this.terminal as unknown as { loadFonts: () => void }).loadFonts();
    }
  }

  private finishReplayPresentation(): void {
    this.replaying = false;
    if (this.pendingFontsLoaded) {
      this.pendingFontsLoaded = false;
      this.applyLoadedFonts();
    }
    if (
      this.desiredCursorBlink !== undefined &&
      this.terminal.options.cursorBlink !== this.desiredCursorBlink
    ) {
      this.terminal.options.cursorBlink = this.desiredCursorBlink;
    }
    this.fit();
    this.element.classList.remove("-replaying");
    this.positionInput();
  }

  /** Setup resize observer for container */
  private setupResizeObserver(): void {
    this.resizeObserver = new ResizeObserver(() => {
      if (this.replaying) return;
      // Keep terminal dimensions following live pane drags, at most 20 times per second.
      if (this.resizeTimer !== undefined) return;
      this.resizeTimer = window.setTimeout(() => {
        this.resizeTimer = undefined;
        if (!this.replaying) this.fit();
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
    return (
      this.workspaceAvailable &&
      !document.hidden &&
      !this.parked &&
      !this.disposed &&
      !this.exited &&
      !this.viewerMoved &&
      (!this.viewer || this.viewer.active)
    );
  }

  /** Connect only after the previous transport's parser callbacks finish. */
  connect(takeover = false): void {
    if (!this.canConnect() || this.socket || this.connectPending) return;
    this.takingOver = takeover;
    if (takeover) this.updateViewerAction();
    this.cancelReconnect();
    this.connectPending = true;
    const epoch = this.streamEpoch;
    this.enqueueWrite("", () => {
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
    if (this.streamOffset !== undefined)
      url.searchParams.set("offset", String(this.streamOffset));
    if (takeover) url.searchParams.set("takeover", "1");
    const socket = (this.socket = new WebSocket(url));
    socket.binaryType = "arraybuffer";
    this.lastMessageAt = Date.now();
    this.lastPongAt = 0;
    this.readyTimer = window.setTimeout(() => {
      if (this.socket === socket && !this.ready) this.dropSocket(socket);
    }, 25000);
    socket.addEventListener("close", (event) => {
      const handshakeRejected = takeover && !this.ready && event.code === 1006;
      this.dropSocket(socket, event.code === 4001);
      if (
        handshakeRejected &&
        !this.retriedTakeoverAuth &&
        window.location.protocol === "https:"
      ) {
        this.retriedTakeoverAuth = true;
        const refreshUrl = new URL(this.wsUrl, window.location.href);
        refreshUrl.protocol = "https:";
        refreshUrl.pathname = refreshUrl.pathname.replace(
          /\/api\/terminal$/,
          "/api/sessions",
        );
        refreshUrl.search = "";
        void fetch(refreshUrl.href, {
          headers: { "X-Rexweb-Browser": "1" },
          credentials: "same-origin",
        })
          .then((resp) => {
            if (
              resp.ok &&
              !this.disposed &&
              !this.ready &&
              !this.takingOver &&
              this.canConnect()
            ) {
              if (this.connectPending) {
                this.streamEpoch++;
                this.connectPending = false;
              }
              if (this.socket) this.dropSocket(this.socket);
              this.connect(true);
            }
          })
          .catch(() => undefined);
      }
    });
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
    this.liveStream = false;
    this.replaying = false;
    this.resetOsc52();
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
    this.liveStream = false;
    this.replaying = false;
    this.resetOsc52();
    this.messageQueue.length = 0;
    this.cancelReconnect();
    this.clearReadyDeadline();
    this.stopHeartbeatWatchdog();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.element.classList.remove("-connected", "-disconnected");
    this.element.classList.add("-paused");
    this.takingOver = false;
    this.updateViewerAction();
  }

  private updateViewerAction(): void {
    const localPause =
      !this.viewer?.active && this.element.classList.contains("-paused");
    const remotePause =
      this.viewer?.active &&
      this.element.classList.contains("-disconnected") &&
      (this.browserViewer || this.viewerMoved);
    if ((!localPause && !remotePause) || this.exited) {
      this.resumeButton?.remove();
      this.resumeButton = undefined;
      return;
    }
    if (!this.resumeButton) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "terminal-resume";
      let touchStart: { x: number; y: number } | undefined;
      const activate = () => {
        if (!this.workspaceAvailable || this.ready || this.takingOver) return;
        this.retriedTakeoverAuth = false;
        if (!this.viewer?.active) {
          this.viewerMoved = false;
          this.viewer?.resume();
        } else {
          if (this.connectPending) {
            this.streamEpoch++;
            this.connectPending = false;
          }
          const takeover = this.browserViewer || this.viewerMoved;
          if (this.socket) this.dropSocket(this.socket);
          this.viewerMoved = false;
          this.connect(takeover);
        }
        this.focus();
      };
      // Stop pointer/touch bubbling so parent terminal/mobile-keyboard listeners
      // do not pop open the iPadOS software keyboard and shift layout mid-tap.
      button.addEventListener("pointerdown", (e) => e.stopPropagation());
      button.addEventListener(
        "touchstart",
        (e) => {
          e.stopPropagation();
          const t = e.touches[0];
          touchStart = t ? { x: t.clientX, y: t.clientY } : undefined;
        },
        { passive: true },
      );
      button.addEventListener("touchend", (e) => {
        e.stopPropagation();
        const t = e.changedTouches[0];
        if (
          touchStart &&
          t &&
          Math.hypot(t.clientX - touchStart.x, t.clientY - touchStart.y) > 24
        ) {
          touchStart = undefined;
          return;
        }
        touchStart = undefined;
        e.preventDefault();
        activate();
      });
      button.addEventListener("click", (e) => {
        e.stopPropagation();
        activate();
      });
      this.element.append(button);
      this.resumeButton = button;
    }
    const remoteLabel = this.takingOver
      ? "Connecting…"
      : this.browserViewer
        ? "Take over here"
        : "Reconnect here";
    const text = localPause
      ? "Active in another tab · Resume here"
      : remoteLabel;
    if (this.resumeButton.textContent !== text)
      this.resumeButton.textContent = text;
    const label = localPause ? "Resume terminal in this tab" : remoteLabel;
    if (this.resumeButton.getAttribute("aria-label") !== label)
      this.resumeButton.setAttribute("aria-label", label);
    const disabled = !this.workspaceAvailable || this.takingOver;
    if (this.resumeButton.disabled !== disabled)
      this.resumeButton.disabled = disabled;
  }

  /** History and live bytes share the same cursor. Only live output may generate input. */
  private handleMessage(data: string | ArrayBuffer, generation: number): void {
    this.lastMessageAt = Date.now();
    if (data instanceof ArrayBuffer) {
      if (this.streamOffset === undefined) return;
      const bytes = new Uint8Array(data);
      if (this.liveStream) this.scanOsc52(bytes);
      const epoch = this.streamEpoch;
      this.enqueueWrite(bytes, () => {
        if (
          epoch === this.streamEpoch &&
          generation === this.socketGeneration &&
          this.streamOffset !== undefined
        )
          this.streamOffset += bytes.byteLength;
      });
      return;
    }

    const [kind, payload] = JSON.parse(data) as [string, unknown];
    switch (kind) {
      case "stream": {
        const stream = payload as {
          offset: number;
          reset: boolean;
          cols?: number;
          rows?: number;
          alternate_screen?: boolean;
          mouse_modes?: number[];
          set_modes?: number[];
          reset_modes?: number[];
        };
        this.streamEpoch++;
        this.ready = false;
        this.liveStream = false;
        this.replaying = true;
        if (stream.reset || this.streamOffset === undefined) {
          this.element.classList.add("-replaying");
        }
        this.resetOsc52();
        // Suspend rendering while retained replay chunks parse so historical
        // scrollback never animates past the viewport before ready arrives.
        this.terminal.suspend();
        if (stream.reset) {
          if (
            stream.cols &&
            stream.rows &&
            this.isValidSize(stream.cols, stream.rows)
          ) {
            if (
              stream.cols !== this.terminal.cols ||
              stream.rows !== this.terminal.rows
            ) {
              this.terminal.resize(stream.cols, stream.rows);
            }
          } else {
            this.fit();
          }
          if (this.streamOffset !== undefined) {
            this.resetWriteStaging();
            this.terminal.reset();
            this.applyKittyStorageLimit();
          }
          this.terminal.scrollToBottom();
        }
        this.streamOffset = stream.offset;
        // Seed the alternate buffer and DEC modes before truncated replay.
        // Don't count these synthetic bytes or interrupt a partial sequence
        // between retained and live bytes.
        if (stream.reset) {
          const setModes = [
            ...new Set([
              ...(stream.alternate_screen ? [1049] : []),
              ...(stream.mouse_modes ?? []),
              ...(stream.set_modes ?? []),
            ]),
          ];
          if (setModes.length) {
            this.enqueueWrite(`\x1b[?${setModes.join(";")}h`);
          }
          const resetModes = stream.reset_modes ?? [];
          if (resetModes.length) {
            this.enqueueWrite(`\x1b[?${resetModes.join(";")}l`);
          }
        }
        break;
      }
      case "screen": {
        if (typeof payload === "string" && payload.length > 0) {
          const binary = atob(payload);
          const snapshot = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) {
            snapshot[i] = binary.charCodeAt(i);
          }
          // Clear rows with EL 2 rather than ED 2 so Kitty image uploads and
          // placements from replay stay intact while stale text is wiped.
          let clearRows = "\x1b[?2026l\x1b[0m";
          for (let row = 1; row <= this.terminal.rows; row++) {
            clearRows += `\x1b[${row};1H\x1b[2K`;
          }
          clearRows += "\x1b[H";
          this.enqueueWrite(clearRows);
          this.enqueueWrite(snapshot);
        }
        break;
      }
      case "kitty": {
        if (typeof payload === "string" && payload.length > 0) {
          this.enqueueWrite(vtTextEncoder.encode(payload));
        }
        break;
      }
      case "ready": {
        this.liveStream = true;
        const epoch = this.streamEpoch;
        this.enqueueWrite("", () => {
          if (
            this.disposed ||
            epoch !== this.streamEpoch ||
            generation !== this.socketGeneration ||
            this.socket?.readyState !== WebSocket.OPEN
          )
            return;
          this.clearReadyDeadline();
          this.ready = true;
          this.takingOver = false;
          this.reconnectAttempts = 0;
          this.element.classList.add("-connected");
          this.element.classList.remove("-disconnected", "-paused");
          this.resumeButton?.remove();
          this.resumeButton = undefined;
          this.finishReplayPresentation();
          if (!document.hidden) this.startHeartbeatWatchdog();
          this.sendTheme();
          this.sendSize();
          if (!document.hidden && !this.parked) {
            this.repaintCanvasSurface();
          }
          if (this.autofocus && !this.parked) this.focus();
        });
        break;
      }
      case "pong":
        this.lastPongAt = Date.now();
        break;
      case "exit": {
        this.ready = false;
        this.liveStream = false;
        this.resetOsc52();
        this.exited = true;
        this.updateViewerAction();
        this.clearReadyDeadline();
        this.cancelReconnect();
        this.element.classList.add("-exited");
        const exitEpoch = this.streamEpoch;
        this.enqueueWrite("", () => {
          if (this.disposed || exitEpoch !== this.streamEpoch) return;
          this.finishReplayPresentation();
          if (!document.hidden && !this.parked) {
            this.terminal.resume();
            this.terminal.refresh();
          }
        });
        break;
      }
    }
  }

  private applyKittyStorageLimit(): void {
    const wasmTerm = (
      this.terminal as unknown as {
        wasmTerm?: { setKittyImageStorageLimit?: (bytes: number) => void };
      }
    ).wasmTerm;
    wasmTerm?.setKittyImageStorageLimit?.(
      isMobileDevice()
        ? MOBILE_KITTY_STORAGE_LIMIT
        : DESKTOP_KITTY_STORAGE_LIMIT,
    );
  }

  private resetWriteStaging(): void {
    this.writeResetEpoch++;
    this.inFlightWriteBytes = 0;
    this.stagedWriteBytes = 0;
    this.stagedWrites.length = 0;
    this.stagedWriteHead = 0;
  }

  private enqueueWrite(data: string | Uint8Array, callback?: () => void): void {
    if (this.disposed) return;
    const totalWeight = data.length * (typeof data === "string" ? 2 : 1);
    if (totalWeight > PARSER_IN_FLIGHT_LIMIT) {
      if (typeof data === "string") {
        const unitLimit = PARSER_IN_FLIGHT_LIMIT >> 1;
        let offset = 0;
        while (offset < data.length && !this.disposed) {
          let end = Math.min(data.length, offset + unitLimit);
          if (end < data.length) {
            const unit = data.charCodeAt(end - 1);
            if (unit >= 0xd800 && unit <= 0xdbff) end--;
          }
          const done = end >= data.length ? callback : undefined;
          this.enqueueWriteChunk(
            data.slice(offset, end),
            (end - offset) * 2,
            done,
          );
          offset = end;
        }
      } else {
        let offset = 0;
        while (offset < data.length && !this.disposed) {
          let end = Math.min(data.length, offset + PARSER_IN_FLIGHT_LIMIT);
          if (end < data.length) {
            while (
              end > offset + 1 &&
              end > offset + PARSER_IN_FLIGHT_LIMIT - 3 &&
              (data[end]! & 0xc0) === 0x80
            ) {
              end--;
            }
          }
          const done = end >= data.length ? callback : undefined;
          this.enqueueWriteChunk(
            data.subarray(offset, end),
            end - offset,
            done,
          );
          offset = end;
        }
      }
      return;
    }
    this.enqueueWriteChunk(data, totalWeight, callback);
  }

  private enqueueWriteChunk(
    data: string | Uint8Array,
    weight: number,
    callback?: () => void,
  ): void {
    if (this.disposed) return;
    if (
      this.stagedWriteHead >= this.stagedWrites.length &&
      (weight === 0 ||
        this.inFlightWriteBytes === 0 ||
        this.inFlightWriteBytes + weight <= PARSER_IN_FLIGHT_LIMIT)
    ) {
      this.submitWrite(data, weight, callback);
      return;
    }
    if (
      this.inFlightWriteBytes + this.stagedWriteBytes + weight >
      PARSER_STAGED_LIMIT
    ) {
      this.failStream();
      return;
    }
    this.stagedWrites.push({ data, weight, callback });
    this.stagedWriteBytes += weight;
    this.drainStagedWrites();
  }

  private submitWrite(
    data: string | Uint8Array,
    weight: number,
    callback?: () => void,
  ): void {
    const resetEpoch = this.writeResetEpoch;
    this.inFlightWriteBytes += weight;
    try {
      this.terminal.write(data, () => {
        if (resetEpoch === this.writeResetEpoch) {
          this.inFlightWriteBytes = Math.max(
            0,
            this.inFlightWriteBytes - weight,
          );
        }
        callback?.();
        if (!this.disposed && resetEpoch === this.writeResetEpoch) {
          this.drainStagedWrites();
        }
      });
    } catch {
      this.failStream();
    }
  }

  private drainStagedWrites(): void {
    while (this.stagedWriteHead < this.stagedWrites.length && !this.disposed) {
      const next = this.stagedWrites[this.stagedWriteHead]!;
      if (
        next.weight > 0 &&
        this.inFlightWriteBytes > 0 &&
        this.inFlightWriteBytes + next.weight > PARSER_IN_FLIGHT_LIMIT
      ) {
        break;
      }
      this.stagedWrites[this.stagedWriteHead] =
        undefined as unknown as StagedWrite;
      this.stagedWriteHead++;
      this.stagedWriteBytes = Math.max(0, this.stagedWriteBytes - next.weight);
      if (this.stagedWriteHead >= this.stagedWrites.length) {
        this.stagedWrites.length = 0;
        this.stagedWriteHead = 0;
      }
      this.submitWrite(next.data, next.weight, next.callback);
    }
  }

  private failStream(): void {
    if (this.disposed) return;
    this.ready = false;
    this.liveStream = false;
    this.replaying = false;
    this.resetOsc52();
    this.connectPending = false;
    this.takingOver = false;
    this.streamEpoch++;
    this.streamOffset = undefined;
    this.pendingStdin = "";
    this.resetWriteStaging();
    this.terminal.reset();
    this.applyKittyStorageLimit();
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
    if (this.mobileKeyboard) {
      this.mobileKeyboard.updatePosition();
      return;
    }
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
    input.style.clipPath = "inset(50%)";
    input.style.left = `${Math.max(0, Math.min(rect.width - 2, anchor.left - rect.left))}px`;
    input.style.top = `${Math.max(0, Math.min(rect.height - anchor.height, anchor.top - rect.top))}px`;
    input.style.height = `${anchor.height}px`;
    input.style.lineHeight = `${anchor.height}px`;
  }

  private prepareNativeCopy(): void {
    const text = this.copyStagedText || this.terminal.getSelection();
    const input = this.terminal.textarea;
    if (!text || !input) return;
    input.value = text;
    this.copyStaged = true;
    this.copyStagedText = text;
    input.focus({ preventScroll: true });
    input.select();
  }

  private copyViaExecCommand(text: string): boolean {
    if (!text) return false;
    this.copyStagedText = text;
    if (this.mobileKeyboard) {
      this.mobileKeyboard.stageCopy(text);
      this.mobileKeyboard.prepareCopy();
      const copied = document.execCommand("copy");
      this.mobileKeyboard.stageCopy(text);
      return copied;
    }
    this.internalCopyInFlight = true;
    try {
      this.prepareNativeCopy();
      return document.execCommand("copy");
    } finally {
      this.internalCopyInFlight = false;
      this.copyStagedText = text;
    }
  }

  private writeClipboard(text: string): void {
    if (this.disposed || document.hidden) return;
    // Run synchronous execCommand first while inside a trusted mouse/key
    // gesture so iframes, Safari, and multi-window browsers copy immediately;
    // fall through to the Async Clipboard API for WebSocket OSC 52 writes.
    if (text && this.copyViaExecCommand(text)) return;
    const clipboard = navigator.clipboard;
    if (clipboard?.write && typeof ClipboardItem !== "undefined") {
      try {
        const item = new ClipboardItem({
          "text/plain": new Blob([text], { type: "text/plain" }),
        });
        void clipboard.write([item]).catch(() => {
          if (clipboard.writeText) {
            void clipboard.writeText(text).catch(() => undefined);
          }
        });
        return;
      } catch {
        // Fall through to writeText.
      }
    }
    if (clipboard?.writeText) {
      void clipboard.writeText(text).catch(() => undefined);
    }
  }

  private resetOsc52(): void {
    this.osc52State = 0;
    this.osc52TargetBytes = 0;
    this.osc52Buffer.length = 0;
  }

  private finishOsc52(): void {
    const buf = this.osc52Buffer.slice();
    this.resetOsc52();
    if (buf.length === 1 && buf[0] === 0x3f) {
      // Never answer OSC 52 "?" clipboard read queries.
      return;
    }
    if (buf.length === 0) {
      this.copyStagedText = "";
      this.mobileKeyboard?.stageCopy("");
      this.writeClipboard("");
      return;
    }
    try {
      let encoded = "";
      const chunkSize = 8192;
      for (let i = 0; i < buf.length; i += chunkSize) {
        encoded += String.fromCharCode(...buf.slice(i, i + chunkSize));
      }
      const raw = atob(encoded);
      const decoded = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) decoded[i] = raw.charCodeAt(i);
      const text = new TextDecoder("utf-8", { fatal: false }).decode(decoded);
      if (text) {
        this.copyStagedText = text;
        this.mobileKeyboard?.stageCopy(text);
        this.writeClipboard(text);
      }
    } catch {
      // Ignore malformed base64 OSC 52 payloads.
    }
  }

  /** Streaming zero-allocation-fast-path scanner for live OSC 52 clipboard writes. */
  private scanOsc52(bytes: Uint8Array): void {
    const len = bytes.length;
    let i = 0;
    while (i < len) {
      if (this.osc52State === 0) {
        const esc = bytes.indexOf(0x1b, i);
        if (esc === -1) return;
        if (esc + 4 < len) {
          if (
            bytes[esc + 1] === 0x5d &&
            bytes[esc + 2] === 0x35 &&
            bytes[esc + 3] === 0x32 &&
            bytes[esc + 4] === 0x3b
          ) {
            this.osc52State = 5;
            this.osc52TargetBytes = 0;
            this.osc52Buffer.length = 0;
            i = esc + 5;
            continue;
          }
          i = esc + 1;
          continue;
        }
        this.osc52State = 1;
        i = esc + 1;
        continue;
      }
      const b = bytes[i++];
      switch (this.osc52State) {
        case 1:
          this.osc52State = b === 0x5d ? 2 : b === 0x1b ? 1 : 0;
          break;
        case 2:
          this.osc52State = b === 0x35 ? 3 : b === 0x1b ? 1 : 0;
          break;
        case 3:
          this.osc52State = b === 0x32 ? 4 : b === 0x1b ? 1 : 0;
          break;
        case 4:
          if (b === 0x3b) {
            this.osc52State = 5;
            this.osc52TargetBytes = 0;
            this.osc52Buffer.length = 0;
          } else {
            this.osc52State = b === 0x1b ? 1 : 0;
          }
          break;
        case 5:
          if (b === 0x3b) {
            this.osc52State = 6;
          } else if (
            b === 0x07 ||
            b === 0x9c ||
            b === 0x18 ||
            b === 0x1a ||
            ++this.osc52TargetBytes > 16
          ) {
            this.resetOsc52();
          } else if (b === 0x1b) {
            this.osc52State = 1;
          }
          break;
        case 6:
          if (b === 0x07 || b === 0x9c) {
            this.finishOsc52();
          } else if (b === 0x1b) {
            this.osc52State = 7;
          } else if (b === 0x18 || b === 0x1a) {
            this.resetOsc52();
          } else if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
            if (this.osc52Buffer.length < MAX_OSC52_BASE64_BYTES) {
              this.osc52Buffer.push(b);
            } else {
              this.osc52Buffer.length = 0;
              this.osc52State = 8;
            }
          }
          break;
        case 7:
          if (b === 0x5c) {
            this.finishOsc52();
          } else {
            this.resetOsc52();
            if (b === 0x5d) this.osc52State = 2;
            else if (b === 0x1b) this.osc52State = 1;
          }
          break;
        case 8:
          if (b === 0x07 || b === 0x9c || b === 0x18 || b === 0x1a) {
            this.resetOsc52();
          } else if (b === 0x1b) {
            this.osc52State = 9;
          }
          break;
        case 9:
          if (b === 0x5c) this.resetOsc52();
          else if (b !== 0x1b) {
            this.resetOsc52();
            if (b === 0x5d) this.osc52State = 2;
          }
          break;
      }
    }
  }

  private canUpload(): boolean {
    if (!this.uploadHandler) return false;
    return this.canUploadHandler ? this.canUploadHandler() : true;
  }

  search(
    text: string,
    older?: boolean,
    onResults?: (result: SearchResults) => void,
    options: SearchOptions = {},
  ): boolean {
    if (this.disposed) return false;
    this.searchListener = onResults;
    return older === undefined
      ? this.searchAddon.refresh(text, options)
      : older
        ? this.searchAddon.findNext(text, options)
        : this.searchAddon.findPrevious(text, options);
  }

  async uploadFile(file: File): Promise<void> {
    if (!this.uploadHandler) throw new Error("Uploads are not configured.");
    if (file.size > 16 * 1024 * 1024) throw new Error("File exceeds 16 MiB.");
    const path = await this.uploadHandler(file);
    if (!this.disposed && this.ready)
      this.terminal.paste("'" + path.replaceAll("'", "'\\''") + "' ");
  }
  private uploadFiles(files: File[]): void {
    if (files.length > 8) {
      this.element.dispatchEvent(
        new CustomEvent("upload-error", {
          detail: "Paste at most eight files.",
          bubbles: true,
        }),
      );
      return;
    }
    void (async () => {
      for (const file of files) await this.uploadFile(file);
    })().catch((error) =>
      this.element.dispatchEvent(
        new CustomEvent("upload-error", {
          detail: String(error),
          bubbles: true,
        }),
      ),
    );
  }

  navigatePrompt(older = true): boolean {
    return !this.disposed && this.terminal.scrollToPrompt(older);
  }

  clearSearch(): void {
    this.searchListener = undefined;
    if (!this.disposed) this.searchAddon.clearDecorations();
  }

  private sendSize(): void {
    const { cols, rows } = this.terminal;
    if (this.isValidSize(cols, rows))
      this.send([
        "resize",
        {
          width: cols,
          height: rows,
          cell_width: Math.round(this.terminal.renderer?.charWidth ?? 0),
          cell_height: Math.round(this.terminal.renderer?.charHeight ?? 0),
        },
      ]);
  }

  private checkHeartbeat(): void {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return;
    if (
      Date.now() - Math.max(this.lastMessageAt, this.lastPongAt) >
      this.stallTimeoutMs
    ) {
      this.dropSocket(this.socket);
      return;
    }
    this.send(["ping", String(Date.now())]);
  }

  private startHeartbeatWatchdog(): void {
    this.stopHeartbeatWatchdog();
    this.heartbeatTimer = window.setInterval(
      () => this.checkHeartbeat(),
      this.heartbeatIntervalMs,
    );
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
    if (
      !this.workspaceAvailable ||
      !data ||
      !this.ready ||
      this.socket?.readyState !== WebSocket.OPEN
    ) {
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
    for (let start = 0; start < chunk.length;) {
      let end = Math.min(start + STDIN_BATCH_MAX_CHARS, chunk.length);
      const last = chunk.charCodeAt(end - 1);
      if (end < chunk.length && last >= 0xd800 && last <= 0xdbff) end--;
      this.send(["stdin", chunk.slice(start, end)]);
      start = end;
    }
  }

  /** Send message to server with queueing support */
  private send(message: [string, unknown]): void {
    if (!this.ready || (!this.workspaceAvailable && message[0] !== "ping"))
      return;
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
    const delay =
      attempt === 0 ? cap : Math.round(cap * (0.75 + Math.random() * 0.25));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  /** Clean up resources */
  dispose(): void {
    this.viewer?.dispose();
    this.resumeButton?.remove();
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
    this.resetWriteStaging();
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
    if (this.disposed) return;
    this.desiredCursorBlink = enabled;
    if (!this.replaying && this.terminal.options.cursorBlink !== enabled) {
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

  /** Current text size in pixels for this pane. */
  getFontSize(): number {
    return this.fontSize;
  }

  /**
   * Set this pane's text size and refit its grid. The options proxy makes
   * ghostty-web remeasure cell metrics and re-render; fit() then recomputes
   * cols/rows for the unchanged pane box, and the resulting onResize frame
   * tells the server the new PTY size. Other panes are untouched.
   */
  setFontSize(fontSize: number): void {
    if (this.disposed || fontSize === this.fontSize) return;
    this.fontSize = fontSize;
    this.terminal.options.fontSize = fontSize;
    if (this.terminal.textarea)
      this.terminal.textarea.style.fontSize = `${fontSize}px`;
    if (!this.replaying) this.fit();
    this.positionInput();
  }

  /** Set terminal theme dynamically (accesses private renderer) */
  setTheme(theme: ITheme): void {
    // Use the Terminal's options proxy so handleOptionChange fires,
    // which updates the renderer theme AND triggers a re-render.
    (this.terminal as unknown as { options: { theme: ITheme } }).options.theme =
      theme;
    this.browserTheme = theme;
    this.sendTheme();
  }

  private sendTheme(): void {
    const theme = this.browserTheme;
    if (!theme || !this.ready) return;
    const palette = [
      theme.black,
      theme.red,
      theme.green,
      theme.yellow,
      theme.blue,
      theme.magenta,
      theme.cyan,
      theme.white,
      theme.brightBlack,
      theme.brightRed,
      theme.brightGreen,
      theme.brightYellow,
      theme.brightBlue,
      theme.brightMagenta,
      theme.brightCyan,
      theme.brightWhite,
    ];
    if (
      !theme.foreground ||
      !theme.background ||
      palette.some((color) => !color)
    )
      return;
    this.send([
      "theme",
      { foreground: theme.foreground, background: theme.background, palette },
    ]);
  }

  /** Get a named theme from the workspace palette set */
  static getTheme(name: string): ITheme | undefined {
    return getWorkspaceTheme(name)?.terminal;
  }
}

// Store instances for potential external access
const instances: Map<HTMLElement, WebTerminal> = new Map();

// Periodically sweep stale terminal instances whose containers were removed from the DOM
setInterval(() => {
  for (const [el, terminal] of instances) {
    if (!el.isConnected && !terminal.isParked()) {
      terminal.dispose();
      instances.delete(el);
      console.log("[webterm] Cleaned up stale terminal instance");
    }
  }
}, RESOURCE_CLEANUP_INTERVAL_MS);

/** Initialize all terminal containers on page load */
async function initTerminals(): Promise<void> {
  const containers =
    document.querySelectorAll<HTMLElement>(".webterm-terminal");

  for (const el of containers) {
    const wsUrl = el.dataset.sessionWebsocketUrl;
    if (!wsUrl) {
      console.error(
        "[webterm] Missing data-session-websocket-url on terminal container",
      );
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
  document.addEventListener("DOMContentLoaded", () => {
    void initTerminals();
  });
} else {
  void initTerminals();
}

// Export for potential external use
export { WebTerminal, initTerminals, instances, THEMES };
