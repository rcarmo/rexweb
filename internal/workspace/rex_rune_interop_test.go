package workspace

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestRexRuneInteropProtocol(t *testing.T) {
	wasm, err := os.ReadFile(filepath.Join("..", "..", "web", "node_modules", "ghostty-web", "ghostty-vt.wasm"))
	if err != nil {
		wasm, err = os.ReadFile(filepath.Join("..", "..", "web", "dist", "static", "js", "ghostty-vt.wasm"))
	}
	if err != nil {
		t.Fatalf("read ghostty-vt.wasm: %v", err)
	}

	store := New("/bin/sh", Sandbox{root: t.TempDir(), host: true})
	if err := store.EnableVT(context.Background(), wasm); err != nil {
		t.Fatal(err)
	}
	if err := store.EnsureDefault(); err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(store.RexHandler())
	t.Cleanup(func() { ts.Close(); store.Close() })

	dialer := websocket.Dialer{Subprotocols: []string{rexControlProtocol}}
	ws, _, err := dialer.Dial("ws"+strings.TrimPrefix(ts.URL, "http")+"/api/control", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()

	if err := ws.WriteJSON(fields{"type": "hello", "api_revision": 12, "api_min_revision": 12}); err != nil {
		t.Fatal(err)
	}
	var welcome map[string]any
	if err := ws.ReadJSON(&welcome); err != nil || welcome["type"] != "welcome" {
		t.Fatalf("welcome: %v %+v", err, welcome)
	}

	seqReq := 0
	call := func(method string, payload any) map[string]any {
		t.Helper()
		seqReq++
		id := string(rune('0'+seqReq/10)) + string(rune('0'+seqReq%10))
		if err := ws.WriteJSON(fields{"type": "request", "id": id, "method": method, "payload": payload}); err != nil {
			t.Fatalf("%s write: %v", method, err)
		}
		ws.SetReadDeadline(time.Now().Add(5 * time.Second))
		for {
			var msg struct {
				Type    string          `json:"type"`
				ID      string          `json:"id"`
				Payload map[string]any  `json:"payload"`
				Error   *map[string]any `json:"error"`
			}
			if err := ws.ReadJSON(&msg); err != nil {
				t.Fatalf("%s read: %v", method, err)
			}
			if msg.Type != "response" || msg.ID != id {
				continue
			}
			if msg.Error != nil {
				t.Fatalf("%s error: %+v", method, *msg.Error)
			}
			return msg.Payload
		}
	}

	// 1. session.bootstrap and server.status must include server_status.config.{generation, hash}.
	boot := call("session.bootstrap", fields{
		"event_scope": "all",
		"data_tickets": []fields{{
			"creator_name": rexTerminalCreator,
			"data_ref_id":  "terminal",
			"subprotocol":  rexDataProtocol,
		}},
	})
	status, ok := boot["server_status"].(map[string]any)
	if !ok {
		t.Fatalf("missing server_status: %+v", boot)
	}
	cfg, ok := status["config"].(map[string]any)
	if !ok || cfg["generation"] != float64(1) || cfg["hash"] != "" {
		t.Fatalf("invalid server_status.config: %+v", status["config"])
	}
	directStatus := call("server.status", fields{})
	if _, ok := directStatus["config"].(map[string]any); !ok {
		t.Fatalf("server.status missing config: %+v", directStatus)
	}

	// 2. hosts.list must include hash.
	hosts := call("hosts.list", fields{})
	if _, ok := hosts["hash"].(string); !ok {
		t.Fatalf("hosts.list missing hash: %+v", hosts)
	}

	// 3. session.create initial_windows must include revision, and blocks must advertise ui: ["terminal"].
	created := call("session.create", fields{"label": "rune-test"})
	sid := created["session_id"].(string)
	initWins := created["initial_windows"].([]any)
	win0 := initWins[0].(map[string]any)
	if win0["revision"] != float64(1) {
		t.Fatalf("initial_windows[0] missing revision: %+v", win0)
	}
	attached := call("session.attach", fields{"session_id": sid})
	view := attached["view"].(map[string]any)
	layer0 := view["windows"].([]any)[0].(map[string]any)["layers"].([]any)[0].(map[string]any)
	block0 := layer0["blocks"].([]any)[0].(map[string]any)
	bid := block0["block_id"].(string)
	ui, ok := block0["ui"].([]any)
	if !ok || len(ui) == 0 || ui[0] != "terminal" {
		t.Fatalf("expected ui=[terminal] on shell block, got %+v", block0)
	}

	// 4. Relative pane and window focus navigation (including unchanged revision when at edge without wrap).
	revBefore := view["revision"].(float64)
	noopNext := call("session.focus_next_window", fields{"session_id": sid})
	if noopNext["revision"] != revBefore {
		t.Fatalf("expected unchanged revision on single-window focus_next_window: %v vs %v", noopNext["revision"], revBefore)
	}
	splitRes := call("session.new_split", fields{
		"session_id": sid,
		"anchor_id":  bid,
		"direction":  "horizontal",
		"side":       "after",
		"focus":      false,
	})
	rightID := splitRes["block_ids"].([]any)[0].(string)
	dirRes := call("session.focus_direction", fields{"session_id": sid, "direction": "right"})
	if dirRes["revision"].(float64) <= splitRes["revision"].(float64) {
		t.Fatalf("focus_direction right did not advance revision: %+v", dirRes)
	}
	afterDir := call("session.view", fields{"session_id": sid})
	if got := afterDir["windows"].([]any)[0].(map[string]any)["focused_block_id"]; got != rightID {
		t.Fatalf("expected focused_block_id=%s after focus_direction right, got %v", rightID, got)
	}
	edgeRes := call("session.focus_next_pane", fields{"session_id": sid, "wrap": false})
	if edgeRes["revision"] != dirRes["revision"] {
		t.Fatalf("expected unchanged revision at right edge without wrap")
	}
	wrapRes := call("session.focus_next_pane", fields{"session_id": sid, "wrap": true})
	if wrapRes["revision"].(float64) <= edgeRes["revision"].(float64) {
		t.Fatalf("expected wrapped focus_next_pane to advance revision")
	}

	// 5. Terminal methods required by rexrs / Rex Rune.
	call("session.own_block", fields{"session_id": sid, "block_ids": []string{bid}})
	sizeRes := call(rexTerminalCreator+".size", fields{"session_id": sid, "block_id": bid, "args": fields{}})
	if sizeRes["owner"] == nil {
		t.Fatalf("expected non-nil owner in size response after own_block: %+v", sizeRes)
	}
	procRes := call(rexTerminalCreator+".process", fields{"session_id": sid, "block_id": bid, "args": fields{}})
	if _, hasLastExit := procRes["last_exit"]; !hasLastExit {
		t.Fatalf("process response missing last_exit key: %+v", procRes)
	}
	child := procRes["child"].(map[string]any)
	if _, ok := child["user_id"].(float64); !ok {
		t.Fatalf("process.child missing user_id: %+v", child)
	}
	modesRes := call(rexTerminalCreator+".modes", fields{"session_id": sid, "block_id": bid, "args": fields{}})
	if modesRes["screen"] != "primary" {
		t.Fatalf("expected primary screen, got %+v", modesRes)
	}
	portsRes := call(rexTerminalCreator+".ports", fields{"session_id": sid, "block_id": bid, "args": fields{}})
	if portsRes["status"] != "unsupported" {
		t.Fatalf("expected unsupported ports status, got %+v", portsRes)
	}
	writeRes := call(rexTerminalCreator+".write", fields{
		"session_id": sid,
		"block_id":   bid,
		"args":       fields{"data": "printf '\\033]7501;state=working:id=t1:app=pi:msg=UnVubmluZw==\\007'\r"},
	})
	if writeRes["bytes_written"] == nil || writeRes["bytes_written"].(float64) <= 0 {
		t.Fatalf("write missing bytes_written: %+v", writeRes)
	}
	inputRes := call(rexTerminalCreator+".input", fields{
		"session_id": sid,
		"block_id":   bid,
		"args":       fields{"parts": []fields{{"text": "echo rune-input-ok"}, {"key": "enter"}}},
	})
	if inputRes["bytes_written"] == nil || inputRes["bytes_written"].(float64) <= 0 {
		t.Fatalf("input missing bytes_written: %+v", inputRes)
	}

	// Wait briefly for OSC 7501 status to reach VT state and verify updated_at + msg.
	var records []any
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		ps := call(rexTerminalCreator+".program_status", fields{"session_id": sid, "block_id": bid, "args": fields{}})
		records = ps["records"].([]any)
		if len(records) > 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if len(records) == 0 {
		t.Fatalf("expected OSC 7501 program_status record")
	}
	rec0 := records[0].(map[string]any)
	if rec0["msg"] != "Running" || rec0["updated_at"] == nil || rec0["updated_at"] == "" {
		t.Fatalf("program_status record missing msg/updated_at: %+v", rec0)
	}

	// 6. Mouse and wheel block.event must succeed quietly when mouse tracking is off, and encode SGR when on.
	call("block.event", fields{
		"session_id": sid,
		"block_id":   bid,
		"event":      fields{"type": "mouse", "payload": json.RawMessage(`{"action":"press","button":"left","x":4,"y":2}`)},
	})
	call("block.event", fields{
		"session_id": sid,
		"block_id":   bid,
		"event":      fields{"type": "wheel", "payload": json.RawMessage(`{"x":4,"y":2,"delta_x":0,"delta_y":-1}`)},
	})
}
