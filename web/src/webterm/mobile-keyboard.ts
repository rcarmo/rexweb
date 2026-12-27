import { inputFrame, visibleFrame, workspaceFrame } from "../viewport";

/** One mobile input and toolbar per document, routed to the active terminal. */
/** Detect if running on a mobile/touch device */
export function isMobileDevice(): boolean {
  return (
    /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(
      navigator.userAgent,
    ) ||
    ("ontouchstart" in window && navigator.maxTouchPoints > 0)
  );
}

const SHIFT_KEY_MAP: Record<string, string> = {
  "`": "~",
  "1": "!",
  "2": "@",
  "3": "#",
  "4": "$",
  "5": "%",
  "6": "^",
  "7": "&",
  "8": "*",
  "9": "(",
  "0": ")",
  "-": "_",
  "=": "+",
  "[": "{",
  "]": "}",
  "\\": "|",
  ";": ":",
  "'": '"',
  ",": "<",
  ".": ">",
  "/": "?",
};

const CTRL_KEY_MAP: Record<string, string> = {
  "2": "@",
  "3": "[",
  "4": "\\",
  "5": "]",
  "6": "^",
  "7": "_",
  "8": "?",
};

const FN_NORMAL_KEYS = [
  "\x1bOP",
  "\x1bOQ",
  "\x1bOR",
  "\x1bOS",
  "\x1b[15~",
  "\x1b[17~",
  "\x1b[18~",
  "\x1b[19~",
  "\x1b[20~",
  "\x1b[21~",
];

const FN_SHIFT_KEYS = [
  "\x1b[23~",
  "\x1b[24~",
  "\x1b[25~",
  "\x1b[26~",
  "\x1b[28~",
  "\x1b[29~",
  "\x1b[31~",
  "\x1b[32~",
  "\x1b[33~",
  "\x1b[34~",
];

function applyShiftModifier(key: string): string {
  if (key.length !== 1) {
    return key;
  }
  if (key >= "a" && key <= "z") {
    return key.toUpperCase();
  }
  return SHIFT_KEY_MAP[key] ?? key;
}

function applyCtrlModifier(key: string): string {
  if (key.length !== 1) {
    return key;
  }
  const mapped = CTRL_KEY_MAP[key] ?? key;
  if (mapped === "?") {
    return "\x7f";
  }
  const code = mapped.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) {
    return String.fromCharCode(code - 64);
  }
  return key;
}

function applyFnModifier(key: string, useShift: boolean): string | null {
  if (key.length !== 1) {
    return null;
  }
  const index = "1234567890".indexOf(key);
  if (index < 0) {
    return null;
  }
  return useShift ? FN_SHIFT_KEYS[index] : FN_NORMAL_KEYS[index];
}

function applyAltModifier(text: string): string {
  if (!text || text.startsWith("\x1b")) {
    return text;
  }
  return `\x1b${text}`;
}

function applyModifiers(
  text: string,
  useShift: boolean,
  useCtrl: boolean,
  useAlt: boolean,
  useFn: boolean,
): string {
  if (text.length !== 1) {
    return text;
  }
  if (useFn) {
    const fnApplied = applyFnModifier(text, useShift);
    if (fnApplied) {
      return useAlt ? applyAltModifier(fnApplied) : fnApplied;
    }
  }
  if (useCtrl) {
    const ctrlApplied = applyCtrlModifier(text);
    if (ctrlApplied !== text) {
      return useAlt ? applyAltModifier(ctrlApplied) : ctrlApplied;
    }
  }
  if (useShift) {
    const shifted = applyShiftModifier(text);
    return useAlt ? applyAltModifier(shifted) : shifted;
  }
  return useAlt ? applyAltModifier(text) : text;
}

type Anchor = { left: number; top: number; height: number };
type Target = {
  element: HTMLElement;
  send: (text: string) => void;
  paste: (text: string) => void;
  anchor: () => Anchor;
  selection: () => string;
  clearSelection: () => void;
  canUpload: () => boolean;
  upload: (files: File[]) => void;
};
export type KeyboardBinding = {
  focus(): void;
  updatePosition(): void;
  prepareCopy(): void;
  stageCopy(text: string): void;
  dispose(): void;
};
let shared: MobileKeyboard | undefined;

export function shouldUploadClipboard(
  data: DataTransfer | null | undefined,
  canUpload: boolean,
): File[] {
  const files = Array.from(data?.files ?? []);
  if (!files.length) return [];
  const text = data?.getData("text/plain") ?? "";
  if (!text) return files;
  if (!canUpload) return [];
  const types = data?.types ?? [];
  if (types.includes("text/html") || types.includes("text/rtf")) return [];
  return files;
}

export function bindMobileKeyboard(
  element: HTMLElement,
  send: (text: string) => void,
  paste: (text: string) => void,
  anchor: () => Anchor,
  selection: () => string,
  clearSelection: () => void,
  canUpload: () => boolean,
  upload: (files: File[]) => void,
): KeyboardBinding {
  shared ??= new MobileKeyboard();
  return shared.bind({
    element,
    send,
    paste,
    anchor,
    selection,
    clearSelection,
    canUpload,
    upload,
  });
}

class MobileKeyboard {
  private targets = new Set<Target>();
  private active?: Target;
  private composing = false;
  private positionFrame?: number;
  private lastComposition?: { text: string; at: number };
  private lastPaste?: { text: string; source: string; at: number };
  private mobileInput: HTMLTextAreaElement | null = null;
  private mobileKeybar: HTMLElement | null = null;
  private mobileKeybarStyle: HTMLStyleElement | null = null;
  private keybarRight = 8;
  private keybarBottom = 80;
  private copyText = "";
  private ctrlActive = false;
  private altActive = false;
  private shiftActive = false;
  private fnActive = false;
  private pendingCtrl = false;
  private pendingAlt = false;
  private pendingShift = false;
  private pendingFn = false;
  private boundHandlers: {
    target: EventTarget;
    type: string;
    handler: EventListener;
    options?: boolean | AddEventListenerOptions;
  }[] = [];

  constructor() {
    this.setupMobileKeyboard();
    this.setupMobileKeybar();
    this.addTrackedListener(window, "resize", () => this.schedulePosition());
    this.addTrackedListener(document, "scroll", () => this.schedulePosition(), {
      capture: true,
      passive: true,
    });
    if (window.visualViewport) {
      this.addTrackedListener(window.visualViewport, "resize", () =>
        this.schedulePosition(),
      );
      this.addTrackedListener(window.visualViewport, "scroll", () =>
        this.schedulePosition(),
      );
    }
  }

  bind(target: Target): KeyboardBinding {
    this.targets.add(target);
    if (!this.active) this.active = target;
    const focus = () => {
      if (!this.targets.has(target)) return;
      if (this.active !== target) {
        this.deactivateModifiers();
        this.composing = false;
        this.lastPaste = this.lastComposition = undefined;
        if (this.mobileInput) this.mobileInput.value = "";
        this.copyText = "";
      }
      this.active = target;
      this.position();
      this.focusMobileInput();
    };
    const onSurfaceTouchOrClick = (event: Event) => {
      const hit = event.target as Element | null;
      if (hit?.closest?.("button, a, input, select, textarea, label")) return;
      focus();
    };
    target.element.addEventListener("touchend", onSurfaceTouchOrClick, {
      passive: true,
    });
    target.element.addEventListener("click", onSurfaceTouchOrClick);
    return {
      focus,
      updatePosition: () => {
        if (this.active === target) this.position();
      },
      prepareCopy: () => {
        focus();
        this.prepareCopy();
      },
      stageCopy: (text: string) => {
        if (this.active === target) this.copyText = text;
      },
      dispose: () => {
        if (!this.targets.delete(target)) return;
        target.element.removeEventListener("touchend", onSurfaceTouchOrClick);
        target.element.removeEventListener("click", onSurfaceTouchOrClick);
        if (this.active === target) {
          this.active = this.targets.values().next().value;
          this.deactivateModifiers();
          this.composing = false;
          this.lastPaste = this.lastComposition = undefined;
          if (this.mobileInput) this.mobileInput.value = "";
        }
        if (!this.targets.size) {
          if (this.positionFrame !== undefined)
            window.cancelAnimationFrame(this.positionFrame);
          this.positionFrame = undefined;
          for (const { target, type, handler, options } of this.boundHandlers)
            target.removeEventListener(type, handler, options);
          this.mobileInput?.remove();
          this.mobileKeybar?.remove();
          this.mobileKeybarStyle?.remove();
          shared = undefined;
        }
      },
    };
  }

  private schedulePosition(): void {
    // The workspace applies its viewport frame first; read the cursor afterwards.
    this.positionFrame ??= window.requestAnimationFrame(() => {
      this.positionFrame = undefined;
      this.position();
    });
  }

  private position(): void {
    this.positionKeybar();
    if (!this.active || !this.mobileInput || !this.active.element.isConnected)
      return;
    const anchor = this.active.anchor();
    if (
      !Number.isFinite(anchor.left) ||
      !Number.isFinite(anchor.top) ||
      !Number.isFinite(anchor.height)
    )
      return;
    const bounds = inputFrame(
      anchor,
      visibleFrame(
        window.innerWidth,
        window.innerHeight,
        window.visualViewport,
      ),
    );
    if (!bounds) return;
    this.mobileInput.style.left = `${bounds.left}px`;
    this.mobileInput.style.top = `${bounds.top}px`;
    this.mobileInput.style.height = `${bounds.height}px`;
  }

  private positionKeybar(): void {
    const keybar = this.mobileKeybar;
    if (!keybar || !keybar.isConnected) return;
    const frame = workspaceFrame(
      window.innerWidth,
      window.innerHeight,
      window.visualViewport,
    );
    const rect = keybar.getBoundingClientRect();
    const width = rect.width || 240;
    const height = rect.height || 76;
    const margin = 4;
    const maxRight = Math.max(margin, frame.width - width - margin);
    const maxBottom = Math.max(margin, frame.height - height - margin);
    const clampedRight = Math.max(margin, Math.min(maxRight, this.keybarRight));
    const clampedBottom = Math.max(
      margin,
      Math.min(maxBottom, this.keybarBottom),
    );
    this.keybarRight = clampedRight;
    this.keybarBottom = clampedBottom;
    const left = frame.left + frame.width - width - clampedRight;
    const top = frame.top + frame.height - height - clampedBottom;
    keybar.style.left = `${Math.round(left)}px`;
    keybar.style.top = `${Math.round(top)}px`;
  }

  private prepareCopy(): void {
    const text = this.copyText || this.active?.selection();
    if (!text || !this.mobileInput) return;
    this.mobileInput.value = text;
    this.copyText = text;
    this.focusMobileInput();
    this.mobileInput.select();
  }

  private sendStdin(text: string): void {
    this.copyText = "";
    this.active?.send(text);
  }
  private addTrackedListener(
    target: EventTarget,
    type: string,
    handler: EventListener,
    options?: boolean | AddEventListenerOptions,
  ): void {
    target.addEventListener(type, handler, options);
    this.boundHandlers.push({ target, type, handler, options });
  }

  /** Setup mobile keyboard input via hidden textarea */
  private setupMobileKeyboard(): void {
    // Create hidden textarea for mobile keyboard input
    const textarea = document.createElement("textarea");
    textarea.setAttribute("autocapitalize", "off");
    textarea.setAttribute("autocomplete", "off");
    textarea.setAttribute("autocorrect", "off");
    textarea.setAttribute("spellcheck", "false");
    textarea.setAttribute("inputmode", "text");
    textarea.setAttribute("enterkeyhint", "send");
    textarea.setAttribute("wrap", "off");
    // iOS requires the element to be "visible" and interactive for keyboard
    // Use opacity near-zero but not zero, and keep it in the visible area
    textarea.dataset.mobileKeyboardInput = "";
    textarea.setAttribute("aria-label", "Terminal keyboard input");
    textarea.style.cssText = `
      position: fixed;
      left: 0;
      top: 0;
      width: 1px;
      height: 1px;
      opacity: 0.01;
      z-index: 1;
      color: transparent;
      background: transparent;
      border: none;
      outline: none;
      resize: none;
      font-size: 16px;
      line-height: 16px;
      padding: 0;
      margin: 0;
      overflow: hidden;
      caret-color: transparent;
      user-select: none;
      -webkit-user-select: none;
      pointer-events: none;
    `;
    // Font size 16px prevents iOS auto-zoom on focus

    document.body.appendChild(textarea);
    this.mobileInput = textarea;
    textarea.addEventListener("copy", (event) => {
      const text = this.copyText || this.active?.selection();
      if (text && event.clipboardData) {
        event.preventDefault();
        event.stopPropagation();
        event.clipboardData.setData("text/plain", text);
        textarea.value = "";
        this.copyText = "";
      }
    });
    textarea.addEventListener("blur", () => {
      if (!this.composing) textarea.value = "";
    });

    const applyMobileModifiers = (text: string): string =>
      applyModifiers(
        text,
        this.shiftActive || this.pendingShift,
        this.ctrlActive || this.pendingCtrl,
        this.altActive || this.pendingAlt,
        this.fnActive || this.pendingFn,
      );

    const handleMobileInput = (text: string, e?: Event) => {
      if (e) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (!text) {
        return;
      }
      this.sendStdin(applyMobileModifiers(text));
      textarea.value = "";
      this.deactivateModifiers();
      this.pendingCtrl = false;
      this.pendingAlt = false;
      this.pendingShift = false;
      this.pendingFn = false;
    };

    const paste = (text: string, source: string) => {
      const previous = this.lastPaste;
      if (
        text &&
        !(
          previous &&
          previous.text === text &&
          previous.source !== source &&
          performance.now() - previous.at < 100
        )
      ) {
        this.active?.paste(text);
        this.lastPaste = { text, source, at: performance.now() };
      }
      textarea.value = "";
      this.deactivateModifiers();
    };
    textarea.addEventListener("paste", (e) => {
      if (!e.clipboardData) return;
      const files = shouldUploadClipboard(
        e.clipboardData,
        this.active?.canUpload() ?? false,
      );
      if (files.length) {
        e.preventDefault();
        e.stopPropagation();
        this.active?.upload(files);
        textarea.value = "";
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      paste(e.clipboardData.getData("text/plain"), "paste");
    });
    textarea.addEventListener("compositionstart", () => {
      this.composing = true;
    });
    textarea.addEventListener("compositionend", (e) => {
      this.composing = false;
      handleMobileInput(e.data);
      this.lastComposition = { text: e.data, at: performance.now() };
    });

    // Browser paste and IME sequences can each arrive through several events.
    textarea.addEventListener("beforeinput", (e) => {
      if (this.composing || e.isComposing) return;
      if (e.inputType === "insertFromPaste") {
        if (e.data !== null) {
          e.preventDefault();
          e.stopPropagation();
          paste(e.data, "beforeinput");
        }
        return;
      }
      if (
        this.lastComposition &&
        e.data === this.lastComposition.text &&
        performance.now() - this.lastComposition.at < 100
      ) {
        this.lastComposition = undefined;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (
        (e.inputType === "insertText" ||
          e.inputType === "insertReplacementText") &&
        e.data
      ) {
        handleMobileInput(e.data, e);
        return;
      }

      let seq: string | null = null;
      switch (e.inputType) {
        case "insertLineBreak": // Enter key
          seq = "\r";
          break;
        case "deleteContentBackward": // Backspace
          seq = "\x7f";
          break;
        case "deleteContentForward": // Delete
          seq = "\x1b[3~";
          break;
      }
      if (seq) {
        handleMobileInput(seq, e);
      }
    });

    // Handle input from mobile keyboard (regular text only, special keys handled above)
    textarea.addEventListener("input", (event) => {
      const e = event as InputEvent;
      if (this.composing || e.isComposing) return;
      if (e.inputType === "insertFromPaste") paste(textarea.value, "input");
      else handleMobileInput(textarea.value);
    });

    // Handle special navigation keys via keydown (not covered by beforeinput)
    // Check both physical keyboard modifiers (e.ctrlKey/e.shiftKey) and mobile keybar flags
    textarea.addEventListener("keydown", (e) => {
      const keyLower = e.key.toLowerCase();
      const copyChord =
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        (e.code === "KeyC" || keyLower === "c");
      if (copyChord) {
        const selected = this.copyText || this.active?.selection();
        if (selected) {
          this.copyText = selected;
          this.prepareCopy();
          if (document.execCommand("copy")) {
            if (e.ctrlKey && !e.shiftKey && !e.metaKey) {
              this.active?.clearSelection();
              this.copyText = "";
            }
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
          }
        }
        textarea.value = "";
        this.copyText = "";
        if (e.metaKey || e.shiftKey) {
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        !this.ctrlActive &&
        !e.altKey &&
        (e.code === "KeyV" || keyLower === "v")
      ) {
        if (!this.composing) textarea.value = "";
        this.copyText = "";
        return;
      }
      if (!this.composing) textarea.value = "";
      if (this.composing || e.isComposing || e.keyCode === 229) return;
      const isCtrl = e.ctrlKey || this.ctrlActive;
      const isShift = e.shiftKey || this.shiftActive;
      const isAlt = e.altKey || this.altActive;
      const isFn = this.fnActive;

      // Handle Ctrl+key combinations (these don't fire input events)
      if (isCtrl && e.key.length === 1 && !e.altKey && !e.metaKey) {
        const ctrlApplied = applyCtrlModifier(e.key);
        if (ctrlApplied !== e.key) {
          e.preventDefault();
          e.stopPropagation();
          const toSend = isAlt ? applyAltModifier(ctrlApplied) : ctrlApplied;
          this.sendStdin(toSend); // Ctrl+A=0x01, Ctrl+C=0x03, etc.
          this.deactivateModifiers(); // Clear modifiers after physical Ctrl+key
          return;
        }
      }
      if (isFn && e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
        const fnApplied = applyFnModifier(e.key, isShift);
        if (fnApplied) {
          e.preventDefault();
          e.stopPropagation();
          this.sendStdin(fnApplied);
          this.deactivateModifiers();
          return;
        }
      }

      let seq: string | null = null;
      switch (e.key) {
        case "Escape":
          seq = "\x1b";
          break;
        case "Backspace":
          // iPadOS Safari can emit keydown for deletion without a subsequent
          // deleteContentBackward beforeinput when the hidden textarea is empty.
          seq = "\x7f";
          break;
        case "Delete":
          seq = "\x1b[3~";
          break;
        case "Enter":
          seq = "\r";
          break;
        case "ArrowUp":
        case "ArrowDown":
        case "ArrowRight":
        case "ArrowLeft": {
          const dir =
            e.key === "ArrowUp"
              ? "A"
              : e.key === "ArrowDown"
                ? "B"
                : e.key === "ArrowRight"
                  ? "C"
                  : "D";
          if (isCtrl && isShift) {
            seq = `\x1b[1;6${dir}`;
          } else if (isCtrl) {
            seq = `\x1b[1;5${dir}`;
          } else if (isShift) {
            seq = `\x1b[1;2${dir}`;
          } else {
            seq = `\x1b[${dir}`;
          }
          break;
        }
        case "Tab":
          if (isShift) {
            seq = "\x1b[Z"; // Back-tab
          } else {
            seq = "\t";
          }
          e.preventDefault();
          break;
      }
      if (seq) {
        e.preventDefault();
        e.stopPropagation();
        this.sendStdin(isAlt ? applyAltModifier(seq) : seq);
        // Always clear modifiers after any key
        this.deactivateModifiers();
      }
    });

    // Apply keybar modifiers to physical keyboard input even when the textarea isn't focused.
    this.addTrackedListener(
      document,
      "keydown",
      ((event: KeyboardEvent) => {
        if (
          !this.active ||
          !(
            event.target === this.mobileInput ||
            this.active.element.contains(event.target as Node)
          ) ||
          (!this.ctrlActive &&
            !this.shiftActive &&
            !this.altActive &&
            !this.fnActive)
        ) {
          return;
        }
        if (event.target === this.mobileInput) {
          return;
        }

        const useCtrl = this.ctrlActive;
        const useShift = this.shiftActive;
        const useAlt = this.altActive;
        const useFn = this.fnActive;
        let handled = false;

        if (event.key.length === 1 && !event.altKey && !event.metaKey) {
          const toSend = applyModifiers(
            event.key,
            useShift,
            useCtrl,
            useAlt,
            useFn,
          );
          event.preventDefault();
          event.stopPropagation();
          this.sendStdin(toSend);
          handled = true;
        } else {
          let seq: string | null = null;
          switch (event.key) {
            case "Escape":
              seq = "\x1b";
              break;
            case "ArrowUp":
            case "ArrowDown":
            case "ArrowRight":
            case "ArrowLeft": {
              const dir =
                event.key === "ArrowUp"
                  ? "A"
                  : event.key === "ArrowDown"
                    ? "B"
                    : event.key === "ArrowRight"
                      ? "C"
                      : "D";
              if (useCtrl && useShift) {
                seq = `\x1b[1;6${dir}`;
              } else if (useCtrl) {
                seq = `\x1b[1;5${dir}`;
              } else if (useShift) {
                seq = `\x1b[1;2${dir}`;
              } else {
                seq = `\x1b[${dir}`;
              }
              break;
            }
            case "Tab":
              if (useShift) {
                seq = "\x1b[Z";
              } else {
                seq = "\t";
              }
              break;
          }

          if (seq) {
            event.preventDefault();
            event.stopPropagation();
            this.sendStdin(useAlt ? applyAltModifier(seq) : seq);
            handled = true;
          }
        }

        if (handled) {
          this.deactivateModifiers();
        }
      }) as EventListener,
      { capture: true },
    );
  }

  /** Setup draggable mobile extended keyboard bar */
  private setupMobileKeybar(): void {
    const keybar = document.createElement("div");
    keybar.className = "mobile-keybar";
    keybar.setAttribute("role", "toolbar");
    keybar.setAttribute("aria-label", "Terminal keyboard helper");
    keybar.innerHTML = `
      <div class="keybar-drag" title="Drag to move" aria-hidden="true">⋮⋮</div>
      <button type="button" data-key="\\x1b" title="Escape">Esc</button>
      <button type="button" data-modifier="ctrl" title="Ctrl modifier">Ctrl</button>
      <button type="button" data-modifier="alt" title="Alt modifier">Alt</button>
      <button type="button" data-modifier="fn" title="Fn modifier">Fn</button>
      <button type="button" data-key="\\x09" title="Tab">Tab</button>
      <button type="button" data-modifier="shift" title="Shift modifier">⇧</button>
      <button type="button" data-key="\\x1b[A" title="Up">↑</button>
      <button type="button" data-key="\\x1b[B" title="Down">↓</button>
      <button type="button" data-key="\\x1b[D" title="Left">←</button>
      <button type="button" data-key="\\x1b[C" title="Right">→</button>
      <button type="button" data-key="\\x0d" title="Return" class="keybar-return">⏎</button>
    `;

    // Inject styles
    const style = document.createElement("style");
    style.dataset.mobileKeyboardStyle = "";
    style.textContent = `
      .mobile-keybar,
      .mobile-keybar * {
        touch-action: none;
        user-select: none;
        -webkit-user-select: none;
        -webkit-touch-callout: none;
      }
      .mobile-keybar {
        position: fixed;
        left: 0;
        top: 0;
        display: grid;
        grid-template-columns: repeat(6, auto);
        gap: 4px;
        padding: 6px;
        background: color-mix(in srgb, var(--raised, #1c2128) 94%, transparent);
        border: 1px solid var(--line, #222a33);
        border-radius: 10px;
        box-shadow: 0 4px 16px rgba(0,0,0,0.22);
        z-index: 10000;
        cursor: grab;
      }
      .mobile-keybar.-dragging,
      .mobile-keybar.-dragging * {
        cursor: grabbing !important;
      }
      .mobile-keybar button {
        min-width: 36px;
        height: 32px;
        padding: 0 8px;
        border: 1px solid var(--button-border, var(--line, #363c46));
        border-radius: 6px;
        background: var(--surface, #0d1117);
        color: var(--text, #e6edf3);
        font-size: 13px;
        font-family: system-ui, sans-serif;
        cursor: pointer;
      }
      .mobile-keybar button.-pressing {
        background: var(--button-hover-bg, #1c2128);
        border-color: var(--button-hover-border, var(--accent, #58a6ff));
      }
      .mobile-keybar button.active {
        background: var(--accent-soft, #1f3a5f);
        border-color: var(--accent, #58a6ff);
        color: var(--accent, #58a6ff);
      }
      .mobile-keybar .keybar-drag {
        min-width: 30px;
        height: 32px;
        padding: 0 4px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: grab;
        color: var(--muted, #8b949e);
        font-size: 14px;
      }
      .mobile-keybar .keybar-return {
        grid-column: 6;
        grid-row: 2;
      }
    `;
    document.head.appendChild(style);
    this.mobileKeybarStyle = style;
    document.body.appendChild(keybar);
    this.mobileKeybar = keybar;
    this.positionKeybar();

    const activateButton = (btn: HTMLButtonElement) => {
      const modifier = btn.dataset.modifier;
      if (modifier) {
        if (modifier === "ctrl") {
          this.ctrlActive = !this.ctrlActive;
          this.pendingCtrl = this.ctrlActive;
          btn.classList.toggle("active", this.ctrlActive);
        } else if (modifier === "alt") {
          this.altActive = !this.altActive;
          this.pendingAlt = this.altActive;
          btn.classList.toggle("active", this.altActive);
        } else if (modifier === "shift") {
          this.shiftActive = !this.shiftActive;
          this.pendingShift = this.shiftActive;
          btn.classList.toggle("active", this.shiftActive);
        } else if (modifier === "fn") {
          this.fnActive = !this.fnActive;
          this.pendingFn = this.fnActive;
          btn.classList.toggle("active", this.fnActive);
        }
        this.focusMobileInput();
        return;
      }

      let key = btn.dataset.key || "";
      key = key.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
      key = key.replace(/\\x1b/g, "\x1b");

      const useShift = this.shiftActive;
      const useCtrl = this.ctrlActive;
      const useAlt = this.altActive;
      const useFn = this.fnActive;
      const useShiftForFn = useShift || this.pendingShift;
      if (useShift && key === "\x09") {
        key = "\x1b[Z";
      } else if (
        useCtrl &&
        useShift &&
        key.startsWith("\x1b[") &&
        key.length === 3
      ) {
        key = `\x1b[1;6${key[2]}`;
      } else if (useShift && key.startsWith("\x1b[") && key.length === 3) {
        key = `\x1b[1;2${key[2]}`;
      } else if (useCtrl && key.startsWith("\x1b[") && key.length === 3) {
        key = `\x1b[1;5${key[2]}`;
      }
      if (useFn && key.length === 1) {
        const fnApplied = applyFnModifier(key, useShiftForFn);
        if (fnApplied) key = fnApplied;
      }
      if (key.length === 1) {
        key = applyModifiers(key, useShift, useCtrl, useAlt, useFn);
      } else if (useAlt) {
        key = applyAltModifier(key);
      }

      this.sendStdin(key);
      this.deactivateModifiers();
      this.focusMobileInput();
    };

    this.setupKeybarInteraction(keybar, activateButton);
  }

  /**
   * Unified pointer interaction for the mobile keybar:
   * - Grabbing `.keybar-drag` or any gap/padding drags immediately (0px slop).
   * - Starting on a key button taps on release, or transitions smoothly into
   *   dragging the bar once movement exceeds 6px without firing the key.
   */
  private setupKeybarInteraction(
    keybar: HTMLElement,
    activateButton: (button: HTMLButtonElement) => void,
  ): void {
    let activePointer: number | undefined;
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let originRight = 0;
    let originBottom = 0;
    let pressedButton: HTMLButtonElement | null = null;

    const clearGesture = () => {
      if (pressedButton) {
        pressedButton.classList.remove("-pressing");
        pressedButton = null;
      }
      if (
        activePointer !== undefined &&
        keybar.hasPointerCapture(activePointer)
      ) {
        keybar.releasePointerCapture(activePointer);
      }
      activePointer = undefined;
      dragging = false;
      keybar.classList.remove("-dragging");
    };

    this.addTrackedListener(keybar, "pointerdown", ((e: PointerEvent) => {
      const button =
        (e.target as Element | null)?.closest<HTMLButtonElement>(
          "button[data-key], button[data-modifier]",
        ) ?? null;
      if (!e.isTrusted) {
        e.preventDefault();
        if (button) activateButton(button);
        return;
      }
      if (e.button !== 0 || activePointer !== undefined) return;
      e.preventDefault();
      activePointer = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      originRight = this.keybarRight;
      originBottom = this.keybarBottom;
      pressedButton = button;
      dragging = button === null;
      if (dragging) keybar.classList.add("-dragging");
      else button?.classList.add("-pressing");
      keybar.setPointerCapture(e.pointerId);
    }) as EventListener);

    this.addTrackedListener(keybar, "pointermove", ((e: PointerEvent) => {
      if (e.pointerId !== activePointer) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!dragging) {
        if (Math.hypot(dx, dy) < 6) return;
        dragging = true;
        if (pressedButton) {
          pressedButton.classList.remove("-pressing");
          pressedButton = null;
        }
        keybar.classList.add("-dragging");
      }
      e.preventDefault();
      this.keybarRight = originRight - dx;
      this.keybarBottom = originBottom - dy;
      this.positionKeybar();
    }) as EventListener);

    this.addTrackedListener(keybar, "pointerup", ((e: PointerEvent) => {
      if (e.pointerId !== activePointer) return;
      e.preventDefault();
      const targetButton = !dragging ? pressedButton : null;
      clearGesture();
      if (targetButton) activateButton(targetButton);
      else this.focusMobileInput();
    }) as EventListener);

    this.addTrackedListener(keybar, "pointercancel", clearGesture);
    this.addTrackedListener(keybar, "lostpointercapture", clearGesture);
    this.addTrackedListener(window, "blur", clearGesture);
    this.addTrackedListener(
      document,
      "touchmove",
      ((e: TouchEvent) => {
        if (activePointer !== undefined) e.preventDefault();
      }) as EventListener,
      { passive: false },
    );
  }

  /** Deactivate all modifiers */
  private deactivateModifiers(): void {
    this.ctrlActive = false;
    this.altActive = false;
    this.shiftActive = false;
    this.fnActive = false;
    this.pendingCtrl = false;
    this.pendingAlt = false;
    this.pendingShift = false;
    this.pendingFn = false;
    this.mobileKeybar
      ?.querySelectorAll("button[data-modifier]")
      .forEach((btn) => {
        btn.classList.remove("active");
      });
  }

  /** Focus the mobile input to show keyboard */
  private focusMobileInput(): void {
    // For programmatic focus (not from user gesture), this may not show keyboard on iOS
    this.position();
    this.mobileInput?.focus({ preventScroll: true });
  }
}
