# Changelog

## 0.7.5 — 2026-12-27

- Align pane-header action buttons across desktop and coarse-pointer (touch) devices: add `align-items: center` on `.pane-actions` and `.toolbar-actions`, `display: block` on `.icon`, symmetric vertical padding on `.pane-header`, and uniform `28×28 px` touch targets across all `.pane-actions` controls under `@media (pointer: coarse)` so `.pane-zoom` no longer overflows the `34 px` header row relative to its sibling buttons.

## 0.7.4 — 2026-12-27

- Fix **Take over here** / **Reconnect here** on iPadOS Safari: ignore overlay `<button>` taps in the shared mobile-keyboard `touchend` listener so focusing the hidden `<textarea>` does not open the software keyboard and shift `.terminal-resume` out from under the synthetic click, activate `.terminal-resume` directly on `touchend` as well as `click` (superseding any in-flight background retry and seeding `browser_viewer` immediately at pane mount), and refresh rotated or expired `__Secure-rexweb-session` cookies when browser workspace requests authenticate via Basic credentials (`X-Rexweb-Browser: 1`) so WebKit `wss://` handshakes recover without requiring a full page reload.

## 0.7.3 — 2026-12-26

- Add per-terminal-pane text zoom: **Ctrl++ / ⌘+** and **Ctrl+- / ⌘-** step the focused pane's font size (8–32 px, 14 px default), **Ctrl+0 / ⌘0** resets it, with matching command-palette actions. Only the focused pane refits; sizes persist per pane in the browser.
- Improve Rex API revision-12 compatibility for native clients such as Rex Rune ([#13](https://github.com/rcarmo/rexweb/issues/13)): include `config` (`generation` and `hash`) in `server.status` and `session.bootstrap`, `hash` and `diagnostics` in `hosts.list`, `revision` on `session.create` initial windows, `ui: ["terminal"]` on shell blocks, relative focus methods (`session.focus_next_window`, `session.focus_previous_window`, `session.focus_next_pane`, `session.focus_previous_pane`, `session.focus_direction`), `mouse` and `wheel` `block.event` forwarding, and `com.superlogical.terminal` schema fields (`write.bytes_written`, `input`, `modes`, `ports`, `clear`, `reset`, `size.owner`, `process.last_exit`/`user_id`, `program_status.msg`/`updated_at`, and `blob_read.id`/`data`).
- Repaint only the active visible viewport when reattaching to truncated terminal and Pi sessions: bound `ViewportSnapshot` to active screen coordinates `(0,0)..(cols-1,rows-1)` rather than formatting off-screen scrollback, skip superseded raw replay on alternate-screen and hidden-cursor/Kitty TUI resets (capping plain-shell cold replay to 128 KiB), stream off-screen cached Kitty image uploads (>256 KiB) after `ready`, suppress intermediate `positionInput` reflows during replay, and avoid signalling `SIGWINCH` when only cell pixel metrics change at identical grid dimensions.

## 0.7.2 — 2026-12-24

- Accept comma-separated `-public-url` origin allowlists and comma-separated `-tls-cert`/`-tls-key` SNI certificate pairs for dual LAN and Tailscale deployments. HTTP and WebSocket requests match `Host` against the configured origins and enforce strict per-host `Origin` checks, rejecting cross-host requests even between two allowlisted origins.
- Add CLI subcommand discovery and detailed help across `rexweb -h`, `rexweb help [command]`, `rexweb view -h` and `rexweb files -h` (`tree -h`), plus `-h`/`--help` output for `reload`, `blocks`, `skill` and `vendor`.

## 0.7.1 — 2026-12-24

- Add live directory typeahead find to the **Open file browser…** dialog (`GET /api/directories?q=...`). Matches are discovered with a bounded breadth-first walk beneath the pinned workspace descriptor without following symlinks (plus resolved external directories under `-isolation host`), ranked across exact names, prefixes, word boundaries, substrings and path-segment shorthands, with `↑`/`↓` selection, `Tab` drill-down completion and `Enter` open.

## 0.7.0 — 2026-12-23

- Add a WebGL2 B-Rep CAD viewer for `.step`/`.stp`/`.p21` and `.iges`/`.igs` models using vendored `stepwright` `0.1.0` WASM in a lazy Web Worker (`static/js/step-worker.js`), preserving smooth analytical surface normals and per-solid RGB `STYLED_ITEM` colours with orbit, pan, zoom, **Wire**, **Spin** and **Reset** controls.
- Add in-process Markdown and source-code viewers (`static/js/pierre-viewers.js`, `static/js/highlights.wasm`). Markdown panes render GFM tables, TeX math, SVG Mermaid diagrams, syntax-highlighted code fences and workspace-relative images and links; text files up to 2 MiB open in a line-numbered syntax viewer.
- Add an interactive directory browser and the `rexweb files [dir]` subcommand, which defaults to the invoking shell's working directory and accepts `--target` (`-t`), `--filter` (`-q`) and `--depth`. Clicking a file opens it in a sibling viewer pane (`⌘/Ctrl+Click` splits a new pane, `Alt+Click` re-roots into a subfolder, and clicking the directory pill edits the path inline), while `--reuse` preserves open file-tree blocks. Forward `tree`, `target_block`, `filter` and `depth` through `session.new_split` and `session.new_window`, and open a fresh directory descriptor for root `?tree=1` reads so repeated listings start at offset zero.
- Add the **Gruvbox Dark** and **Gruvbox Light** theme pair, theme the file browser (including stroke-outlined row icons), Markdown prose, Mermaid diagrams, fenced code blocks and standalone syntax viewers from the active palette (`--syntax-*`, `--code-surface`, `--source-surface`, `--ansi-*`), and display kind-specific SVG icons in viewer headers, tabs and the command palette.
- Refresh the 720p README walkthrough (`docs/rexweb-pane-layout-demo-720p.mp4` and `.gif`) for 0.7.0. The camera zooms into inline Kitty graphics, Mermaid, the STEP model, the file browser, highlighted code, theme changes, the Three.js scene and viewer handoff, over an original French-house score played on the SHRUB synth firmware, with its 909 drum kit and SOLINA string preset. `make demo-video` adds the score when `fm1-live` and a local SHRUB build with factory presets are installed (`FM1_EMU` and `SHRUB_PRESETS_FWSC`). Otherwise it records silently.

## 0.6.4 — 2026-12-23

- Set `allow="local-network-access"` on admitted cross-origin URL viewer `<iframe>` elements so Chromium can delegate Local Network Access permission when framing self-hosted LAN or loopback web applications. Workspace HTML and same-origin URL viewers keep their opaque-origin sandbox without local-network delegation.

## 0.6.3 — 2026-12-22

- Preserve inline Kitty images across tab switches, reloads and **Take over here** browser handoffs, including multi-megabyte renders in Pi and other alternate-screen TUIs that upload an image once and redraw by image ID after the upload has aged out of the 512 KiB PTY history ring. The server VT engine decodes PNG uploads up to 16 MiB (`8192×8192`, 16M pixels), retains up to 96 MiB of Kitty image data (96 MiB on desktop browsers, 32 MiB on mobile), sets default cell pixel geometry before a browser attaches, strips split APC tails and orphaned `m=1`/`m=0` continuations from truncated history, and replays active placements plus cached offscreen image IDs in `["kitty", …]` reset frames backed by a 48 MiB compressed wire cache.
- Pace live PTY reads when an attached browser falls 448 KiB behind and stage browser terminal writes through a UTF-8-safe FIFO (4 MiB in flight, 128 MiB staged), keeping multi-megabyte image bursts within the 512 KiB history ring and `ghostty-web`'s 8 MiB parser queue in Firefox, WebKit and Chromium.

## 0.6.2 — 2026-12-22

- Add `deploy/rexweb-shell`, a login-shell wrapper for host mode. It starts the account's login shell, so its startup files set `PATH`, and exports `PI_IMAGE_PROTOCOL=kitty`. `deploy/rexweb-user-host.service` now uses it through `-shell`, and explains that `Environment=` lines do not reach panes.

## 0.6.1 — 2026-12-22

- Allow `-isolation host` to use a workspace inside the account home, or the home itself. With `-workspace "$HOME"` (`%h` in a systemd unit), shells receive the real `HOME` and system `TMPDIR`, rexweb creates no `.home` or `.tmp` and leaves the home's permissions unchanged. Sandbox mode still refuses workspaces that overlap the home, and now suggests `-isolation host`. Add `deploy/rexweb-user-host.service` as an example user unit for this setup.
- Let `rexweb view` open absolute paths outside the workspace under `-isolation host`. Each such viewer serves only the file's directory and below. Sandbox refusals now name the workspace root.
- Show inline images in Pi and similar agents. Panes now set `GHOSTTY_RESOURCES_DIR` to an empty directory under `HOME`, so tools that detect image support from the environment use the Kitty graphics protocol. `TERM_PROGRAM` stays `rex`; start a new pane for existing shells to pick it up.

## 0.6.0 — 2026-12-22

- Add viewer panes (`io.github.rcarmo.rexweb.viewer.view`) for HTML with relative assets, images, SVG, video and audio with HTTP `Range`, PDF, directories and URLs. Workspace HTML runs in an opaque-origin sandboxed iframe behind per-viewer capability tokens, and watched files reload when they change.
- Add a built-in WebGL2 viewer for binary and ASCII `.stl` models with orbit, pan, zoom, **Wire**, **Spin** and **Reset**. It renders only while the model moves, caps the spin frame rate and lowers resolution on software GL, so Firefox stays responsive.
- Serve vendored `three@0.188.0` and selected addons to viewer HTML at `./_vendor/three/`, so agent-written pages can use Three.js offline.
- Add the `rexweb view`, `reload`, `blocks`, `skill` and `vendor` commands. Sandboxed shells reach a per-session `REX_SERVER` socket and receive a managed `rexweb` agent skill under `$HOME/.agents/skills` and `$HOME/.claude/skills`.
- Add `-viewer-policy` (`workspace`, `trusted-url` by default, `loopback-url`, `any-url`) to control which URLs viewers accept.
- Name the first session **Start** and new tabs **Group 1**, **Group 2** and so on.
- Hide terminal replay until the retained stream has been parsed, so switching tabs or reconnecting no longer scrolls through the buffer.
- Keep idle terminals connected after the browser tab has been hidden, and repaint the canvas on return instead of reconnecting and replaying the whole buffer.
- Redraw the reload icon. The README walkthrough now covers viewer panes and plays at 1.5× speed, and `make demo-gif` (`scripts/demo-gif.sh`) rebuilds its GIF preview from an MP4.

## 0.5.3 — 2026-12-22

- Restore Backspace, Delete and Enter handling for the iPad browser keyboard. iPadOS Safari can emit `keydown` without a matching `beforeinput` event when the shared hidden textarea is empty.

## 0.5.2 — 2026-12-21

- Copy the final Shift or Alt terminal selection during the trusted mouse-release event, so the complete selection reaches the system clipboard when selection callbacks run after the final drag move.

## 0.5.1 — 2026-12-21

- Generate embedded web assets before Go linting so `make check` passes from a clean checkout and release verification does not depend on local build output.

## 0.5.0 — 2026-12-21

- Fix terminal copy and paste for mouse selection, keyboard shortcuts and OSC 52, including Pi-like full-screen apps. Plain `Ctrl+C` clears a copied selection before a later press sends an interrupt.
- Restore complete alternate-screen redraws when returning to a tab or reconnecting without changing retained-stream offsets. Hidden cursors and large continuously repainting TUIs recover their expected state.
- Add pane-to-tab moves from pane headers and the command palette, including promotion to a new tab and custom tab names.
- Limit theme selection to six paired dark/light palettes. Terminal ANSI colours and workspace buttons, splitters, drop previews and mobile controls now use the same selected pair.
- Fix touch dragging of the shared mobile keyboard helper. A dedicated grip moves immediately; the full bar supports threshold dragging from buttons; and its position tracks the visible viewport during Safari keyboard panning. Automated browser coverage uses Chromium, WebKit and Firefox; physical iPhone validation remains separate.
- Standardise repository checks on Bun 1.5 with native `bun fmt`, `bun lint` and `bun check` commands.

## 0.4.2 — 2026-12-19

- Synchronise the browser terminal palette with rexweb's server-side VT state. Pi and other agent TUIs now receive OSC 10/11/4 colour replies, preserving their distinct message and tool-output backgrounds after launch, theme changes and reconnect.

## 0.4.1 — 2026-12-18

- Fix dragging a pane onto another tab: the tab preview no longer disappears when the pointer moves from the tab bar into the workspace, so the pane lands where you drop it.
- Show Rex's documented Mac shortcuts on the zoom button and in the command palette (`⇧⌘↵` for Zoom Pane, `⌥⇧⌘` + arrow for Move Pane).
- Replace the README screenshot with a 720p walkthrough. `make demo-video` re-records it.

## 0.4.0 — 2026-12-18

- Move panes to another tab or a new tab from the command palette. Drag pane headers to split edges, onto tabs, or between tabs. Directional pane swaps preserve the surrounding split sizes.
- Zoom a pane to fill its tab on desktop or mobile, then restore the original splits. Layout changes keep the same running shells and retained output.
- Support the official Rex CLI’s `rex move`, `rex swap`, and `rex zoom` for tiled panes in the same session.
- Add a browser favicon and mobile home-screen icons. Refresh the README workspace screenshot.

## 0.3.3 — 2026-12-15

- Use **Take over here** to reconnect to a pane held by another browser. The shell keeps running and retained output is replayed. Automatic retries do not take over a pane, and browser handoff never displaces a native Rex viewer.

## 0.3.2 — 2026-12-12

- Drop the app-name suffix from browser tab titles. The title still shows the active session and focused pane, with a bell prefix for unread alerts.

## 0.3.1 — 2026-12-12

- Show the active session and focused pane names in the browser tab title. Unread bells still prefix the title, and reconnects keep the last confirmed names until the workspace is available.

## 0.3.0 — 2026-12-12

- Keep the selected session and last confirmed layout when a browser request returns another session, fails, or arrives out of date. Warn when the browser reaches a different rexweb instance; a restart still ends in-memory sessions.
- Identify shared tab switches and offer a way back. Verify the workspace after an interrupted action without repeating the action.
- Retry terminal connections past the stale-viewer deadline, with a timeout for incomplete attachments. Repaint locally on ordinary tab returns and avoid sending resize signals to ordinary shells during replay.

## 0.2.8 — 2026-12-11

- Remember dismissed pane bells across reopened browser tabs. Reopening a pane running an app such as `btop` no longer brings back an old bell. New rings, including those missed while disconnected, still appear.

## 0.2.7 — 2026-12-11

- After one successful HTTPS Basic login, use a secure 12-hour browser session cookie for page requests and terminal reconnects. This avoids repeated prompts when Safari stops sending Basic credentials. Host and Origin checks are unchanged.

## 0.2.6 — 2026-12-11

- Restore alternate-screen mode when replaying truncated pane output. On returning to the browser or reconnecting, ask the running terminal app to redraw its screen without restarting it.
- Show a bell in the pane and browser title only when Ghostty reports a real bell. Rings missed while disconnected appear on return. Click the ringing pane to clear its indicator without clearing other panes.

## 0.2.5 — 2026-12-08

- Keep browser terminals attached while valid input, resize or heartbeat messages are arriving, even if WebSocket control pongs are missing. Silent peers still expire after 45 seconds.
- Log browser WebSocket keepalive and read failures without logging terminal data.
- Exercise application-only heartbeats and verify that the shell remains interactive past the read deadline.

## 0.2.4 — 2026-12-08

- The browser terminal stream now uses server-side WebSocket keepalives (15s control ping, 45s read deadline), matching the native rex streams. A viewer whose network died silently is reaped promptly and releases its pane attachment, so reconnects no longer wait for TCP retransmission to give up (minutes) while a stale 409 pins the pane.
- Benchmark timers now exclude setup work: the cached-metadata benchmark measures the ~200ns zero-alloc poll it guards instead of one-time engine setup, and the history-copy/attach-replay benchmarks no longer count their fill loops.
- `make race` enables cgo explicitly so the race detector runs on toolchains that default to `CGO_ENABLED=0`.

## 0.2.3 — 2026-12-06

- Fixed a repeated recompilation/re-instantiation of the server-side Ghostty VT module on every PTY read, cutting steady-state feed latency about 7x and per-feed allocations roughly in half.
- The browser poll now reuses cached terminal metadata when nothing changed, instead of re-copying and re-sorting VT state every 1.5s; the frontend also skips DOM rewrites when metadata is unchanged.
- Added allocation-budget, metadata-cache and no-reply regression tests to keep these properties covered.

## 0.2.2 — 2026-12-05

- Request a foreground-app redraw when truncated terminal history is replayed, fixing partially restored `btop` panes without restarting their processes.
- Added tab renaming through the command menu and double-clicking the active tab.
- Clear stale bell indicators when focusing or returning to a pane.
- Fixed Firefox modifier-click link activation by updating ghostty-web to open built-in URL and OSC 8 links within the native click task.

## 0.2.1 — unreleased

- Tagged release candidate; CI caught interference between the new bell test's output and fixed-row selection checks. Superseded by 0.2.2 without moving the tag.

## 0.2.0 — 2026-12-05

- Workspace actions render from their server response instead of waiting for two follow-up requests. Background refresh fetches the session list and selected layout together.
- Browser terminal streams batch output from retained history, so bursts of small PTY reads do not prematurely disconnect slow viewers. Reduced per-read work for terminal-mode detection.
- Fixed mouse selection drifting toward the bottom of a pane. Inactive pane cursors no longer blink.
- Restored mouse reporting for running terminal apps such as `btop` when a refresh or tab switch rebuilds the browser terminal from truncated history.

## 0.1.1 — 2026-11-23

- Added `-base-path` for serving the browser client under a reverse proxy URL prefix.
- Fixed desktop text input and IME positioning. Viewing the same pane in another tab now hands off the connection instead of competing for it.
- Updated wazero to 1.12.0 and Go supplementary modules; builds now require Go 1.26 or later.
- Added a three-pane workspace screenshot to the README and included it in release archives.

## 0.1.0 — 2026-11-13

- Keep the workspace aligned with Safari visual-viewport keyboard/accessory panning and resizing without overriding pinch zoom.
- Keep the entire shared input caret box inside the visible area and update its anchor after viewport layout changes.
- Added simulated accessory/docked-keyboard, pan-only, shared-focus and pinch-zoom regressions. Physical iPad confirmation remains pending.

## 0.1.0-preview.1 — 2026-11-13

- Isolated authenticated upload browser tests with native HTTP-auth credentials, including WebSocket challenges.
- Added opt-in WebGPU composition with Canvas fallback and retained VT/selection on device loss; GPU display validation remains unavailable locally.
- Added opt-in row-local RTL/BiDi with logical copy, visual rectangles, and mapped cursor/IME, search, hyperlinks and mouse reporting.

- Added resolved Kitty image geometry/layers, owned content-generation caching and bounded animation lifecycle support.
- Added bounded server PNG decoding for authoritative image acknowledgements.

- Integrated core-anchored rectangular selection and physical-pixel font/grid metrics with fractional-DPR browser checks.

- Added bounded case-sensitive, whole-word and linear-time regex search with asynchronous results and correct wrapped/Unicode cell mapping.

- Added opt-in authenticated image/file uploads with confined atomic storage, limits, clipboard/drop and file-picker path paste.

- Added server-derived status/title/cwd badges, default-shell prompt marks and focused prompt navigation.
- Made server VT query replies authoritative to avoid duplicate browser replies.

- Added authoritative server-side Ghostty VT state, native Rex capture/pagination, and secure text/HTML/VT exports.

- Added focused-pane search, cursor-anchored shared IME/native Copy, and cooperative replay-safe output parsing.
- Updated the renderer to cached ABI-manifest-driven layouts and compatibility checks.

- Added synchronized output and canvas recovery; fixed application wheel routing, URL parentheses and event-listener disposal.

- Updated ghostty-web and its official Ghostty 1.4.1-dev core; rebuilt with Zig 0.17.0.

- One foreground service with embedded frontend, web/rex/both modes and a private local Rex socket.
- Built-in Linux namespace shell sandbox, explicit full-account host mode and fail-closed shell setup.
- Remote web password/TLS/Origin policy and explicit anonymous native networking.
- Graceful HTTP/WebSocket shutdown, systemd examples and static ARM64/AMD64 releases.
- Linux termios, Rex target resolution/block descriptions and official CLI interoperability tests.
- Linux CI, integration/security smoke and extracted-single-binary release verification.
- One shared mobile keyboard with focused-pane paste/IME handling and bounded Unicode input frames.
- Normalised CRLF in native Rex paste events.
- Removed detached gateway autostart; service restarts now end sessions.


## 0.1.0-preview.1

Initial preview:

- Go session daemon with sandboxed PTYs, private workspaces and explicit shell environments.
- Automatic daemon startup, a default shell, and persistent sessions across gateway restarts.
- Bun frontend using webterm and Ghostty, with sessions, tabs, nested splits and live resizing.
- Rex-inspired controls, a session switcher, a command palette and system light/dark appearance.
- Byte-offset reconnects and a bounded PTY replay buffer.
- An optional loopback endpoint implementing the tested revision-12 Rex client subset.
- MIT project licence, retained third-party notices, macOS CI, and Apple Silicon and Intel release archives.

The preview requires macOS `sandbox-exec`. It retains sessions in memory and supports one live viewer per pane. See [README.md](README.md) for native-client limitations.
