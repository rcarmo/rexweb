# Security

rexweb is a single-account Linux terminal service. Anyone admitted to it can control all its sessions. It has no tenant separation or per-session authorisation. It has not received an independent security audit.

## Shell boundary

The default namespace sandbox requires an unprivileged Linux account and user namespaces. Each helper creates user, mount, network, PID, IPC and UTS namespaces. It maps that account to namespace UID/GID 0, binds system tools read-only, mounts a PID-namespace-local procfs, exposes minimal devices and the pane's PTY, and binds the private workspace read-write. The rest of the root filesystem is a read-only tmpfs. The helper chroots, sets no-new-privileges, drops bounding/effective/permitted/inheritable capabilities, and execs the shell. No privileged helper or external sandbox executable is needed.

The host home, runtime directory and unrestricted service socket are absent. Shells receive an allowlisted environment with a workspace-local HOME/TMPDIR, `REX_SESSION`, `REX_BLOCK`, a read-only `/run/rex/rexweb` CLI bind-mount and a per-session `/run/rex/bus.sock` control socket. That scoped socket permits only layout and `io.github.rcarmo.rexweb.viewer` operations inside its own session; it refuses cross-session requests, session creation or destruction, terminal creation or closure, and terminal input or capture. New network namespaces have no configured network. Panes share the workspace and must be mutually trusted. Files or credentials deliberately placed in it are available to all panes. System trees such as `/usr` must not contain secrets. A kernel vulnerability can compromise namespace isolation; keep the host patched. There is no seccomp syscall filter or per-pane resource quota. Systemd resource limits apply to the service as a whole.

Startup probes the sandbox before binding listeners. A per-pane exec-status pipe rejects failed helper setup before admitting the pane. Unsupported namespace/mount policies fail closed. There is no automatic fallback to host mode. `-isolation host` explicitly disables the shell boundary, logs a warning, and grants the service account's full file/network permissions. Its workspace and environment remain private by default, but programs can access that account's other resources.

The service refuses root. Use a dedicated account for shared access. The systemd units use KillMode=control-group, so stopped services also terminate background jobs. Outside systemd, host-mode shutdown closes the PTY and kills its shell; detached descendants can outlive it. Sandbox PID namespaces end when their shell exits.

## Listeners

- The local Unix socket is 0600 in an owner-controlled 0700 directory. Its lifetime lock prevents competing instances from replacing it. The socket exposes the native Rex API; possession of it is service access.
- Web TCP defaults to loopback. Non-loopback web binds require a private password file, explicit external origin and TLS, or explicit HTTP opt-in for a trusted TLS-terminating proxy. Static assets, APIs and WebSocket handshakes require Basic credentials or a valid HTTPS session when a password is configured. Use long random passwords. Password rotation requires a restart.
- A successful HTTPS Basic login on the entry page issues a host-only `Secure`, `HttpOnly`, `SameSite=Lax` cookie scoped to `-base-path`. It contains no password. Sessions expire after 12 hours or a service restart and are not accepted on plain HTTP. Use a dedicated hostname: browsers do not scope cookies by port.
- Web requests enforce Host; mutations and terminal upgrades also require the exact matching HTTP(S) Origin. Browser terminal routes are allowlisted. Cross-origin native browser requests are rejected.
- Native TCP is opt-in. Non-loopback binds require `-allow-anonymous`. This endpoint has no password authentication and grants all reachable clients service access, even if TLS is enabled. Restrict it with SSH or a trusted VPN/firewall. TLS alone supplies transport encryption, not client authorisation.
- Loopback TCP is accessible to other accounts on the machine. Configure a web password even locally when that matters; use only the private Unix socket for native access on a shared host.

Do not expose an anonymous Rex endpoint to the public internet. Reverse proxies must preserve Host, Origin, Authorization and cookies, support WebSocket upgrades and prevent unauthorised bypass. The service never trusts X-Forwarded-* identity headers.

Terminal output is untrusted. Keep the pinned Ghostty security fixes. Do not log terminal input/output, passwords, authentication headers or reconnect/data tickets. Native tickets are one-use, expire after 60 seconds and are bound to a live control connection.

## Viewer boundary

Viewer panes (`io.github.rcarmo.rexweb.viewer.view`) serve regular files and directories from the pinned workspace descriptor using `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS` (or no-follow component traversal), rejecting symlinks, `..` traversal and special files. Browser viewer URLs (`<basePath>viewer/<token>/<relpath>`) use 128-bit per-block capability tokens valid only for `GET`, `HEAD` and `OPTIONS` while the viewer block remains open. Workspace HTML documents render inside `<iframe sandbox="allow-scripts allow-forms allow-downloads" referrerpolicy="no-referrer">`, giving viewed scripts an opaque `null` origin that cannot read parent DOM state, cookies or `/api/*` routes. `-viewer-policy` defaults to `trusted-url`, which blocks sandboxed shells from framing external or loopback HTTP(S) URLs; `workspace`, `loopback-url` and `any-url` adjust URL admission explicitly.

## Upload boundary


Uploads are disabled by default. `-uploads` requires a web listener and private password-file authentication. The allowlisted POST route also requires matching Origin. Limits are 16 MiB per file, four simultaneous requests and two minutes per request. Names are generated server-side; client filenames are display metadata only. The server duplicates a pinned private workspace directory descriptor, creates a no-follow/exclusive temporary file and renames it with no-replace semantics only after a complete one-file multipart request. Partial writes are unlinked through the same descriptor. Files are not served from the frontend asset tree. Browser file/image input is user-initiated; the returned path is shell-quoted and pasted without Enter. No arbitrary local paths are read and no commands are automatically executed.
