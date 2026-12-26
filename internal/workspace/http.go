package workspace

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"net"
	"net/http"
	"rexweb/internal/vt"
	"strconv"
	"time"

	"github.com/gorilla/websocket"
)

type apiError struct {
	status int
	msg    string
}

func (e *apiError) Error() string { return e.msg }

func missing(resource string) *apiError {
	return &apiError{http.StatusNotFound, resource + " not found"}
}

func invalid(field string) *apiError { return &apiError{http.StatusBadRequest, "invalid " + field} }

func respond(w http.ResponseWriter, result any, err error) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if err != nil {
		var api *apiError
		if !errors.As(err, &api) {
			log.Printf("workspace operation failed: %v", err)
			api = &apiError{http.StatusInternalServerError, "workspace operation failed"}
		}
		w.WriteHeader(api.status)
		result = fields{"message": api.msg}
	}
	json.NewEncoder(w).Encode(result)
}

// Handler supplies browser routes; the service applies authentication and Origin checks.
func (s *Store) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/sessions", s.list)
	mux.HandleFunc("GET /api/capabilities", s.capabilities)
	mux.HandleFunc("GET /api/directories", s.directories)
	mux.HandleFunc("POST /api/upload", s.upload)
	mux.HandleFunc("GET /api/session", s.view)
	mux.HandleFunc("GET /api/capture", s.capture)
	mux.HandleFunc("GET /api/metadata", s.metadata)
	mux.HandleFunc("POST /api/action", s.action)
	mux.HandleFunc("GET /api/terminal", s.terminal)
	return mux
}

type browserWorkspace struct {
	InstanceID string   `json:"instance_id"`
	Sessions   []fields `json:"sessions"`
	Selection  string   `json:"selection"`
	View       fields   `json:"view"`
}

func (s *Store) browserWorkspaceLocked(selected string) (browserWorkspace, []*pane) {
	item := s.find(selected)
	if selected == "" && len(s.sessions) != 0 {
		item = s.sessions[0]
	}
	selection := "selected"
	if item == nil {
		selection = "empty"
		if selected != "" {
			selection = "missing"
		}
	}
	view, panes := s.browserViewLocked(item)
	return browserWorkspace{InstanceID: s.hostID, Sessions: s.summariesLocked(), Selection: selection, View: view}, panes
}

func (s *Store) browserViewLocked(item *session) (fields, []*pane) {
	view, panes, _, _ := s.browserViewWithViewersLocked(item)
	return view, panes
}

func (s *Store) browserWorkspaceWithViewersLocked(selected string) (browserWorkspace, []*pane, []*viewerBlock, *uploadRoot) {
	item := s.find(selected)
	if selected == "" && len(s.sessions) != 0 {
		item = s.sessions[0]
	}
	selection := "selected"
	if item == nil {
		selection = "empty"
		if selected != "" {
			selection = "missing"
		}
	}
	view, panes, viewers, root := s.browserViewWithViewersLocked(item)
	return browserWorkspace{InstanceID: s.hostID, Sessions: s.summariesLocked(), Selection: selection, View: view}, panes, viewers, root
}

func (s *Store) browserViewWithViewersLocked(item *session) (fields, []*pane, []*viewerBlock, *uploadRoot) {
	if item == nil {
		return nil, nil, nil, nil
	}
	if item.browserView == nil || item.browserRev != item.rev {
		view := item.view(s.hostID)
		// Polls usually differ only in terminal metadata. Encode the shared
		// layout once and never mutate it while an earlier poll is writing.
		if data, err := json.Marshal(view["windows"]); err == nil {
			view["windows"] = json.RawMessage(data)
		}
		panes := make([]*pane, 0, len(item.panes))
		for _, p := range item.panes {
			panes = append(panes, p)
		}
		var viewers []*viewerBlock
		if len(item.viewers) > 0 {
			viewers = make([]*viewerBlock, 0, len(item.viewers))
			for _, v := range item.viewers {
				viewers = append(viewers, v)
			}
		}
		item.browserView, item.browserRev, item.browserPanes, item.browserViewers = view, item.rev, panes, viewers
	}
	var root *uploadRoot
	if len(item.browserViewers) > 0 {
		root, _ = s.ensureViewerRootLocked()
	}
	// The caller adds live metadata on its own map outside Store.mu.
	return maps.Clone(item.browserView), item.browserPanes, item.browserViewers, root
}

// Collect terminal metadata after releasing Store.mu. VT parsing or capture in
// one pane must not hold up unrelated session actions or new attachments.
func addBrowserMetadata(view fields, panes []*pane) {
	if view == nil {
		return
	}
	metadata := make(map[string]*browserPaneMetadata, len(panes))
	for _, p := range panes {
		metadata[p.id] = p.metadataSummary()
	}
	view["terminal_metadata"] = metadata
}

func addBrowserViewerMetadata(view fields, viewers []*viewerBlock, root *uploadRoot) {
	if view == nil || len(viewers) == 0 {
		return
	}
	metadata := make(map[string]*browserViewerMetadata, len(viewers))
	for _, v := range viewers {
		metadata[v.id] = v.metadataSummary(root)
	}
	view["viewer_metadata"] = metadata
}

func (s *Store) list(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	s.mu.Lock()
	if !query.Has("session") {
		list := s.summariesLocked()
		s.mu.Unlock()
		respond(w, fields{"instance_id": s.hostID, "sessions": list}, nil)
		return
	}
	snapshot, panes, viewers, root := s.browserWorkspaceWithViewersLocked(query.Get("session"))
	s.mu.Unlock()
	addBrowserMetadata(snapshot.View, panes)
	addBrowserViewerMetadata(snapshot.View, viewers, root)
	respond(w, snapshot, nil)
}

func (s *Store) view(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	result, panes, viewers, root := s.browserViewWithViewersLocked(s.find(r.URL.Query().Get("session")))
	s.mu.Unlock()
	if result == nil {
		respond(w, nil, missing("session"))
		return
	}
	addBrowserMetadata(result, panes)
	addBrowserViewerMetadata(result, viewers, root)
	respond(w, result, nil)
}

func (s *Store) action(w http.ResponseWriter, r *http.Request) {
	var a action
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&a); err != nil || decoder.Decode(new(any)) != io.EOF {
		respond(w, nil, invalid("action"))
		return
	}
	if a.InstanceID != "" && a.InstanceID != s.hostID {
		respond(w, nil, &apiError{http.StatusConflict, "rexweb instance changed; no action was taken"})
		return
	}
	s.mu.Lock()
	result, err := s.mutateAndNotifyLocked(a)
	if err != nil {
		s.mu.Unlock()
		respond(w, nil, err)
		return
	}
	selected := a.Session
	// A confirmed end action can offer another session; a poll cannot.
	if a.Op == "destroy" {
		selected = ""
	}
	if id, ok := result["session_id"].(string); ok {
		selected = id
	}
	snapshot, panes, viewers, root := s.browserWorkspaceWithViewersLocked(selected)
	s.mu.Unlock()
	addBrowserMetadata(snapshot.View, panes)
	addBrowserViewerMetadata(snapshot.View, viewers, root)
	result["workspace"] = snapshot
	respond(w, result, nil)
}

func (s *Store) lookupPane(sessionID, blockID string) *pane {
	s.mu.Lock()
	defer s.mu.Unlock()
	if item := s.find(sessionID); item != nil {
		return item.panes[blockID]
	}
	return nil
}

var upgrader = websocket.Upgrader{
	HandshakeTimeout: 5 * time.Second,
	CheckOrigin:      func(*http.Request) bool { return true }, // The gateway checks the browser origin.
}

const browserViewerReplaced = 4001

func closeReplacedBrowser(ws *websocket.Conn) {
	_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(browserViewerReplaced, "viewer moved"), time.Now().Add(250*time.Millisecond))
	_ = ws.Close()
}

func (s *Store) terminal(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	takeover := query.Get("takeover") == "1"
	// The web gateway validates the exact origin. Require it to be present
	// for a takeover, which can disconnect another browser's viewer.
	if takeover && r.Header.Get("Origin") == "" {
		http.Error(w, "origin required for viewer handoff", http.StatusForbidden)
		return
	}
	p := s.lookupPane(query.Get("session"), query.Get("block"))
	if p == nil {
		respond(w, nil, missing("pane"))
		return
	}
	if !websocket.IsWebSocketUpgrade(r) {
		http.Error(w, "WebSocket upgrade required", http.StatusBadRequest)
		return
	}
	offset := int64(-1)
	if value := query.Get("offset"); value != "" {
		var err error
		offset, err = strconv.ParseInt(value, 10, 64)
		if err != nil || offset < 0 {
			respond(w, nil, invalid("stream offset"))
			return
		}
	}
	var a attachment
	if !takeover {
		var err error
		a, err = p.attach(offset)
		if err != nil {
			respond(w, nil, &apiError{http.StatusConflict, err.Error()})
			return
		}
	}
	defer func() { p.detach(a) }()

	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	var done chan struct{}
	defer func() {
		ws.Close()
		if done != nil {
			<-done
		}
	}()
	ws.SetReadLimit(64 << 10)

	// Don't change ownership on a failed upgrade. The old attachment can
	// no longer write or resize the PTY once the new owner is installed.
	if takeover {
		var old *websocket.Conn
		a, old, err = p.replaceBrowser(offset, ws)
		if err != nil {
			_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseTryAgainLater, "native viewer attached"), time.Now().Add(time.Second))
			return
		}
		if old != nil {
			closeReplacedBrowser(old)
		}
	} else if a.wake != nil && !p.bindBrowserSocket(a, ws) {
		closeReplacedBrowser(ws)
		return
	}

	if a.AltScreen && len(a.screen) > 0 && len(a.replay) > 0 {
		// Authoritative ScreenSnapshot covers the entire visible alternate buffer;
		// avoid transmitting and parsing 512 KiB of superseded TUI output first.
		a.Offset += int64(len(a.replay))
		a.replay = nil
	}
	if writeJSON(ws, "stream", a) != nil {
		return
	}
	const frameBytes = 32 << 10
	for start := 0; start < len(a.replay); start += frameBytes {
		if writeBinary(ws, a.replay[start:min(start+frameBytes, len(a.replay))]) != nil {
			return
		}
		p.noteBrowserProgress(a.wake)
	}
	offset = a.Offset + int64(len(a.replay))
	a.replay = nil
	if len(a.screen) > 0 {
		if writeJSON(ws, "screen", a.screen) != nil {
			return
		}
		a.screen = nil
		p.noteBrowserProgress(a.wake)
	}
	if len(a.kitty) > 0 {
		const kittyFrameBytes = 256 << 10
		for start := 0; start < len(a.kitty); start += kittyFrameBytes {
			chunk := string(a.kitty[start:min(start+kittyFrameBytes, len(a.kitty))])
			if writeJSON(ws, "kitty", chunk) != nil {
				return
			}
			p.noteBrowserProgress(a.wake)
		}
		a.kitty = nil
	}
	if a.exited {
		sendExit(ws)
		return
	}
	if writeJSON(ws, "ready", nil) != nil {
		return
	}
	p.redrawTruncatedBrowser(a)
	if len(a.kittyDeferred) > 0 {
		const deferredFrameBytes = 64 << 10
		for start := 0; start < len(a.kittyDeferred); start += deferredFrameBytes {
			chunk := string(a.kittyDeferred[start:min(start+deferredFrameBytes, len(a.kittyDeferred))])
			if writeJSON(ws, "kitty", chunk) != nil {
				return
			}
			p.noteBrowserProgress(a.wake)
		}
		a.kittyDeferred = nil
	}

	// Control pongs keep idle browsers attached. Valid browser messages also
	// prove the peer is alive, even when a relay handles control frames itself.
	refreshDeadline := func() error {
		return ws.SetReadDeadline(time.Now().Add(s.browserKeepaliveTimeout))
	}
	if refreshDeadline() != nil {
		return
	}
	ws.SetPongHandler(func(string) error { return refreshDeadline() })
	keepalive := time.NewTicker(s.browserKeepaliveInterval)
	defer keepalive.Stop()

	done = make(chan struct{})
	pongs := make(chan json.RawMessage, 1)
	go func() {
		defer close(done)
		p.readInput(ws, a.wake, pongs, refreshDeadline)
	}()

	var frame [frameBytes]byte
	for {
		select {
		case <-done:
			return
		case <-keepalive.C:
			if ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)) != nil {
				log.Print("browser terminal stream: keepalive ping write failed")
				return
			}
		case pong := <-pongs:
			if writeJSON(ws, "pong", pong) != nil {
				return
			}
		case <-a.wake:
			n, more, exited, expired := p.readOutput(frame[:], offset)
			if expired {
				return // Client resumes or resets from its last consumed offset.
			}
			if exited {
				sendExit(ws)
				return
			}
			if n != 0 && writeBinary(ws, frame[:n]) != nil {
				return
			}
			offset += int64(n)
			if more {
				wakeViewer(a.wake)
			}
		}
	}
}

func (p *pane) readInput(ws *websocket.Conn, owner chan struct{}, pongs chan<- json.RawMessage, refreshDeadline func() error) {
	for {
		var message []json.RawMessage
		if err := ws.ReadJSON(&message); err != nil {
			var netErr net.Error
			switch {
			case errors.As(err, &netErr) && netErr.Timeout():
				log.Print("browser terminal stream: idle read deadline expired")
			case !errors.Is(err, net.ErrClosed) && !websocket.IsCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway, websocket.CloseNoStatusReceived, browserViewerReplaced):
				// Do not log raw errors: they may include client-controlled data.
				log.Print("browser terminal stream: input read failed")
			}
			return
		}
		if len(message) != 2 {
			return
		}
		var kind string
		if json.Unmarshal(message[0], &kind) != nil {
			return
		}
		switch kind {
		case "stdin":
			var input string
			if json.Unmarshal(message[1], &input) != nil || p.writeBrowser(owner, input) != nil {
				return
			}
		case "resize":
			var size struct {
				Width, Height int
				CellWidth     int `json:"cell_width"`
				CellHeight    int `json:"cell_height"`
			}
			if json.Unmarshal(message[1], &size) != nil || size.Width < 2 || size.Width > 500 ||
				size.Height < 1 || size.Height > 500 || size.CellWidth < 0 || size.CellWidth > 1024 || size.CellHeight < 0 || size.CellHeight > 1024 || p.resizeForBrowser(owner, size.Width, size.Height, size.CellWidth, size.CellHeight) != nil {
				return
			}
		case "redraw":
			// Older open pages send this on return or reconnect. Keep their
			// sockets attached without signalling the foreground job.
			if string(message[1]) != "null" {
				return
			}
		case "theme":
			var theme vt.TerminalColors
			if json.Unmarshal(message[1], &theme) != nil || p.setBrowserColors(owner, theme) != nil {
				return
			}
		case "ping":
			select {
			case pongs <- message[1]:
			default:
			}
		default:
			return
		}
		if refreshDeadline() != nil {
			return
		}
	}
}

func writeJSON(ws *websocket.Conn, kind string, data any) error {
	ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
	return ws.WriteJSON([]any{kind, data})
}

func writeBinary(ws *websocket.Conn, data []byte) error {
	ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
	return ws.WriteMessage(websocket.BinaryMessage, data)
}

func sendExit(ws *websocket.Conn) {
	writeJSON(ws, "exit", nil)
	ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
}

func (s *Store) metadata(w http.ResponseWriter, r *http.Request) {
	p := s.lookupPane(r.URL.Query().Get("session"), r.URL.Query().Get("block"))
	if p == nil {
		respond(w, nil, missing("pane"))
		return
	}
	respond(w, p.metadata(), nil)
}
func (s *Store) capture(w http.ResponseWriter, r *http.Request) {
	p := s.lookupPane(r.URL.Query().Get("session"), r.URL.Query().Get("block"))
	if p == nil {
		respond(w, nil, missing("pane"))
		return
	}
	format := r.URL.Query().Get("format")
	if format == "" {
		format = "text"
	}
	if format != "text" && format != "vt" && format != "html" {
		respond(w, nil, invalid("capture format"))
		return
	}
	data, err := p.capture(format, r.URL.Query().Get("trim") != "false", r.URL.Query().Get("unwrap") == "true")
	if errors.Is(err, vt.ErrCaptureLimit) {
		respond(w, nil, &apiError{413, "capture exceeds 4 MiB"})
		return
	}
	if err != nil {
		respond(w, nil, err)
		return
	}
	mime, extension := "text/plain; charset=utf-8", "txt"
	if format == "vt" {
		extension = "vt"
	}
	if format == "html" {
		mime = "text/html; charset=utf-8"
		extension = "html"
		w.Header().Set("Content-Security-Policy", vt.ExportCSP)
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="terminal.%s"`, extension))
	w.Write(data)
}
