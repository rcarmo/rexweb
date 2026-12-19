# Linux service contract

## Process and persistence

One foreground process owns the session Store, PTYs, private Unix listener and selected TCP listeners. `-mode web` enables browser TCP, `-mode rex` enables native TCP, and `-mode both` enables both. The private local Rex socket is always present. Each pane also owns an isolated Ghostty VT module in a shared pure-Go WASM compilation cache. Default addresses are loopback. All selected listeners must bind successfully; a startup error exits nonzero and releases already-opened listeners. A socket lifetime lock prevents concurrent service instances on the same socket. Regular files are never replaced as stale sockets.

SIGINT/SIGTERM closes HTTP servers, hijacked WebSockets and panes. Shells and layouts survive client disconnects. They do not survive service termination. Workspace files persist, and `-workspace` allows a stable location across service restarts. A fresh service starts one default shell.

## Sessions and streams

The Store owns session labels, ordered window tabs, nested binary horizontal/vertical splits, ratios and focus. Browser state handles presentation, selection and the last consumed stream byte offset. `GET /api/sessions?session=...` returns the session list and selected view together; successful browser mutations return that same workspace snapshot alongside their existing result fields, without requiring a follow-up fetch. Each pane has a PTY, one live viewer and 512 KiB of retained output. Panes that exit retain output until closed.

Browser workspace snapshots identify the server Store with an opaque `instance_id` and report `selected`, `empty`, or `missing`. A missing explicit session is never replaced with the default. The browser keeps the requested URL and last verified layout on an unavailable, stale or mismatched response and blocks terminal input and layout actions until it can verify the selection. A confirmed create or end action can change the selection. Browser actions can include the instance ID to reject stale operations routed to a different Store. Requests time out; uncertain mutations are reconciled by reading, not retrying the mutation. Active window focus remains shared; the browser identifies changes made by another client and offers a return action when the previous tab still exists.

Browser attachment sends `stream` metadata, retained binary bytes, `ready`, and live bytes. A valid retained offset resumes without duplication; offsets outside retention reset the renderer. On a reset with truncated history, the browser restores the active alternate screen and mouse reporting modes before replay, even if the startup bytes aged out. After a successful browser upgrade and truncated alternate-screen replay, the server can notify the PTY foreground job with SIGWINCH. Failed upgrades and ordinary shells do not receive synthetic resize signals. After replay or return to the foreground the browser refits and repaints locally. An ordinary return or valid-offset reconnect at unchanged dimensions does not signal the foreground process. Real PTY resizes and native attachments are unchanged. Browser writers pull ordered frames of up to 32 KiB from retained history, with no per-PTY-read queue. A viewer detaches if its next byte falls out of retention or a socket write times out. Native streams retain their bounded ordered output/resize queue. Browser input is suppressed while replaying and discarded on disconnect. Output parsing is ordered and time-budgeted; consumed offsets advance only in parser completion callbacks. Input readiness and replacement transports wait behind parser barriers, so a disconnect during queued replay cannot claim bytes not yet consumed. Parser failure resets the renderer and resumes from a fresh retained replay. An active browser viewer retries with capped backoff past the server's 45-second stale-peer deadline and times out an attachment that never becomes ready. A paused viewer still requires an explicit handoff. The bundled frontend retains the upstream webterm lifecycle and Ghostty renderer.

An explicit browser handoff uses a same-origin WebSocket upgrade with `takeover=1`. Only a successful upgrade may replace the current browser viewer; native viewers are never preempted. The server sends close code `4001` to the old browser, which waits for user action instead of retrying. The new viewer uses the normal replay path, and the previous attachment loses input and resize access without ending the PTY.

Tiled pane zoom changes presentation, not the underlying split tree. A tab reports its zoomed pane as `zoomed_block_id` at API revision 12. The browser hides the other panes without unmounting their terminals. Browser layout actions may carry `layout_revision` to reject a stale intent without changing the layout. `move-block-to-new-tab` is a browser-only atomic promotion operation; it inserts before the `before` window ID or appends if omitted. It moves the existing leaf without starting another shell or altering the native `session.new_window` contract. Drag previews are browser-local. A direct tab move splits to the right of that tab’s focused pane; a pane drop splits at the nearest edge and uses half of its target. Directional swaps choose the pane with the greatest shared-edge overlap, breaking ties by layout order.

## Native Rex

Both the Unix socket and native TCP use `rex.control.v1` at `/api/control`, with API revision 12, and ticketed `rex.data.terminal.v1` at `/api/data`. New streams receive a blank Ghostty snapshot followed by retained bytes and live output. Tickets are single-use, expire after 60 seconds and require a live originating control connection. Native data-stream resume is unsupported; reopen with a fresh ticket.

Supported control methods:

- `server.version`, `server.status`, `server.whoami`, `hosts.list` (empty), `client.keymap`, `client.set_label` (no-op), `block_creator.list`.
- `session.list`, `session.attach`, `session.detach`, `session.attach_all`, `session.bootstrap`, `session.view`, `session.create`, `session.destroy`, `session.set_label`.
- `session.new_window`, `session.close_window`, `session.set_window_label`, `session.focus_window`, `session.focus_block`, `session.new_split`, `session.resize_pane`, `block.close`.
- `session.move_block`, `session.swap_blocks`, `session.zoom_block` for tiled panes in one session, excluding detached and floating panes. `/api/help` publishes these three method schemas. Layout operations keep existing pane IDs and PTYs.
- `session.own_block`, `session.disown_block`, `data.connect`, `client.key`, `block.event`, `block.method` and creator-qualified terminal methods.
- `target.resolve` for sessions, windows and blocks, including exact IDs, labels, window positions, suffixes and ambiguity reporting.
- `session.describe_block`, `session.list_blocks` with terminal metadata for CLI input commands.

Terminal methods: write, resize, size, input_mode (Linux TCGETS), title (empty), pwd (initial workspace), process (initial shell metadata), program_status (empty), set_theme (no-op). Paste, focus events and basic key encoding are supported. These metadata methods do not inspect arbitrary foreground processes or reconstruct a terminal screen.

Creation accepts one initial shell tab; custom command layouts and initial input are rejected. Floating panes, Lua, target completion, full discovery/help, downloads and native file-transfer automation, native stream resume and multi-user login are outside this subset. Unknown methods fail explicitly. Revision 13 is not advertised.

## Security and verification

Default shell isolation uses Linux namespaces and fails closed. Host isolation is a deliberate full-account option. Remote web requires password authentication and a fixed public origin. Remote native TCP requires anonymous-access opt-in. See [SECURITY.md](SECURITY.md) for precise boundaries.

Run `make check`, `make race`, `make smoke` and `make release`. Smoke tests cover execution from an empty directory, embedded assets/WASM, sandbox file/network/socket denial, capability drop, PTY resizing, reconnect offsets, nested splits, native wire streams, shared layouts, mode selection, web authentication and shutdown. Set `REX_REFERENCE_BIN` for optional official CLI tests over both native transports.

## Browser search and shared input

The focused-pane search uses the core's literal search over the active screen and loaded history, with ASCII case folding, a 1024-character query limit, result counts and a selected-match highlight. It owns a separate decoration layer and frees native handles when panes reset or close. Switching panes clears the former target's highlight. Search never supplies terminal input or searches other sessions. Optional case-sensitive, whole-word and regex modes use cooperatively built text/cell snapshots and RE2JS linear-time matching, with generation cancellation and explicit pending/error/truncated result fields. Limits are 500,000 cells/1 MiB text and 10,000 matches. Historical soft wraps and complete combining graphemes map back to terminal cells; unsupported syntax is rejected.

Mobile input remains a single shared textarea/keybar. Its anchor follows the focused pane's cursor and stays within the visible viewport. Native clipboard staging is user-initiated, uses the current selection, and clears staged text after Copy or subsequent input. No background clipboard reads are performed.

## Authoritative capture

The server embeds the same Ghostty WASM as the browser bundle and executes it through wazero, without CGO or an external runtime. Each pane has an independent module with a 64 MiB memory cap and bounded calls; output is fed before publication. Native `format`/`blob_read` and the browser capture endpoint read this state without requiring a viewer. Browser command-palette exports support text, HTML and VT. Captures cover the active screen and its retained history (2000 lines/16 MiB, page-granular pruning), with a 4 MiB export cap. Native chunks obey encoded JSON limits; at most 4 MiB of temporary blobs is retained per pane. HTML export is sanitised and supplied with an offline CSP.

The browser sends its active foreground, background and 16-colour palette once when the stream becomes ready and again when the colour scheme changes. The server applies those values to the pane's VT state without writing terminal input. OSC 10, 11 and 4 queries then report the same colours as the renderer, including after reconnect. The server is authoritative for replies, and the embedded browser sets emitTerminalResponses=false to prevent duplicate replies. Capture does not imply service-restart session persistence or a stable native snapshot wire format.

## Program and prompt effects

The server records bounded OSC 7501 statuses and reported title/pwd using Ghostty callbacks. HTTP session views carry a separate terminal_metadata extension for browser badges, leaving native Rex session-view shapes unchanged. Native program_status/title/pwd read the same metadata. Records and prompt events are cleared on VT reset; process exit and VT failure are reflected in browser state.

Ghostty's bell callback increments a pane-lifetime counter in browser terminal metadata. BEL bytes that terminate OSC sequences do not increment it. The browser marks each unacknowledged pane and prefixes the page title if any pane in the selected session has an unacknowledged bell. This includes bells received without a viewer. Clicking a pane acknowledges only that pane. The browser retains the acknowledgement across reloads and reopened tabs when site storage is available.

Default supported shells receive OSC 133 PS1 hooks. Browser Previous/Next prompt navigation uses the client's core marks, temporarily reading core scroll positions and restoring the live viewport before updating external scroll state. No shell input is emitted.

## Web image/file uploads

`-uploads` plus password authentication enables one-file multipart POST uploads. The initiating session/pane must exist. The generated workspace name, detected MIME, size and absolute path are returned as JSON. Storage is rooted in a pinned directory descriptor, with no-follow/exclusive creation, complete-request validation and no-replace atomic commit. Partial files are removed. Browser clipboard/drop/file-picker integrations upload at most eight files sequentially and paste quoted paths without Enter into the initiating live pane. Limits are 16 MiB/file, four server requests and two minutes/request. No automatic retry or uploaded-file serving is provided.

## Resolved image frames

Client image snapshots use the shared render state's resolved rectangles/layers/crops and native content generations. Owned pixel caching is bounded to 64 MiB; borrowed WASM views are not retained. Terminal-owned animation scheduling cancels on reset/disposal/suspension, respects DEC holds and uses bounded deadlines. Canvas clips image layers to repainted rows to avoid stale retransmission and alpha accumulation. Server VT image storage is bounded to 16 MiB with a host PNG decoder limited to 8 MiB input/4096 dimensions/4 million pixels, and remains the source of protocol acknowledgements.
