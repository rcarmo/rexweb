import type { ViewerBlockBridge, ViewerStageHandle } from "./pierre-viewers";
import { mountStepViewer, mountStlViewer } from "./stl-viewer";
import type { ViewerMetadata } from "./workspace-state";

type PierreViewersModule = typeof import("./pierre-viewers");

let pierreModulePromise: Promise<PierreViewersModule> | undefined;

function loadPierreViewers(): Promise<PierreViewersModule> {
  if (!pierreModulePromise) {
    const modUrl = new URL("static/js/pierre-viewers.js", document.baseURI)
      .href;
    pierreModulePromise = (
      import(modUrl) as Promise<PierreViewersModule>
    ).catch((err) => {
      pierreModulePromise = undefined;
      throw err;
    });
  }
  return pierreModulePromise;
}

export class WebViewer {
  private lastKey = "";
  private localBust = 0;
  private imageFit: "fit" | "actual" = "fit";
  private dimensionLabel = "";
  private currentMeta?: ViewerMetadata;
  private stageHandle?: ViewerStageHandle;
  private renderToken = 0;
  private paneVisible = true;

  constructor(
    private readonly container: HTMLElement,
    private readonly badgeEl: HTMLElement,
    private readonly zoomModeBtn: HTMLButtonElement,
    private readonly bridge?: ViewerBlockBridge,
  ) {
    this.container.tabIndex = -1;
    this.zoomModeBtn.addEventListener("click", () => {
      this.imageFit = this.imageFit === "fit" ? "actual" : "fit";
      this.syncZoomButton();
      const stage = this.container.querySelector<HTMLElement>(
        ".viewer-stage.-image",
      );
      if (stage) stage.dataset.zoom = this.imageFit;
    });
  }

  focus(): void {
    const active = document.activeElement;
    if (
      active &&
      this.container.contains(active) &&
      active !== this.container
    ) {
      return;
    }
    this.container.focus({ preventScroll: true });
  }

  setVisible(visible: boolean): void {
    if (this.paneVisible === visible) return;
    this.paneVisible = visible;
    this.stageHandle?.setVisible(visible);
  }

  refreshTargets(): void {
    this.stageHandle?.refreshTargets?.();
  }

  bumpLocalReload(): void {
    this.localBust++;
    if (this.currentMeta) this.render(this.currentMeta, true);
  }

  resolvedHref(): string | undefined {
    const meta = this.currentMeta;
    if (!meta || meta.status !== "ready" || !meta.src) return undefined;
    return this.buildURL(meta, false);
  }

  update(meta: ViewerMetadata): void {
    this.currentMeta = meta;
    const isImage = meta.status === "ready" && meta.kind === "image";
    if (this.zoomModeBtn.hidden === isImage) {
      this.zoomModeBtn.hidden = !isImage;
      if (isImage) this.syncZoomButton();
    }
    const key = `${meta.generation}|${this.localBust}|${meta.status}|${meta.kind}|${meta.src}|${meta.error ?? ""}|${meta.target_block ?? ""}|${meta.filter ?? ""}|${meta.depth ?? 0}`;
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.dimensionLabel = "";
      this.render(meta, false);
    }
    this.updateBadge(meta);
  }

  dispose(): void {
    this.renderToken++;
    this.stageHandle?.dispose();
    this.stageHandle = undefined;
    this.container.replaceChildren();
  }

  private syncZoomButton(): void {
    const text = this.imageFit === "fit" ? "Fit" : "1:1";
    if (this.zoomModeBtn.textContent !== text)
      this.zoomModeBtn.textContent = text;
    const label =
      this.imageFit === "fit"
        ? "Switch image to 1:1 pixel size"
        : "Fit image to pane";
    this.zoomModeBtn.title = label;
    this.zoomModeBtn.setAttribute("aria-label", label);
  }

  private shortKind(meta: ViewerMetadata): string {
    if (meta.status !== "ready") return meta.status;
    if (meta.kind === "url") return "URL";
    if (meta.kind === "directory") return "TREE";
    if (meta.kind === "markdown") return "MD";
    if (meta.kind === "stl") return "STL";
    if (meta.kind === "step") {
      return meta.mime === "model/iges" ? "IGES" : "STEP";
    }
    if (meta.kind === "text") {
      const p = (meta.entry_path ?? meta.path ?? "").toLowerCase();
      if (p.endsWith(".txt") || p.endsWith(".log")) return "TXT";
      return "CODE";
    }
    const sub = meta.mime.split(";")[0]?.split("/")[1] ?? meta.kind;
    if (sub === "svg+xml") return "SVG";
    if (sub === "xhtml+xml") return "XHTML";
    if (sub === "octet-stream") return "BIN";
    return sub.toUpperCase().slice(0, 8);
  }

  private updateBadge(meta: ViewerMetadata): void {
    const base = this.shortKind(meta);
    const text = this.dimensionLabel
      ? `${base} · ${this.dimensionLabel}`
      : base;
    const tip =
      meta.source_kind === "url"
        ? (meta.url ?? "")
        : `${meta.path ?? ""}${meta.size ? ` (${formatBytes(meta.size)})` : ""}`;
    if (this.badgeEl.hidden) this.badgeEl.hidden = false;
    const state =
      meta.status === "ready"
        ? "idle"
        : meta.status === "missing"
          ? "working"
          : "error";
    if (this.badgeEl.dataset.state !== state)
      this.badgeEl.dataset.state = state;
    if (this.badgeEl.textContent !== text) this.badgeEl.textContent = text;
    if (this.badgeEl.title !== tip) this.badgeEl.title = tip;
  }

  private buildURL(meta: ViewerMetadata, bustCache: boolean): string {
    if (meta.source_kind === "url") return meta.src;
    const resolved = new URL(meta.src, document.baseURI);
    if (bustCache) {
      resolved.searchParams.set(
        "v",
        this.localBust
          ? `${meta.generation}.${this.localBust}`
          : String(meta.generation),
      );
    }
    return resolved.href;
  }

  private render(meta: ViewerMetadata, force: boolean): void {
    if (force) this.lastKey = "";
    const token = ++this.renderToken;
    const prevScrollEl = this.container.querySelector<HTMLElement>(
      ".viewer-stage.-markdown, .viewer-stage.-code",
    );
    const savedScrollTop = prevScrollEl?.scrollTop ?? 0;

    this.stageHandle?.dispose();
    this.stageHandle = undefined;
    this.container.replaceChildren();

    if (meta.status !== "ready") {
      const empty = document.createElement("div");
      empty.className = "viewer-empty";
      const heading = document.createElement("strong");
      heading.textContent =
        meta.status === "missing" ? "Waiting for file…" : "Cannot display item";
      const detail = document.createElement("p");
      detail.textContent =
        meta.error ||
        (meta.path ? `${meta.path} is not available yet.` : "Unavailable.");
      empty.append(heading, detail);
      this.container.append(empty);
      return;
    }

    const src = this.buildURL(meta, true);

    if (meta.kind === "stl" || meta.kind === "step") {
      const mount = meta.kind === "step" ? mountStepViewer : mountStlViewer;
      this.stageHandle = mount(this.container, src, (summary) => {
        this.dimensionLabel = summary;
        if (this.currentMeta === meta) this.updateBadge(meta);
      });
      this.stageHandle.setVisible(this.paneVisible);
      return;
    }

    if (
      meta.kind === "markdown" ||
      meta.kind === "directory" ||
      (meta.kind === "text" && (meta.size ?? 0) <= 2 * 1024 * 1024)
    ) {
      const placeholder = document.createElement("div");
      placeholder.className = "viewer-stage";
      const msg = document.createElement("div");
      msg.className = "stl-loading";
      msg.textContent = "Loading viewer…";
      placeholder.append(msg);
      this.container.append(placeholder);

      void loadPierreViewers()
        .then((mod) => {
          if (this.renderToken !== token) return;
          this.container.replaceChildren();
          const onSummary = (summary: string) => {
            this.dimensionLabel = summary;
            if (this.currentMeta === meta) this.updateBadge(meta);
          };
          if (meta.kind === "markdown") {
            this.stageHandle = mod.mountMarkdownViewer(
              this.container,
              src,
              meta.entry_path ?? meta.path ?? "",
              (summary) => {
                onSummary(summary);
                if (savedScrollTop > 0) {
                  const nextScroll = this.container.querySelector<HTMLElement>(
                    ".viewer-stage.-markdown",
                  );
                  if (nextScroll) nextScroll.scrollTop = savedScrollTop;
                }
              },
              this.bridge,
            );
          } else if (meta.kind === "directory") {
            const noopBridge: ViewerBlockBridge = {
              getTargetCandidates: () => [],
              openInOtherBlock: () => {},
            };
            this.stageHandle = mod.mountFileTreeViewer(
              this.container,
              src,
              meta.path ?? ".",
              onSummary,
              this.bridge ?? noopBridge,
              {
                targetBlock: meta.target_block,
                filter: meta.filter,
                depth: meta.depth,
              },
            );
          } else {
            this.stageHandle = mod.mountCodeViewer(
              this.container,
              src,
              meta.entry_path ?? meta.path ?? "",
              (summary) => {
                onSummary(summary);
                if (savedScrollTop > 0) {
                  const nextScroll = this.container.querySelector<HTMLElement>(
                    ".viewer-stage.-code",
                  );
                  if (nextScroll) nextScroll.scrollTop = savedScrollTop;
                }
              },
            );
          }
          this.stageHandle.setVisible(this.paneVisible);
        })
        .catch((err) => {
          if (this.renderToken !== token) return;
          msg.textContent = `Could not load viewer: ${err instanceof Error ? err.message : String(err)}`;
        });
      return;
    }

    if (meta.kind === "image") {
      const stage = document.createElement("div");
      stage.className = "viewer-stage -image";
      stage.dataset.zoom = this.imageFit;
      const img = document.createElement("img");
      img.className = "viewer-image";
      img.alt = meta.title;
      img.decoding = "async";
      img.src = src;
      img.addEventListener("load", () => {
        if (img.naturalWidth && img.naturalHeight) {
          this.dimensionLabel = `${img.naturalWidth}×${img.naturalHeight}`;
          if (this.currentMeta === meta) this.updateBadge(meta);
        }
      });
      stage.addEventListener("dblclick", () => {
        this.imageFit = this.imageFit === "fit" ? "actual" : "fit";
        stage.dataset.zoom = this.imageFit;
        this.syncZoomButton();
      });
      stage.append(img);
      this.container.append(stage);
      return;
    }

    if (meta.kind === "video") {
      const stage = document.createElement("div");
      stage.className = "viewer-stage -media";
      const video = document.createElement("video");
      video.className = "viewer-video";
      video.controls = true;
      video.playsInline = true;
      video.preload = "metadata";
      video.src = src;
      video.addEventListener("loadedmetadata", () => {
        if (video.videoWidth && video.videoHeight) {
          this.dimensionLabel = `${video.videoWidth}×${video.videoHeight}`;
          if (this.currentMeta === meta) this.updateBadge(meta);
        }
      });
      stage.append(video);
      this.container.append(stage);
      return;
    }

    if (meta.kind === "audio") {
      const stage = document.createElement("div");
      stage.className = "viewer-stage -media";
      const audio = document.createElement("audio");
      audio.className = "viewer-audio";
      audio.controls = true;
      audio.preload = "metadata";
      audio.src = src;
      stage.append(audio);
      this.container.append(stage);
      return;
    }

    const frame = document.createElement("iframe");
    frame.className = "viewer-frame";
    frame.referrerPolicy = "no-referrer";
    frame.title = meta.title || "Viewer";

    if (meta.kind === "pdf") {
      // Built-in PDF viewers in Chromium/WebKit/Firefox require an unsandboxed
      // iframe element; HTTP CSP restricts framing and object sources instead.
      frame.src = src;
    } else if (meta.kind === "url") {
      let sameOrigin: boolean;
      try {
        sameOrigin = new URL(src).origin === location.origin;
      } catch {
        sameOrigin = true;
      }
      if (!sameOrigin) {
        frame.allow = "local-network-access";
      }
      frame.setAttribute(
        "sandbox",
        sameOrigin
          ? "allow-scripts allow-forms allow-downloads"
          : "allow-scripts allow-forms allow-same-origin allow-popups allow-downloads",
      );
      frame.src = src;
    } else {
      frame.setAttribute(
        "sandbox",
        "allow-scripts allow-forms allow-downloads",
      );
      frame.src = src;
    }

    this.container.append(frame);
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
