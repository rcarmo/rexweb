package workspace

import (
	"bytes"
	"crypto/rand"
	_ "embed"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"
)

const rexDataProtocol = "rex.data.terminal.v1"
const rexTicketTTL = 60 * time.Second

// A blank 80x24 Ghostty snapshot captured after resetting an idle /bin/cat block in
// Rex 0.1.0-preview.14. It contains no program output or filesystem paths.
//
//go:embed rex_blank.snapshot
var rexBlankSnapshot []byte

type rexTicket struct {
	pane    *pane
	client  *rexClient
	session string
	expires time.Time
}

func (s *rexServer) issueTicket(c *rexClient, session string, p *pane) (fields, error) {
	s.ticketMu.Lock()
	defer s.ticketMu.Unlock()
	now := time.Now()
	for id, ticket := range s.tickets {
		if now.After(ticket.expires) {
			delete(s.tickets, id)
			continue
		}
		select {
		case <-ticket.client.done:
			delete(s.tickets, id)
		default:
		}
	}
	if len(s.tickets) >= 256 {
		return nil, &rexError{"conflict", "too many outstanding data tickets", 409}
	}
	var id [16]byte
	rand.Read(id[:])
	s.tickets[id] = rexTicket{p, c, session, now.Add(rexTicketTTL)}
	return fields{"ticket": base64.RawURLEncoding.EncodeToString(id[:]), "expires_in_ms": rexTicketTTL.Milliseconds()}, nil
}

func (s *rexServer) consumeTicket(id [16]byte) (rexTicket, bool) {
	s.ticketMu.Lock()
	defer s.ticketMu.Unlock()
	ticket, ok := s.tickets[id]
	delete(s.tickets, id)
	if !ok || time.Now().After(ticket.expires) {
		return rexTicket{}, false
	}
	select {
	case <-ticket.client.done:
		return rexTicket{}, false
	default:
		return ticket, true
	}
}

func (s *rexServer) data(w http.ResponseWriter, r *http.Request) {
	select {
	case s.dataStreams <- struct{}{}:
		defer func() { <-s.dataStreams }()
	default:
		http.Error(w, "too many data connections", http.StatusServiceUnavailable)
		return
	}
	ws, err := upgradeRex(w, r, rexDataProtocol)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(4096)
	ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	kind, hello, err := ws.ReadMessage()
	if err != nil {
		return
	}
	if kind != websocket.BinaryMessage || len(hello) == 0 {
		rejectRexData(ws, 5)
		return
	}
	if hello[0] == 2 {
		rejectRexData(ws, 1) // The client must open a new stream with a new ticket.
		return
	}
	if hello[0] != 1 || len(hello) < 17 {
		rejectRexData(ws, 5)
		return
	}
	ticket, ok := s.consumeTicket([16]byte(hello[1:17]))
	if !ok || s.store.lookupPane(ticket.session, ticket.pane.id) != ticket.pane {
		rejectRexData(ws, 1)
		return
	}
	p := ticket.pane
	a, err := p.attachFor(-1, ticket.client.id)
	if err != nil {
		rejectRexData(ws, 2)
		return
	}
	defer p.detach(a)

	var welcome [32]byte
	welcome[0] = 0x81
	rand.Read(welcome[1:17])
	rand.Read(welcome[24:])
	nonce := binary.LittleEndian.Uint64(welcome[24:])
	if nonce == 0 {
		nonce = 1
		binary.LittleEndian.PutUint64(welcome[24:], nonce)
	}
	if writeBinary(ws, welcome[:]) != nil || writeBinary(ws, rexBlankSnapshot) != nil ||
		writeRexResize(ws, nonce, a.size, ticket.client.id) != nil {
		return
	}
	for start := 0; start < len(a.replay); start += 64 << 10 {
		if writeBinary(ws, a.replay[start:min(start+(64<<10), len(a.replay))]) != nil {
			return
		}
	}

	done := make(chan struct{})
	ws.SetReadDeadline(time.Now().Add(45 * time.Second))
	ws.SetPongHandler(func(string) error { return ws.SetReadDeadline(time.Now().Add(45 * time.Second)) })
	go func() {
		defer close(done)
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				return
			}
		}
	}()
	ping := time.NewTicker(15 * time.Second)
	defer ping.Stop()
	updates := a.live
	if a.exited && writeRexAPC(ws, nonce, fields{"type": "child_exited", "exit_code": p.exitStatus()}) != nil {
		return
	}
	for {
		select {
		case <-ticket.client.done:
			return
		case <-done:
			return
		case <-ping.C:
			if ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)) != nil {
				return
			}
		case update, ok := <-updates:
			if !ok {
				if !p.ended() || writeRexAPC(ws, nonce, fields{"type": "child_exited", "exit_code": p.exitStatus()}) != nil {
					return
				}
				updates = nil
				continue
			}
			if update.size != nil {
				if writeRexResize(ws, nonce, *update.size, ticket.client.id) != nil {
					return
				}
			} else if writeBinary(ws, update.output) != nil {
				return
			}
		}
	}
}

func rejectRexData(ws *websocket.Conn, reason byte) {
	writeBinary(ws, []byte{0x82, reason})
	ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1008, "data handshake rejected"), time.Now().Add(time.Second))
}

func writeRexAPC(ws *websocket.Conn, nonce uint64, message fields) error {
	body, err := json.Marshal(message)
	if err != nil {
		return err
	}
	return writeBinary(ws, fmt.Appendf(nil, "\x1b_rex1;%d;%s\x1b\\", nonce, body))
}

func writeRexResize(ws *websocket.Conn, nonce uint64, size pty.Winsize, owner string) error {
	return writeRexAPC(ws, nonce, fields{"type": "resize", "cols": size.Cols, "rows": size.Rows,
		"cell_width_px": size.X / size.Cols, "cell_height_px": size.Y / size.Rows, "owner": owner})
}

type rexKey struct {
	Key       string `json:"key"`
	Mods      string `json:"mods"`
	Consumed  string `json:"consumed_mods"`
	Text      string `json:"text"`
	Unshifted int    `json:"unshifted_codepoint"`
	Action    string `json:"action"`
	Composing bool   `json:"composing"`
}

func modifier(value, name string) bool {
	for _, mod := range strings.FieldsFunc(value, func(r rune) bool { return r == '+' || r == ',' || r == ' ' || r == '|' }) {
		if mod == name {
			return true
		}
	}
	return false
}

func (k rexKey) encode(cursorApplication bool) string {
	if k.Action == "release" || k.Composing || modifier(k.Mods, "super") {
		return ""
	}
	text := k.Text
	switch k.Key {
	case "enter", "numpad_enter":
		text = "\r"
	case "tab":
		text = "\t"
		if modifier(k.Mods, "shift") {
			text = "\x1b[Z"
		}
	case "backspace":
		text = "\x7f"
	case "escape":
		text = "\x1b"
	case "arrow_up", "arrow_down", "arrow_right", "arrow_left", "up", "down", "right", "left":
		final := map[string]string{"up": "A", "down": "B", "right": "C", "left": "D"}[strings.TrimPrefix(k.Key, "arrow_")]
		prefix := "\x1b["
		if cursorApplication {
			prefix = "\x1bO"
		}
		text = prefix + final
	case "home":
		text = "\x1b[H"
	case "end":
		text = "\x1b[F"
	case "insert":
		text = "\x1b[2~"
	case "delete":
		text = "\x1b[3~"
	case "page_up":
		text = "\x1b[5~"
	case "page_down":
		text = "\x1b[6~"
	}

	if modifier(k.Mods, "ctrl") && !modifier(k.Consumed, "ctrl") {
		code := k.Unshifted
		if code == 0 && len(k.Key) == 5 && strings.HasPrefix(k.Key, "key_") {
			code = int(k.Key[4])
		}
		if code >= 'a' && code <= 'z' {
			code -= 'a' - 'A'
		}
		switch {
		case code >= '@' && code <= '_':
			text = string(rune(code & 31))
		case code == ' ':
			text = "\x00"
		}
	}
	if text != "" && modifier(k.Mods, "alt") && !modifier(k.Consumed, "alt") {
		text = "\x1b" + text
	}
	return text
}

type terminalModes struct {
	cursor, paste, focus bool
	tail                 [7]byte // Longest recognized sequence is eight bytes.
	tailLen              int
}

func (m *terminalModes) update(data []byte) {
	var bridge [14]byte
	n := copy(bridge[:], m.tail[:m.tailLen])
	n += copy(bridge[n:], data[:min(len(data), len(m.tail))])
	// Check escapes that might straddle the read boundary, then scan new bytes
	// in order. Normal output without escapes requires just one byte search.
	m.scanModes(bridge[:n], m.tailLen)
	m.scanModes(data, len(data))
	if len(data) >= len(m.tail) {
		m.tailLen = copy(m.tail[:], data[len(data)-len(m.tail):])
	} else {
		m.tailLen = copy(m.tail[:], bridge[max(0, n-len(m.tail)):n])
	}
}

func (m *terminalModes) scanModes(data []byte, starts int) {
	for starts > 0 {
		i := bytes.IndexByte(data[:starts], '\x1b')
		if i < 0 {
			return
		}
		data = data[i:]
		if len(data) >= 5 {
			switch string(data[:5]) {
			case "\x1b[?1h":
				m.cursor = true
			case "\x1b[?1l":
				m.cursor = false
			}
		}
		if len(data) >= 8 {
			switch string(data[:8]) {
			case "\x1b[?2004h":
				m.paste = true
			case "\x1b[?2004l":
				m.paste = false
			case "\x1b[?1004h":
				m.focus = true
			case "\x1b[?1004l":
				m.focus = false
			}
		}
		data = data[1:]
		starts -= i + 1
	}
}

func (p *pane) modes() terminalModes {
	p.mu.Lock()
	defer p.mu.Unlock()
	return terminalModes{cursor: p.vt.cursor, paste: p.vt.paste, focus: p.vt.focus}
}

func (p *pane) mouseModes() []uint16 {
	p.mu.Lock()
	state := p.state
	failed := p.stateErr != nil
	p.mu.Unlock()
	if state == nil || failed {
		return nil
	}
	modes, _ := state.MouseModes()
	return modes
}

func (p *pane) terminalScreenAndModes() (string, []fields) {
	p.mu.Lock()
	state := p.state
	failed := p.stateErr != nil
	fallback := p.vt
	p.mu.Unlock()

	screen := "primary"
	enabled := map[uint16]bool{
		1:    fallback.cursor,
		7:    true,
		25:   true,
		1004: fallback.focus,
		2004: fallback.paste,
	}
	if state != nil && !failed {
		if alt, err := state.AlternateScreen(); err == nil && alt {
			screen = "alternate"
		}
		if mouse, set, reset, err := state.TerminalModes(); err == nil {
			enabled = map[uint16]bool{7: true, 25: true}
			for _, m := range mouse {
				enabled[m] = true
			}
			for _, m := range set {
				enabled[m] = true
			}
			for _, m := range reset {
				enabled[m] = false
			}
		}
	}
	defs := []struct {
		num  uint16
		name string
		def  bool
	}{
		{1, "cursor_keys", false},
		{7, "wraparound", true},
		{9, "x10_mouse", false},
		{25, "cursor_visible", true},
		{1000, "normal_mouse", false},
		{1002, "button_mouse", false},
		{1003, "any_mouse", false},
		{1004, "focus_event", false},
		{1006, "sgr_mouse", false},
		{2004, "bracketed_paste", false},
	}
	out := make([]fields, 0, len(defs))
	for _, d := range defs {
		entry := fields{"name": d.name, "number": d.num, "set": enabled[d.num]}
		if d.def {
			entry["default"] = true
		}
		out = append(out, entry)
	}
	return screen, out
}

func sanitizePasteText(raw string, bracketed bool) string {
	text := strings.Map(func(r rune) rune {
		if r == '\n' {
			return '\r'
		}
		if (r < 32 && r != '\t' && r != '\r') || r == 127 {
			return ' '
		}
		return r
	}, strings.ReplaceAll(raw, "\r\n", "\n"))
	if text != "" && bracketed {
		text = "\x1b[200~" + text + "\x1b[201~"
	}
	return text
}

func encodeNamedKeySpec(spec string, cursorApplication bool) string {
	parts := strings.Split(strings.ToLower(strings.TrimSpace(spec)), "+")
	if len(parts) == 0 || parts[len(parts)-1] == "" {
		return ""
	}
	keyName := parts[len(parts)-1]
	mods := strings.Join(parts[:len(parts)-1], "+")
	k := rexKey{Key: keyName, Mods: mods, Action: "press"}
	if len(keyName) == 1 {
		k.Text = keyName
		k.Unshifted = int(keyName[0])
	}
	return k.encode(cursorApplication)
}

func (s *rexServer) terminalCall(c *rexClient, method string, a rexArgs) (fields, error) {
	p, paneOwner := s.store.lookupRexPaneWithOwner(a.Session, a.Block)
	if p == nil {
		return nil, missing("pane")
	}
	send := func(input string) error {
		if input == "" {
			return nil
		}
		if !p.canControl(c.id) {
			return &rexError{"conflict", "pane is controlled by another terminal connection", 409}
		}
		return p.write(input)
	}
	switch method {
	case "client.key":
		input := a.Key.encode(p.modes().cursor)
		return fields{"handled": false}, send(input)
	case "block.event":
		return fields{}, s.blockEvent(p, a, send)
	}

	var args struct {
		Data  string `json:"data"`
		Parts []struct {
			Text  *string `json:"text"`
			Paste *string `json:"paste"`
			Key   *string `json:"key"`
		} `json:"parts"`
		Format   string `json:"format"`
		Trim     bool   `json:"trim"`
		Unwrap   bool   `json:"unwrap"`
		MaxBytes int    `json:"max_bytes"`
		ID       uint32 `json:"id"`
		Offset   int    `json:"offset"`
		Cols     int    `json:"columns"`
		Rows     int    `json:"rows"`
		Width    int    `json:"cell_width_px"`
		Height   int    `json:"cell_height_px"`
	}
	if len(a.Args) != 0 && json.Unmarshal(a.Args, &args) != nil {
		return nil, invalid("terminal method arguments")
	}
	switch a.Method {
	case "format":
		format := args.Format
		if format == "" {
			format = "text"
		}
		if format != "text" && format != "vt" && format != "html" {
			return nil, invalid("format")
		}
		if args.MaxBytes < 0 {
			return nil, invalid("max_bytes")
		}
		return p.nativeCapture(format, args.Trim, args.Unwrap, args.MaxBytes)
	case "blob_read":
		if args.MaxBytes < 0 {
			return nil, invalid("max_bytes")
		}
		return p.nativeBlob(args.ID, args.Offset, args.MaxBytes)
	case "write":
		if len(args.Data) > 64<<10 {
			return nil, invalid("terminal input length")
		}
		if err := send(args.Data); err != nil {
			return nil, err
		}
		return fields{"bytes_written": len(args.Data)}, nil
	case "input":
		modes := p.modes()
		var combined strings.Builder
		for _, part := range args.Parts {
			count := 0
			if part.Text != nil {
				count++
				combined.WriteString(*part.Text)
			}
			if part.Paste != nil {
				count++
				combined.WriteString(sanitizePasteText(*part.Paste, modes.paste))
			}
			if part.Key != nil {
				count++
				combined.WriteString(encodeNamedKeySpec(*part.Key, modes.cursor))
			}
			if count != 1 {
				return nil, invalid("input part")
			}
			if combined.Len() > 64<<10 {
				return nil, invalid("terminal input length")
			}
		}
		encoded := combined.String()
		if err := send(encoded); err != nil {
			return nil, err
		}
		return fields{"bytes_written": len(encoded)}, nil
	case "resize":
		if args.Cols < 2 || args.Cols > 500 || args.Rows < 1 || args.Rows > 500 ||
			args.Width < 0 || args.Width > 1024 || args.Height < 0 || args.Height > 1024 {
			return nil, invalid("terminal dimensions")
		}
		if !p.canControl(c.id) {
			return nil, &rexError{"conflict", "pane is controlled by another terminal connection", 409}
		}
		return fields{}, p.resizeCells(args.Cols, args.Rows, args.Width, args.Height)
	case "size":
		size := p.currentSize()
		var owner any
		if paneOwner != "" {
			owner = paneOwner
		}
		return fields{"columns": size.Cols, "rows": size.Rows, "cell_width_px": size.X / size.Cols,
			"cell_height_px": size.Y / size.Rows, "owner": owner, "desired": []fields{}}, nil
	case "input_mode":
		return p.inputMode()
	case "modes":
		screen, modes := p.terminalScreenAndModes()
		return fields{"screen": screen, "modes": modes}, nil
	case "ports":
		return fields{"status": "unsupported", "ports": []fields{}, "processes": []fields{}}, nil
	case "clear", "reset":
		return fields{}, nil
	case "title":
		return fields{"title": p.metadata().Title}, nil
	case "pwd":
		pwd := p.metadata().PWD
		if pwd == "" {
			pwd = s.store.sandbox.Root()
		}
		return fields{"pwd": pwd}, nil
	case "process":
		var lastExit any
		if p.ended() {
			lastExit = fields{"exit_code": p.exitStatus()}
		}
		child := fields{"pid": p.process.Pid, "user_id": os.Getuid(), "name": filepath.Base(s.store.shell), "path": s.store.shell,
			"cwd": s.store.sandbox.Root()}
		return fields{"last_exit": lastExit, "child": child, "foreground": child, "ancestors": []fields{}, "home": s.store.sandbox.Home()}, nil
	case "program_status":
		records := []fields{}
		for _, record := range p.metadata().Records {
			kind, progress := any(nil), any(nil)
			if record.Kind != "none" {
				kind = record.Kind
			}
			if record.Progress >= 0 {
				progress = record.Progress
			}
			updatedAt := record.UpdatedAt
			if updatedAt == "" {
				updatedAt = s.started.Format(time.RFC3339Nano)
			}
			records = append(records, fields{
				"state": record.State, "kind": kind, "progress": progress,
				"id": record.ID, "app": record.App, "title": record.Title,
				"msg": record.Message, "message": record.Message, "updated_at": updatedAt,
			})
		}
		return fields{"records": records}, nil
	case "set_theme":
		return fields{}, nil // The native client draws with its selected theme.
	default:
		return nil, &rexError{"method_not_found", "unknown terminal method", 404}
	}
}

func (s *Store) lookupRexPane(sessionID, blockID string) *pane {
	p, _ := s.lookupRexPaneWithOwner(sessionID, blockID)
	return p
}

func (s *Store) lookupRexPaneWithOwner(sessionID, blockID string) (*pane, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	item := s.find(sessionID)
	if item == nil {
		return nil, ""
	}
	if blockID == "" {
		for _, w := range item.tabs {
			if w.id == item.active {
				blockID = w.focused
				break
			}
		}
	}
	p := item.panes[blockID]
	if p == nil {
		return nil, ""
	}
	return p, p.owner
}

func encodeMouseSequence(sgr bool, code, x, y int, release bool) string {
	cx, cy := max(1, x+1), max(1, y+1)
	if sgr {
		final := byte('M')
		if release {
			final = 'm'
		}
		return fmt.Sprintf("\x1b[<%d;%d;%d%c", code, cx, cy, final)
	}
	if cx > 223 || cy > 223 {
		return ""
	}
	b := code
	if release {
		b = (code &^ 3) | 3
	}
	return string([]byte{0x1b, '[', 'M', byte(32 + b), byte(32 + cx), byte(32 + cy)})
}

func mouseModBits(mods string) int {
	bits := 0
	if modifier(mods, "shift") {
		bits |= 4
	}
	if modifier(mods, "alt") {
		bits |= 8
	}
	if modifier(mods, "ctrl") {
		bits |= 16
	}
	return bits
}

func (s *rexServer) blockEvent(p *pane, a rexArgs, send func(string) error) error {
	switch a.Event.Type {
	case "key":
		var key rexKey
		if json.Unmarshal(a.Event.Payload, &key) != nil {
			return invalid("key event")
		}
		return send(key.encode(p.modes().cursor))
	case "paste":
		var paste struct{ Text string }
		if json.Unmarshal(a.Event.Payload, &paste) != nil || len(paste.Text) > 64<<10 {
			return invalid("paste event")
		}
		return send(sanitizePasteText(paste.Text, p.modes().paste))
	case "mouse":
		var m struct {
			Action string `json:"action"`
			Button string `json:"button"`
			X      int    `json:"x"`
			Y      int    `json:"y"`
			Mods   string `json:"mods"`
		}
		if len(a.Event.Payload) != 0 && json.Unmarshal(a.Event.Payload, &m) != nil {
			return invalid("mouse event")
		}
		modes := p.mouseModes()
		hasX10 := slices.Contains(modes, 9)
		hasNormal := slices.Contains(modes, 1000)
		hasButton := slices.Contains(modes, 1002)
		hasAny := slices.Contains(modes, 1003)
		if !hasX10 && !hasNormal && !hasButton && !hasAny {
			return nil
		}
		sgr := slices.Contains(modes, 1006)
		btnCode, hasBtn := 0, true
		switch m.Button {
		case "left", "":
			btnCode = 0
			if m.Button == "" && (m.Action == "move" || m.Action == "drag") {
				btnCode, hasBtn = 3, false
			}
		case "middle":
			btnCode = 1
		case "right":
			btnCode = 2
		case "none":
			btnCode, hasBtn = 3, false
		default:
			return nil
		}
		switch m.Action {
		case "press":
		case "release":
			if hasX10 && !hasNormal && !hasButton && !hasAny {
				return nil
			}
		case "move", "drag":
			if !hasAny && (!hasButton || !hasBtn) {
				return nil
			}
			btnCode += 32
		default:
			return nil
		}
		if !hasX10 || hasNormal || hasButton || hasAny {
			btnCode |= mouseModBits(m.Mods)
		}
		return send(encodeMouseSequence(sgr, btnCode, m.X, m.Y, m.Action == "release"))
	case "wheel":
		var w struct {
			X      int    `json:"x"`
			Y      int    `json:"y"`
			DeltaX int    `json:"delta_x"`
			DeltaY int    `json:"delta_y"`
			Mods   string `json:"mods"`
		}
		if len(a.Event.Payload) != 0 && json.Unmarshal(a.Event.Payload, &w) != nil {
			return invalid("wheel event")
		}
		modes := p.mouseModes()
		if !slices.Contains(modes, 1000) && !slices.Contains(modes, 1002) && !slices.Contains(modes, 1003) {
			return nil
		}
		sgr := slices.Contains(modes, 1006)
		var out strings.Builder
		mods := mouseModBits(w.Mods)
		if w.DeltaY < 0 {
			out.WriteString(encodeMouseSequence(sgr, 64|mods, w.X, w.Y, false))
		} else if w.DeltaY > 0 {
			out.WriteString(encodeMouseSequence(sgr, 65|mods, w.X, w.Y, false))
		}
		if w.DeltaX < 0 {
			out.WriteString(encodeMouseSequence(sgr, 66|mods, w.X, w.Y, false))
		} else if w.DeltaX > 0 {
			out.WriteString(encodeMouseSequence(sgr, 67|mods, w.X, w.Y, false))
		}
		return send(out.String())
	case "focus":
		var focus struct{ Action string }
		if json.Unmarshal(a.Event.Payload, &focus) != nil || (focus.Action != "in" && focus.Action != "out") {
			return invalid("focus event")
		}
		if p.modes().focus {
			if focus.Action == "in" {
				return send("\x1b[I")
			}
			return send("\x1b[O")
		}
		return nil
	default:
		return unsupported("unsupported terminal event")
	}
}
