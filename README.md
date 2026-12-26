# rexweb

rexweb runs Linux terminals in your browser. The browser and compatible Rex
clients share the same sessions, tabs and panes. It runs as a normal user in
the foreground, either directly or under systemd.

[Download for Linux ARM64 or AMD64](https://github.com/rcarmo/rexweb/releases/latest).
The single Go binary includes the web client and its assets.

[![A walkthrough of rexweb 0.7.0 showing a live Kitty-graphics shell, interactive file tree, Markdown with Mermaid and syntax highlighting, 3D STEP CAD model and theme switching, followed by zooming, swapping and dragging panes across tabs and browser handoff](docs/rexweb-pane-layout-demo-720p.gif)](docs/rexweb-pane-layout-demo-720p.mp4)

The animation is a lower-frame-rate preview of the [720p MP4 walkthrough](docs/rexweb-pane-layout-demo-720p.mp4).

The client uses [webterm](https://github.com/rcarmo/webterm) and Ghostty WASM.
rexweb is independent of Superlogical Rex and does not bundle its executable.

## Build and run

I find Go quicker to work in. The `rust` branch is a port and may differ.

To build from source, install Go 1.26 or later, Bun 1.5 or later, Git and make:

```sh
make install-dev
make build
bin/rexweb
```

Open <http://127.0.0.1:8080>. To run a downloaded binary, you need Linux, a
shell (`/bin/sh` by default), system tools and unprivileged user namespaces.
The binary works from any directory. You need neither Go nor Bun at run time.

Closing a browser tab leaves its shells running. On reconnect, each pane can
replay up to 512 KiB of output. **Stopping or restarting rexweb ends the shells
and discards their layouts and output.** Workspace files remain on disk. Set
`-workspace` to reuse a private directory outside the service account's home.
By default, rexweb creates a temporary directory and logs its path at startup.

Each pane allows one live viewer. Use **Resume terminal in this tab** if the pane
is open in another tab of the same browser. From a different browser or device,
use **Take over here**. This moves the connection without restarting the shell
or resending input. Automatic retries never take over, and browser takeover
cannot disconnect a native Rex viewer.

## Pane layout

- Click **Move pane to tab** in a pane's header, or use **Move Pane to Tab…**
  and **Move Pane to New Tab** in the command palette. Pick an existing tab to
  place the pane to the right of that tab's focused pane, or type a name to
  promote the pane into a new tab.
- Use **Move Pane Left/Right/Up/Down** to swap with a neighbour. On Mac, use
  **Shift–Option–Command–arrow**.
- Drag a pane header to a highlighted split edge, onto another tab, or between
  tabs to make a new one. On Mac, you can also Command-drag the pane body.
  Hover over a tab to preview it without switching the shared active tab.
  Press Escape to cancel. On touch screens, use the palette.
- Use **Zoom Pane** to fill the tab or **Restore Pane** to bring back the splits.
  On Mac, toggle with **Shift–Command–Return**. On a phone, tap the pane's zoom
  button. The other shells keep running.

## Viewer panes

Open HTML pages (including relative CSS, scripts and images), Markdown documents
(with Mermaid SVG diagrams, TeX math and syntax highlighting),
`.step`/`.stp` and `.iges`/`.igs` B-Rep CAD models and binary or ASCII 3D `.stl`
meshes (with orbit, pan, wheel zoom, **Wire**, **Spin** and **Reset**),
PNG/JPEG/WebP/GIF/AVIF images, SVG diagrams, MP4/WebM/Ogg video and audio,
PDFs, or an interactive file tree (`--tree` or any directory without
`index.html`, clicking files to preview them in another pane) in a viewer pane
(`io.github.rcarmo.rexweb.viewer.view`):

```sh
rexweb files ./src --target "$preview_block" --depth 1
rexweb view README.md
rexweb view report.html
rexweb view assembly.step
rexweb view part.stl
rexweb view plots/latency.svg --split below --ratio 40 --no-focus
rexweb view docs/spec.pdf --tab "Spec"
rexweb view dist/index.html --reuse
rexweb reload
rexweb vendor
```

Files must be inside the workspace. With `-isolation host`, absolute paths
elsewhere also open; the viewer serves only that file's directory and below.

You can also choose **Open viewer…** in the command palette. Workspace HTML runs
in an opaque-origin sandboxed iframe and can import vendored `three@0.188.0`
offline from `./_vendor/three/three.module.js` and `./_vendor/three/addons.js`
(`OrbitControls`, `STLLoader`, `STLExporter`, `OBJLoader`, `GLTFLoader`,
`PLYLoader`, `RoomEnvironment`). Video and PDF routes support HTTP `Range`
requests, and workspace files reload automatically when modified. `-viewer-policy`
(`trusted-url` by default, or `workspace`, `loopback-url`, `any-url`) controls
whether HTTP(S) URLs are accepted. Coding agents started inside a workspace
receive a pre-seeded `rexweb` skill under `$HOME/.agents/skills/rexweb/SKILL.md`
and `$HOME/.claude/skills/rexweb/SKILL.md`.

With the official Rex CLI, use `rex move BLOCK_ID right ANCHOR_ID`,
`rex swap BLOCK_ID OTHER_ID`, or `rex zoom`. Move and swap work on tiled
panes in one session, including across tabs. They keep the shells and output.

## Search and input

Use **Ctrl+F / ⌘F** to search the focused pane, including its loaded history.

Use **Ctrl++ / ⌘+** and **Ctrl+- / ⌘-** to zoom the text size of the
focused terminal pane only (8–32 px, 14 px by default); **Ctrl+0 / ⌘0**
resets it. The pane refits its grid, other panes and the workspace chrome
keep their size, and the choice is remembered per pane in the browser. The
same actions are in the command palette as **Increase/Decrease/Reset Text
Size**.
Press Enter for an older match, Shift+Enter for a newer one, and Escape to close.
Search supports case-sensitive, whole-word and regular expression modes. It
caps queries at 1,024 characters and shows `+` when a count is partial. See
[SPEC.md](SPEC.md) for search limits and syntax.

Alt-drag selects a rectangle. Shift or Alt lets you select text in programs that
use the mouse. Copy uses the current selection. Paste sanitises text and supports
bracketed paste. On mobile, one keyboard follows the focused pane's cursor, even
when Safari moves or resizes the visible area. Pinch zoom stays available.

## Themes

The toolbar theme button and command palette provide seven dark/light pairs:
GitHub Dark and GitHub Light (the automatic system default), Monokai Pro and
Alucard, Solarized Dark and Solarized Light, Nord and Nord Light, Catppuccin
Mocha and Catppuccin Latte, Gruvbox Dark and Gruvbox Light, and Cappuccino and
Crema. Theme changes update the workspace chrome, file-tree icons, Markdown and
Mermaid diagrams, syntax-highlighted code, Ghostty renderer and server VT colour
replies (`OSC 10`, `OSC 11`, `OSC 4`) without restarting shells.

## Optional rendering modes

Both modes are off by default. Change them in the command palette or use
`?renderer=webgpu` and `?bidi=1`. Join the options with `&`. Reloading
reconnects to the same session.

- **Try WebGPU compositor (reload):** requires HTTPS or localhost and a
  supported browser. Canvas draws the text; the GPU combines the layers.
  rexweb falls back to Canvas if the GPU is unavailable or fails. GPU display
  output has not been tested on the development host.
- **Enable RTL/BiDi (reload):** reorders text within each row. Copy keeps text
  in logical order. This mode does not shape Arabic letters or lay out text
  across rows. Leave it off if the terminal program handles its own layout.

rexweb supports Kitty graphics. Panes set `GHOSTTY_RESOURCES_DIR` so that
agents such as Pi, which detect image support from the environment, show
images inline. See [SPEC.md](SPEC.md#resolved-image-frames) for image limits
and how rendering works.

## Images and files

Uploads are off by default. Enable them with a web password:

```sh
rexweb -mode both -uploads -password-file /private/config/web-password
```

Choose **Upload files…**, paste a clipboard image, or drop files onto a pane.
rexweb saves each file under a generated name in the workspace and pastes its
quoted path into the pane without pressing Enter. Remove saved files when you
no longer need them.

Limits: 16 MiB per file, eight files per paste or drop, and four uploads at a
time. Uploads require a login and matching Origin, even on loopback. rexweb
removes partial files and never overwrites an existing file or retries a failed
upload. See [SPEC.md](SPEC.md#web-imagefile-uploads) for the upload rules.

## Program status and prompts

Panes show titles, working directories and progress when programs report them.
Rex `title`, `pwd` and `program_status` read the same data. The browser tab
title shows the session and focused pane, with a bell for unread alerts. The
server answers terminal colour queries from the browser palette, so coding agents
keep distinct message and tool-output backgrounds.

Use **Previous prompt** and **Next prompt** in the palette to jump between
recorded prompts. The default sh, bash and zsh setups add OSC 133 prompt marks.
Shell startup files can replace these settings. Jumping sends no shell input.

## Capture and export

Use the palette to export the focused pane as text, HTML or VT. The server
tracks the screen and scrollback even with no viewer. The Rex CLI can capture
the same output:

```sh
rex -S /run/user/1000/rexweb/session.sock --autostart=false capture -s work --trim
```

Scrollback is limited to 2,000 lines or 16 MiB per pane, and exports to 4 MiB.
HTML exports work offline, block scripts and remove unsafe links. See
[SPEC.md](SPEC.md#authoritative-capture) for export formats and limits.

## Choose listeners

```sh
# Browser and private Unix socket (default).
rexweb -mode web

# Rex over TCP and the private Unix socket, with no browser listener.
rexweb -mode rex -rex-listen 127.0.0.1:7297

# Browser and Rex over TCP, sharing sessions.
rexweb -mode both -listen 127.0.0.1:8080 -rex-listen 127.0.0.1:7297
```

The private Rex socket has mode `0600` and defaults to
`$XDG_RUNTIME_DIR/rexweb/session.sock`. If `XDG_RUNTIME_DIR` is unset, rexweb
uses the user's cache directory. Set `-session-socket /absolute/private/path/session.sock`
to run another instance. A lock keeps two instances from replacing the same socket.

Install the official Rex CLI separately. Replace the socket path below with yours:

```sh
rex -S /run/user/1000/rexweb/session.sock --autostart=false ls
rex -S /run/user/1000/rexweb/session.sock --autostart=false new work
rex -S /run/user/1000/rexweb/session.sock --autostart=false split -s work
rex -S /run/user/1000/rexweb/session.sock --autostart=false send -s work 'ls'
rex -S /run/user/1000/rexweb/session.sock --autostart=false send-key -s work enter
```

With native TCP enabled, add `http://127.0.0.1:7297` as a remote host in Rex.app.
Clients must support Rex API revision 12. Close the browser tab before opening
the same pane in Rex. Closing the pane itself ends its shell. rexweb does not
support native stream resume, floating panes, Lua, command layouts or multi-user
login. See [SPEC.md](SPEC.md#native-rex) for the supported methods.

## Reverse proxy URL prefixes

```sh
rexweb -base-path /terminal/ -public-url https://terminal.example
```

Open <https://terminal.example/terminal/>. The prefix defaults to `/` and must
begin and end with `/`. Keep it on HTTP requests and WebSocket upgrades. Route
both to the same rexweb process; separate processes do not share sessions.
This setting leaves native Rex paths and frame policy unchanged. A trusted
embedding gateway may set its own frame policy after authenticating the request.

## If a workspace disappears

rexweb keeps the selected URL and last confirmed layout if it cannot verify a
session. Check the session picker and tabs. If another client switched tabs,
use **Return to…** to go back.

A different instance ID can mean a restart or a proxy sending requests to
another process. Check `journalctl --user -u rexweb` around the interruption
(omit `--user` for a system service). Compare the IDs in the `Ready:` lines
and look for a shutdown or crash. A stopped service cannot recover its shells.

## Remote access

Prefer SSH forwarding. Run rexweb in `-mode both` on the server, then run this
on your computer:

```sh
ssh -N user@server -L 8080:127.0.0.1:8080 -L 7297:127.0.0.1:7297
```

Open <http://127.0.0.1:8080> in the browser or use `http://127.0.0.1:7297` in
Rex. You can forward the private Unix socket instead for native use. Local
users who can reach the TCP ports can use them unless the web listener requires
a password. Only the socket owner can use the Unix socket.

For direct web access, use a dedicated hostname, a valid certificate and a
private password file:

```sh
umask 077
openssl rand -base64 32 > /private/config/web-password
rexweb -mode web -listen 0.0.0.0:8443 \
  -public-url https://terminal.example:8443 \
  -password-file /private/config/web-password \
  -tls-cert /private/config/fullchain.pem -tls-key /private/config/key.pem
```

Log in as `rexweb` with the password in the file. HTTPS login sets a 12-hour
cookie for page requests and terminal reconnects. A restart invalidates it.
Clients can also use HTTP Basic authentication.

Set `-public-url` to the external HTTPS origin (or a comma-separated list of
origins when reachable under multiple LAN/VPN hostnames or addresses), including
the port if needed. `-tls-cert` and `-tls-key` likewise accept comma-separated
certificate/key pairs matched by SNI. rexweb checks Host and exact per-host
Origin against `-public-url`. Restart after changing the certificate
or password files. Use `-allow-insecure-http` only behind a trusted proxy that
terminates TLS. Forward Host, Origin, Authorization, cookies and WebSocket upgrades.
rexweb does not trust forwarded identity headers.

**Never expose anonymous native Rex to the public internet.** Native Rex has no
password authentication. Binding outside loopback requires `-allow-anonymous`,
which gives every reachable client full access. Prefer SSH or use a trusted VPN
with access controls. The TLS flags encrypt both listeners but do not authenticate
native clients.

## Shell permissions

The default `-isolation sandbox` gives shells access to the workspace and
read-only system tools, with no network access. rexweb refuses to start if
unprivileged Linux user namespaces are unavailable. Recent Ubuntu releases may
need a local policy allowing them.

Use host mode only if the terminals need the service account's files, tools
and network access:

```sh
rexweb -mode both -isolation host -workspace /srv/private/rexweb-work
```

**Host mode gives every connected client the service account's permissions.**
Both modes use a limited environment and workspace-local `.home` and `.tmp`.
They do not inherit service secrets or your usual shell startup files. In host
mode the workspace may also be inside your home or be your home itself:

```sh
rexweb -isolation host -workspace "$HOME"
```

With `-workspace "$HOME"`, shells get your real `HOME` (so your usual dotfiles
and agent settings apply), the system `TMPDIR`, and no `.home` or `.tmp`
directories; `rexweb view` opens anything under your home. The default sandbox
still refuses any workspace inside the account home. rexweb
refuses to run as root. Sandbox panes share workspace files; they are not
separate security boundaries. See [SECURITY.md](SECURITY.md).

## systemd

For a dedicated system service, use the unit in [deploy/](deploy/):

```sh
sudo useradd --system --home-dir /var/lib/rexweb --shell /usr/sbin/nologin rexweb
sudo install -m 0755 bin/rexweb /usr/local/bin/rexweb
sudo install -m 0644 deploy/rexweb.service /etc/systemd/system/rexweb.service
sudo systemctl daemon-reload
sudo systemctl enable --now rexweb
journalctl -u rexweb -f
```

The unit keeps the socket in `/run/rexweb`, the account home in `/var/lib/rexweb`
and workspace files in `/var/lib/rexweb-work`. Run the Rex client as the service
account to use its private socket. Use `systemctl edit rexweb` to change
`ExecStart`. Stopping the unit also stops the shells.

For a personal server, install the binary at `~/.local/bin/rexweb` and
`deploy/rexweb-user.service` as `~/.config/systemd/user/rexweb.service`. Run
`systemctl --user enable --now rexweb`. Its workspace is `/var/tmp/rexweb-UID-work`.
To give its shells your own home, dotfiles, tools and network instead, install
`deploy/rexweb-user-host.service` as `~/.config/systemd/user/rexweb.service`
and `deploy/rexweb-shell` as `~/.local/bin/rexweb-shell`:

```sh
install -m 755 deploy/rexweb-shell ~/.local/bin/rexweb-shell
install -m 644 deploy/rexweb-user-host.service ~/.config/systemd/user/rexweb.service
systemctl --user daemon-reload && systemctl --user restart rexweb
```

The unit runs `-isolation host -workspace %h -shell %h/.local/bin/rexweb-shell`.
rexweb starts panes with a small fixed environment, so `Environment=` lines in
the unit do not reach them. The wrapper starts your login shell (so `~/.profile`
and similar files set `PATH`) and exports `PI_IMAGE_PROTOCOL=kitty` for Pi.
Pi still hides images inside tmux or screen. systemd expands `%h` to your home but
does not expand `$HOME`. The unit listens for the browser only; add `-mode both`
if you also need native Rex over TCP.
Use `loginctl enable-linger` to keep it running after logout.

## Verify and package

```sh
make check                  # TypeScript, Go vet and unit tests
make race                   # Go race detector
make browser-smoke          # Chromium workspace, input and reconnect tests
make input-browser          # Desktop text input and viewer handoff
make cross-browser          # Firefox and WebKit rendering and BiDi tests
make smoke                  # Linux isolation, terminals, Rex and web authentication
REX_REFERENCE_BIN=/path/to/rex make smoke  # Also test the official CLI
make release                # Build and smoke-test Linux ARM64 and AMD64 archives
make demo-video             # Record the 720p walkthrough MP4 and GIF (needs ffmpeg)
make demo-gif               # Rebuild the GIF from an MP4 (DEMO_MP4, DEMO_GIF_FPS)
```

Install Playwright's browsers before running the browser tests. Use `-version`
for build information, `-help` for flags and `-web-dir` to supply a local web
build. See [RELEASING.md](RELEASING.md) for the release checks and
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled components. Project
code uses the [MIT licence](LICENSE).
