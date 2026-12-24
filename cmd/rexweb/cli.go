package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"rexweb/internal/workspace"
)

const (
	viewerCreatorName = "io.github.rcarmo.rexweb.viewer"
	viewerFlavorName  = "io.github.rcarmo.rexweb.viewer.view"
)

func isClientSubcommand(arg string) bool {
	switch arg {
	case "view", "files", "tree", "reload", "blocks", "skill", "vendor":
		return true
	}
	return false
}

func runClientCommand(args []string) error {
	return runClientCommandTo(os.Stdout, args)
}

func runClientCommandTo(out io.Writer, args []string) error {
	switch args[0] {
	case "skill":
		return runSkillCommand(out, args[1:])
	case "vendor":
		return runVendorCommand(out, args[1:])
	case "view":
		return runViewOrFilesCommand(out, args[1:], false)
	case "files", "tree":
		return runViewOrFilesCommand(out, args[1:], true)
	case "reload":
		return runReloadCommand(out, args[1:])
	case "blocks":
		return runBlocksCommand(out, args[1:])
	default:
		return fmt.Errorf("unknown command %q (run 'rexweb -h' for usage)", args[0])
	}
}

func runSkillCommand(out io.Writer, rawArgs []string) error {
	for _, arg := range rawArgs {
		if arg == "-h" || arg == "-help" || arg == "--help" {
			fmt.Fprint(out, `Usage:
  rexweb skill [show]

Print the embedded rexweb agent skill guide (Markdown) covering viewer panes,
file-tree browsers, STEP/IGES/STL 3D CAD models, and offline Three.js usage.
`)
			return nil
		}
	}
	if len(rawArgs) > 1 || (len(rawArgs) == 1 && rawArgs[0] != "show") {
		return errors.New("usage: rexweb skill [show] (run 'rexweb skill -h' for help)")
	}
	_, err := out.Write(workspace.SkillMarkdown())
	return err
}

func runVendorCommand(out io.Writer, rawArgs []string) error {
	asJSON := false
	for _, arg := range rawArgs {
		switch arg {
		case "--json":
			asJSON = true
		case "-h", "-help", "--help":
			fmt.Fprint(out, `Usage:
  rexweb vendor [--json]

Display vendored browser libraries served offline to viewer HTML documents at
./_vendor/three/ regardless of workspace directory depth.

Options:
  --json       Print machine-readable JSON manifest
  -h, --help   Show this help
`)
			return nil
		default:
			return errors.New("usage: rexweb vendor [--json]")
		}
	}
	manifest := map[string]any{
		"three": map[string]any{
			"version": "0.188.0",
			"module":  "./_vendor/three/three.module.js",
			"addons":  "./_vendor/three/addons.js",
			"exports": []string{"OrbitControls", "STLLoader", "STLExporter", "OBJLoader", "GLTFLoader", "PLYLoader", "RoomEnvironment"},
		},
	}
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(manifest)
	}
	fmt.Fprintln(out, "Vendored browser libraries (available offline at any viewer HTML path depth):")
	fmt.Fprintln(out, "  three@0.188.0")
	fmt.Fprintln(out, "    core:    ./_vendor/three/three.module.js")
	fmt.Fprintln(out, "    addons:  ./_vendor/three/addons.js (OrbitControls, STLLoader, STLExporter, OBJLoader, GLTFLoader, PLYLoader, RoomEnvironment)")
	fmt.Fprintln(out, "    uses:    3D plots/point clouds, GLSL shaders, procedural geometry, GLTF/OBJ/PLY/STL scenes, physics & graph visualisations")
	fmt.Fprintln(out, "")
	fmt.Fprintln(out, "Importmap snippet for any workspace HTML file:")
	fmt.Fprintln(out, `  <script type="importmap">{"imports":{"three":"./_vendor/three/three.module.js","three/addons":"./_vendor/three/addons.js"}}</script>`)
	return nil
}

type controlConn struct {
	ws    *websocket.Conn
	seqID int
}

func dialRexControl(endpoint string) (*controlConn, error) {
	if endpoint == "" {
		endpoint = os.Getenv("REX_SERVER")
	}
	if endpoint == "" {
		run := os.Getenv("XDG_RUNTIME_DIR")
		if run == "" {
			run, _ = os.UserCacheDir()
		}
		endpoint = "unix://" + filepath.Join(run, "rexweb", "session.sock")
	}
	dialer := websocket.Dialer{
		Subprotocols:     []string{"rex.control.v1"},
		HandshakeTimeout: 5 * time.Second,
	}
	wsURL := ""
	switch {
	case strings.HasPrefix(endpoint, "unix://"):
		sockPath := strings.TrimPrefix(endpoint, "unix://")
		dialer.NetDialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sockPath)
		}
		wsURL = "ws://localhost/api/control"
	case strings.HasPrefix(endpoint, "/") && !strings.Contains(endpoint, "://"):
		sockPath := endpoint
		dialer.NetDialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sockPath)
		}
		wsURL = "ws://localhost/api/control"
	case strings.HasPrefix(endpoint, "http://"), strings.HasPrefix(endpoint, "https://"),
		strings.HasPrefix(endpoint, "ws://"), strings.HasPrefix(endpoint, "wss://"):
		u, err := url.Parse(endpoint)
		if err != nil {
			return nil, err
		}
		if u.Scheme == "http" {
			u.Scheme = "ws"
		} else if u.Scheme == "https" {
			u.Scheme = "wss"
			dialer.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}
		}
		u.Path = strings.TrimSuffix(u.Path, "/") + "/api/control"
		wsURL = u.String()
	default:
		wsURL = "ws://" + endpoint + "/api/control"
	}

	ws, _, err := dialer.Dial(wsURL, nil)
	if err != nil {
		return nil, fmt.Errorf("connect to %s: %w", endpoint, err)
	}
	_ = ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := ws.WriteJSON(map[string]any{
		"type":             "hello",
		"api_revision":     12,
		"api_min_revision": 12,
		"client":           map[string]any{"kind": "cli", "name": "rexweb", "version": version},
	}); err != nil {
		ws.Close()
		return nil, err
	}
	_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	var welcome struct {
		Type string `json:"type"`
	}
	if err := ws.ReadJSON(&welcome); err != nil || welcome.Type != "welcome" {
		ws.Close()
		return nil, errors.New("control handshake failed")
	}
	return &controlConn{ws: ws}, nil
}

func (c *controlConn) close() {
	if c != nil && c.ws != nil {
		_ = c.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(250*time.Millisecond))
		_ = c.ws.Close()
	}
}

func (c *controlConn) call(method string, payload any) (json.RawMessage, error) {
	c.seqID++
	reqID := fmt.Sprintf("%d", c.seqID)
	_ = c.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if err := c.ws.WriteJSON(map[string]any{
		"type":    "request",
		"id":      reqID,
		"method":  method,
		"payload": payload,
	}); err != nil {
		return nil, err
	}
	for {
		_ = c.ws.SetReadDeadline(time.Now().Add(10 * time.Second))
		var msg struct {
			Type    string          `json:"type"`
			ID      string          `json:"id"`
			Payload json.RawMessage `json:"payload"`
			Error   *struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := c.ws.ReadJSON(&msg); err != nil {
			return nil, err
		}
		if msg.Type != "response" || msg.ID != reqID {
			continue
		}
		if msg.Error != nil {
			return nil, fmt.Errorf("%s: %s (%s)", method, msg.Error.Message, msg.Error.Code)
		}
		return msg.Payload, nil
	}
}

func attachClientSession(c *controlConn, requested string) (string, error) {
	sessionID := requested
	if sessionID == "" {
		sessionID = os.Getenv("REX_SESSION")
	}
	if sessionID == "" {
		raw, err := c.call("session.list", map[string]any{})
		if err != nil {
			return "", err
		}
		var listed struct {
			Sessions []struct {
				ID string `json:"session_id"`
			} `json:"sessions"`
		}
		if err := json.Unmarshal(raw, &listed); err != nil || len(listed.Sessions) == 0 {
			return "", errors.New("no active session found")
		}
		sessionID = listed.Sessions[0].ID
	}
	if _, err := c.call("session.attach", map[string]any{"session_id": sessionID}); err != nil {
		return "", err
	}
	return sessionID, nil
}

// normalizeCLIArgs allows flags before or after positional arguments.
func normalizeCLIArgs(args []string, boolFlags map[string]bool) ([]string, []string) {
	var flags, pos []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			pos = append(pos, args[i+1:]...)
			break
		}
		if !strings.HasPrefix(arg, "-") || arg == "-" {
			pos = append(pos, arg)
			continue
		}
		flags = append(flags, arg)
		if strings.Contains(arg, "=") {
			continue
		}
		name := strings.TrimLeft(arg, "-")
		if !boolFlags[name] && i+1 < len(args) {
			i++
			flags = append(flags, args[i])
		}
	}
	return flags, pos
}

func printViewHelp(w io.Writer) {
	fmt.Fprint(w, `Usage:
  rexweb view <path-or-url> [options]

Open or update a viewer pane for workspace HTML (with offline ./_vendor/three/),
Markdown (with Mermaid diagrams & TeX math), syntax-highlighted code/text,
STEP/IGES & STL 3D CAD models, images, SVG, PDF, video/audio, directories,
or permitted HTTP(S) URLs.

Layout & placement:
  --split <dir>          Split direction relative to anchor: right (default), left, above, below
  --ratio <1..99>        Split percentage given to the new viewer pane (default: 50)
  --tab [name]           Open in a new tab instead of splitting (default name: Viewer)
  -b, --block <id>       Update existing viewer block in place, or split beside anchor block
  --reuse                Reuse an existing content viewer pane in the active tab
  --no-focus             Keep focus in the current pane

Content & file-tree options:
  --label <text>         Pane and tab header label
  --title <text>         Viewer title override
  --no-watch             Disable automatic reload when the underlying file changes
  --tree                 Open a directory as an interactive file browser (even with index.html)
  -t, --target <dest>    Target pane when clicking files in --tree mode (auto, split, tab, or block)
  -q, --filter <query>   Initial filter query in --tree mode
  --depth <0..6>         Initial folder expansion depth in --tree mode

Connection & output:
  -s <session-id>        Target session ID (default: $REX_SESSION or first session)
  -S <endpoint>          Rex control endpoint (default: $REX_SERVER)
  --json                 Print raw JSON result instead of block ID
  -h, --help             Show this help

Examples:
  rexweb view README.md
  rexweb view housing.step --split below --ratio 45 --no-focus
  rexweb view dist/index.html --reuse
  rexweb view docs/spec.pdf --tab "Spec"
  rexweb view chart.svg -b "$viewer_block"
`)
}

func printFilesHelp(w io.Writer) {
	fmt.Fprint(w, `Usage:
  rexweb files [dir] [options]

Open an interactive directory file browser (defaults to the current working
directory, splitting left at 28% width). Clicking a file opens or updates a
sibling viewer pane. Alias: 'rexweb tree'.

File browser options:
  -t, --target <dest>    Target pane when clicking files: auto (default), split, tab, or block ID/label
  -q, --filter <query>   Initial file/folder filter query
  --depth <0..6>         Initial folder expansion depth (default: 0)

Layout & placement:
  --split <dir>          Split direction: left (default), right, above, below
  --ratio <1..99>        Split percentage given to the file browser (default: 28)
  --tab [name]           Open in a new tab instead of splitting (default name: Files)
  -b, --block <id>       Update existing viewer block in place, or split beside anchor block
  --reuse                Reuse an existing file-tree viewer pane in the active tab
  --label <text>         Pane header label
  --title <text>         Viewer title override
  --no-focus             Keep focus in the current pane
  --no-watch             Disable directory metadata polling

Connection & output:
  -s <session-id>        Target session ID (default: $REX_SESSION or first session)
  -S <endpoint>          Rex control endpoint (default: $REX_SERVER)
  --json                 Print raw JSON result instead of block ID
  -h, --help             Show this help

Examples:
  rexweb files
  rexweb files ./internal --target split --depth 1 --filter ".go" --no-focus
  rexweb files . --reuse
`)
}

func runViewOrFilesCommand(out io.Writer, rawArgs []string, filesSubcommand bool) error {
	// Support `--tab` with or without a tab name by rewriting bare `--tab` before flag parsing.
	rewritten := make([]string, 0, len(rawArgs))
	for i := 0; i < len(rawArgs); i++ {
		if rawArgs[i] == "--tab" && (i+1 >= len(rawArgs) || strings.HasPrefix(rawArgs[i+1], "-")) {
			defaultTab := "Viewer"
			if filesSubcommand {
				defaultTab = "Files"
			}
			rewritten = append(rewritten, "--tab="+defaultTab)
			continue
		}
		rewritten = append(rewritten, rawArgs[i])
	}
	flagArgs, pos := normalizeCLIArgs(rewritten, map[string]bool{
		"reuse": true, "tree": true, "no-focus": true, "no-watch": true, "json": true, "h": true, "help": true,
	})
	defaultRatio := 50.0
	if filesSubcommand {
		defaultRatio = 28.0
	}
	cmdName := "rexweb view"
	usageMsg := "usage: rexweb view <path-or-url> [options] (run 'rexweb view -h' for help)"
	if filesSubcommand {
		cmdName = "rexweb files"
		usageMsg = "usage: rexweb files [dir] [options] (run 'rexweb files -h' for help)"
	}
	fs := flag.NewFlagSet(cmdName, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var (
		server      = fs.String("S", "", "Rex control endpoint")
		session     = fs.String("s", "", "target session ID")
		block       = fs.String("b", "", "anchor or viewer block ID")
		blockAlt    = fs.String("block", "", "anchor or viewer block ID")
		splitDir    = fs.String("split", "", "split direction: right, left, above, or below")
		ratioPct    = fs.Float64("ratio", defaultRatio, "new pane split percentage (1..99)")
		tabName     = fs.String("tab", "", "open in a new tab with optional name")
		labelTxt    = fs.String("label", "", "pane label")
		titleTxt    = fs.String("title", "", "viewer title")
		targetView  = fs.String("target", "", "target viewer block ID/label or split|tab for file clicks")
		targetShort = fs.String("t", "", "target viewer block ID/label or split|tab for file clicks")
		filterQuery = fs.String("filter", "", "initial file tree filter query")
		filterShort = fs.String("q", "", "initial file tree filter query")
		expandDepth = fs.Int("depth", 0, "initial folder expansion depth (0..6)")
		reuse       = fs.Bool("reuse", false, "reuse an existing viewer pane in the active tab")
		noFocus     = fs.Bool("no-focus", false, "keep current focus")
		noWatch     = fs.Bool("no-watch", false, "disable automatic file reload")
		asTree      = fs.Bool("tree", filesSubcommand, "open directory as interactive file tree")
		asJSON      = fs.Bool("json", false, "print JSON result")
		showHelp    = fs.Bool("help", false, "show help")
		shortH      = fs.Bool("h", false, "show help")
	)
	validPos := len(pos) == 1 || (filesSubcommand && len(pos) == 0)
	if err := fs.Parse(flagArgs); err != nil || *showHelp || *shortH || !validPos {
		if *showHelp || *shortH {
			if filesSubcommand {
				printFilesHelp(out)
			} else {
				printViewHelp(out)
			}
			return nil
		}
		return errors.New(usageMsg)
	}
	// Default `rexweb files` with no positional argument to the invoking shell's
	// current working directory rather than the server's workspace root.
	target := "."
	if len(pos) == 1 {
		target = pos[0]
	}
	targetBlock := *block
	if targetBlock == "" {
		targetBlock = *blockAlt
	}
	wantTree := filesSubcommand || *asTree
	isURL := !filesSubcommand && (strings.HasPrefix(target, "http://") || strings.HasPrefix(target, "https://"))
	resolvedPath := ""
	if !isURL {
		abs, err := filepath.Abs(target)
		if err != nil {
			return err
		}
		resolvedPath = abs
	}
	watch := !*noWatch
	opts := map[string]any{"watch": watch}
	if wantTree {
		opts["tree"] = true
	}
	if isURL {
		opts["url"] = target
	} else {
		opts["path"] = resolvedPath
	}
	if *titleTxt != "" {
		opts["title"] = *titleTxt
	} else if *labelTxt != "" {
		opts["title"] = *labelTxt
	}
	filterVal := strings.TrimSpace(*filterQuery)
	if filterVal == "" {
		filterVal = strings.TrimSpace(*filterShort)
	}
	if filterVal != "" {
		opts["filter"] = filterVal
	}
	if *expandDepth > 0 {
		opts["depth"] = *expandDepth
	}

	conn, err := dialRexControl(*server)
	if err != nil {
		return err
	}
	defer conn.close()
	sessionID, err := attachClientSession(conn, *session)
	if err != nil {
		return err
	}

	// Inspect current blocks to detect in-place viewer updates, --target, or --reuse.
	blocksRaw, err := conn.call("session.list_blocks", map[string]any{"session_id": sessionID})
	if err != nil {
		return err
	}
	var listed struct {
		Blocks []struct {
			BlockID string `json:"block_id"`
			Creator string `json:"creator_name"`
			Window  string `json:"window_id"`
			Label   string `json:"label"`
		} `json:"blocks"`
	}
	_ = json.Unmarshal(blocksRaw, &listed)

	chosenTarget := strings.TrimSpace(*targetView)
	if chosenTarget == "" {
		chosenTarget = strings.TrimSpace(*targetShort)
	}
	if chosenTarget != "" {
		lower := strings.ToLower(chosenTarget)
		if lower == "auto" || lower == "split" || lower == "tab" {
			opts["target_block"] = lower
		} else {
			resolvedTargetID := chosenTarget
			for _, b := range listed.Blocks {
				if b.Creator == viewerCreatorName && (b.BlockID == chosenTarget || strings.HasSuffix(b.BlockID, chosenTarget) || strings.EqualFold(b.Label, chosenTarget)) {
					resolvedTargetID = b.BlockID
					break
				}
			}
			opts["target_block"] = resolvedTargetID
		}
	}

	updateViewerID := ""
	if targetBlock != "" && *splitDir == "" && *tabName == "" {
		for _, b := range listed.Blocks {
			if (b.BlockID == targetBlock || strings.HasSuffix(b.BlockID, targetBlock) || strings.EqualFold(b.Label, targetBlock)) && b.Creator == viewerCreatorName {
				updateViewerID = b.BlockID
				break
			}
		}
	} else if *reuse && *tabName == "" && *splitDir == "" {
		viewRaw, viewErr := conn.call("session.view", map[string]any{"session_id": sessionID})
		if viewErr == nil {
			var v struct {
				Active string `json:"active_window_id"`
			}
			_ = json.Unmarshal(viewRaw, &v)
			fallbackID := ""
			for _, b := range listed.Blocks {
				if b.Creator != viewerCreatorName || (v.Active != "" && b.Window != v.Active) {
					continue
				}
				stateRaw, sErr := conn.call("block.method", map[string]any{
					"session_id": sessionID,
					"block_id":   b.BlockID,
					"method":     "state",
					"args":       map[string]any{},
				})
				var st struct {
					Kind string `json:"kind"`
				}
				if sErr == nil {
					_ = json.Unmarshal(stateRaw, &st)
				}
				if wantTree {
					if st.Kind == "directory" {
						updateViewerID = b.BlockID
						break
					}
					if fallbackID == "" {
						fallbackID = b.BlockID
					}
				} else if st.Kind != "directory" {
					updateViewerID = b.BlockID
					break
				}
			}
			if updateViewerID == "" && wantTree {
				updateViewerID = fallbackID
			}
		}
	}

	if updateViewerID != "" {
		res, callErr := conn.call("block.method", map[string]any{
			"session_id": sessionID,
			"block_id":   updateViewerID,
			"method":     "open",
			"args":       opts,
		})
		if callErr != nil {
			return callErr
		}
		if !*noFocus {
			_, _ = conn.call("session.focus_block", map[string]any{"session_id": sessionID, "block_id": updateViewerID})
		}
		if *asJSON {
			fmt.Fprintf(out, "{\"block_id\":%q,\"updated\":true,\"result\":%s}\n", updateViewerID, string(res))
		} else {
			fmt.Fprintln(out, updateViewerID)
		}
		return nil
	}

	blockSpec := map[string]any{
		"flavor":  viewerFlavorName,
		"options": opts,
	}
	if *labelTxt != "" {
		blockSpec["label"] = *labelTxt
	}
	focus := !*noFocus

	if *tabName != "" {
		res, callErr := conn.call("session.new_window", map[string]any{
			"session_id":   sessionID,
			"window_label": *tabName,
			"focus":        focus,
			"layout":       map[string]any{"block": blockSpec},
		})
		if callErr != nil {
			return callErr
		}
		return printCreatedViewerResult(out, res, *asJSON)
	}

	dirName := *splitDir
	if dirName == "" {
		if filesSubcommand {
			dirName = "left"
		} else {
			dirName = "right"
		}
	}
	direction, side := "horizontal", "after"
	switch dirName {
	case "right":
		direction, side = "horizontal", "after"
	case "left":
		direction, side = "horizontal", "before"
	case "below", "down":
		direction, side = "vertical", "after"
	case "above", "up":
		direction, side = "vertical", "before"
	default:
		return fmt.Errorf("invalid --split direction %q (want right, left, above, or below)", dirName)
	}
	if *ratioPct <= 0 || *ratioPct >= 100 {
		return errors.New("--ratio must be between 1 and 99")
	}
	// Rex split ratio is the fraction given to `before`.
	beforeFraction := *ratioPct / 100.0
	if side == "after" {
		beforeFraction = 1.0 - beforeFraction
	}
	anchor := targetBlock
	if anchor == "" {
		anchor = os.Getenv("REX_BLOCK")
	}
	req := map[string]any{
		"session_id": sessionID,
		"direction":  direction,
		"side":       side,
		"ratio":      beforeFraction,
		"focus":      focus,
		"layout":     map[string]any{"block": blockSpec},
	}
	if anchor != "" {
		req["anchor_id"] = anchor
	}
	res, err := conn.call("session.new_split", req)
	if err != nil {
		return err
	}
	return printCreatedViewerResult(out, res, *asJSON)
}

func printCreatedViewerResult(out io.Writer, raw json.RawMessage, asJSON bool) error {
	if asJSON {
		fmt.Fprintln(out, string(raw))
		return nil
	}
	var parsed struct {
		BlockIDs []string `json:"block_ids"`
	}
	if json.Unmarshal(raw, &parsed) == nil && len(parsed.BlockIDs) > 0 {
		fmt.Fprintln(out, parsed.BlockIDs[0])
		return nil
	}
	fmt.Fprintln(out, string(raw))
	return nil
}

func runReloadCommand(out io.Writer, rawArgs []string) error {
	flagArgs, pos := normalizeCLIArgs(rawArgs, map[string]bool{"json": true, "h": true, "help": true})
	fs := flag.NewFlagSet("rexweb reload", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var (
		server   = fs.String("S", "", "Rex control endpoint")
		session  = fs.String("s", "", "target session ID")
		block    = fs.String("b", "", "viewer block ID")
		asJSON   = fs.Bool("json", false, "print JSON result")
		showHelp = fs.Bool("help", false, "show help")
		shortH   = fs.Bool("h", false, "show help")
	)
	if err := fs.Parse(flagArgs); err != nil || *showHelp || *shortH || len(pos) > 1 {
		if *showHelp || *shortH {
			fmt.Fprint(out, `Usage:
  rexweb reload [block-id] [options]

Force-reload an open viewer pane (defaults to the first viewer pane in the
current session).

Options:
  -b <block-id>    Target viewer block ID
  -s <session-id>  Target session ID (default: $REX_SESSION or first session)
  -S <endpoint>    Rex control endpoint (default: $REX_SERVER)
  --json           Print raw JSON response
  -h, --help       Show this help
`)
			return nil
		}
		return errors.New("usage: rexweb reload [BLOCK] [-b BLOCK] [-s SESSION] [-S ENDPOINT] [--json]")
	}
	targetBlock := *block
	if len(pos) == 1 {
		targetBlock = pos[0]
	}
	conn, err := dialRexControl(*server)
	if err != nil {
		return err
	}
	defer conn.close()
	sessionID, err := attachClientSession(conn, *session)
	if err != nil {
		return err
	}
	if targetBlock == "" {
		blocksRaw, listErr := conn.call("session.list_blocks", map[string]any{"session_id": sessionID})
		if listErr != nil {
			return listErr
		}
		var listed struct {
			Blocks []struct {
				BlockID string `json:"block_id"`
				Creator string `json:"creator_name"`
			} `json:"blocks"`
		}
		_ = json.Unmarshal(blocksRaw, &listed)
		for _, b := range listed.Blocks {
			if b.Creator == viewerCreatorName {
				targetBlock = b.BlockID
				break
			}
		}
		if targetBlock == "" {
			return errors.New("no viewer block found in session")
		}
	}
	res, err := conn.call("block.method", map[string]any{
		"session_id": sessionID,
		"block_id":   targetBlock,
		"method":     "reload",
		"args":       map[string]any{},
	})
	if err != nil {
		return err
	}
	if *asJSON {
		fmt.Fprintln(out, string(res))
	} else {
		fmt.Fprintln(out, targetBlock)
	}
	return nil
}

func runBlocksCommand(out io.Writer, rawArgs []string) error {
	flagArgs, pos := normalizeCLIArgs(rawArgs, map[string]bool{"json": true, "h": true, "help": true})
	fs := flag.NewFlagSet("rexweb blocks", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var (
		server   = fs.String("S", "", "Rex control endpoint")
		session  = fs.String("s", "", "target session ID")
		asJSON   = fs.Bool("json", false, "print JSON result")
		showHelp = fs.Bool("help", false, "show help")
		shortH   = fs.Bool("h", false, "show help")
	)
	if err := fs.Parse(flagArgs); err != nil || *showHelp || *shortH || len(pos) != 0 {
		if *showHelp || *shortH {
			fmt.Fprint(out, `Usage:
  rexweb blocks [options]

List terminal and viewer blocks in the active session (tab-separated block ID,
flavor, and label by default).

Options:
  -s <session-id>  Target session ID (default: $REX_SESSION or first session)
  -S <endpoint>    Rex control endpoint (default: $REX_SERVER)
  --json           Print full JSON block descriptions
  -h, --help       Show this help
`)
			return nil
		}
		return errors.New("usage: rexweb blocks [-s SESSION] [-S ENDPOINT] [--json]")
	}
	conn, err := dialRexControl(*server)
	if err != nil {
		return err
	}
	defer conn.close()
	sessionID, err := attachClientSession(conn, *session)
	if err != nil {
		return err
	}
	raw, err := conn.call("session.list_blocks", map[string]any{"session_id": sessionID})
	if err != nil {
		return err
	}
	if *asJSON {
		fmt.Fprintln(out, string(raw))
		return nil
	}
	var listed struct {
		Blocks []struct {
			BlockID string `json:"block_id"`
			Flavor  string `json:"flavor"`
			Label   string `json:"label"`
			Window  string `json:"window_id"`
		} `json:"blocks"`
	}
	if err := json.Unmarshal(raw, &listed); err != nil {
		return err
	}
	for _, b := range listed.Blocks {
		fmt.Fprintf(out, "%s\t%s\t%s\n", b.BlockID, b.Flavor, b.Label)
	}
	return nil
}
