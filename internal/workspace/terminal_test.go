package workspace

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"
)

// keepaliveTestStore starts a store with one live pane behind /api/terminal
// and shortens the browser stream keepalive so tests observe it quickly.
func keepaliveTestStore(t *testing.T) string {
	t.Helper()
	store := New("/bin/sh", Sandbox{root: t.TempDir(), host: true})
	store.browserKeepaliveInterval = 20 * time.Millisecond
	store.browserKeepaliveTimeout = 100 * time.Millisecond
	result, err := store.mutate(action{Op: "create"})
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(store.Handler())
	t.Cleanup(func() { ts.Close(); store.Close() })
	item := store.find(result["session_id"].(string))
	for _, p := range item.panes {
		return "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/terminal?session=" + item.ID + "&block=" + p.id
	}
	t.Fatal("create produced no pane")
	return ""
}

// keepaliveReady consumes stream/replay frames until the stream is ready.
func keepaliveReady(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		kind, data, err := conn.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		if kind != websocket.TextMessage {
			continue
		}
		var msg [2]json.RawMessage
		if err := json.Unmarshal(data, &msg); err != nil {
			continue
		}
		var name string
		json.Unmarshal(msg[0], &name)
		if name == "ready" {
			return
		}
		if name == "exit" {
			t.Fatal("pane exited before ready")
		}
	}
}

// A peer whose network dies silently stops ponging; the server must reap the
// stream and release the pane attachment instead of pinning it until TCP
// retransmission gives up (which blocks reconnects with 409 for minutes).
func TestTerminalStreamReapsSilentPeer(t *testing.T) {
	url := keepaliveTestStore(t)
	silent, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	silent.SetPingHandler(func(string) error { return nil }) // swallow server pings
	keepaliveReady(t, silent)

	silent.SetReadDeadline(time.Now().Add(3 * time.Second))
	reaped := false
	for !reaped {
		_, _, err := silent.ReadMessage()
		if err == nil {
			continue
		}
		if netErr, ok := err.(net.Error); ok && netErr.Timeout() {
			t.Fatal("server did not reap silent peer: read timed out without a close")
		}
		reaped = true // the server closed the stream
	}

	// The attachment must be released so a fresh viewer can connect.
	fresh, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatalf("reconnect after reap: %v", err)
	}
	defer fresh.Close()
	keepaliveReady(t, fresh)
}

// A healthy peer answers control pings, so the keepalive must not disturb an
// idle stream that stays interactive across several ping cycles.
func TestTerminalStreamKeepaliveKeepsHealthyPeer(t *testing.T) {
	url := keepaliveTestStore(t)
	live, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer live.Close()
	keepaliveReady(t, live)

	// Like a browser's network process, keep reading so control pings are
	// answered and the stream survives idle periods; gorilla only processes
	// pings when the application reads.
	type readResult struct {
		data []byte
		err  error
	}
	seen := make(chan readResult, 16)
	live.SetReadDeadline(time.Time{})
	go func() {
		for {
			kind, data, err := live.ReadMessage()
			if err != nil {
				seen <- readResult{nil, err}
				return
			}
			if kind == websocket.BinaryMessage {
				seen <- readResult{data: data}
			}
		}
	}()

	time.Sleep(150 * time.Millisecond) // several ping/pong cycles
	if err := live.WriteJSON([]any{"stdin", "echo ALIVE\r"}); err != nil {
		t.Fatal(err)
	}
	timeout := time.After(5 * time.Second)
	for {
		select {
		case got := <-seen:
			if got.err != nil {
				t.Fatalf("healthy peer dropped: %v", got.err)
			}
			if strings.Contains(string(got.data), "ALIVE") {
				return
			}
		case <-timeout:
			t.Fatal("timed out waiting for ALIVE")
		}
	}
}

func TestTerminalModesAcrossPTYReads(t *testing.T) {
	for _, step := range []int{1, 2, 3, 4, 5, 6, 7, 8, 17, 256} {
		var m terminalModes
		feed := func(text string) {
			data := []byte(text)
			for len(data) != 0 {
				n := min(step, len(data))
				m.update(data[:n])
				data = data[n:]
			}
		}
		feed("text\x1b[?1l\x1b[?1004l\x1b[?2004l\x1b[?1h\x1b[?1004h\x1b[?2004h")
		if !m.cursor || !m.paste || !m.focus {
			t.Fatalf("chunk size %d: did not recognize mode set sequences: %+v", step, m)
		}
		feed("\x1b[?20040l\x1b[?10l\x1b[?10040l")
		if !m.cursor || !m.paste || !m.focus {
			t.Fatalf("chunk size %d: changed mode on an unrelated sequence: %+v", step, m)
		}
		feed("\x1b[?1l\x1b[?2004l\x1b[?1004l")
		if m.cursor || m.paste || m.focus {
			t.Fatalf("chunk size %d: did not recognize mode reset sequences: %+v", step, m)
		}
	}
}

func TestReplayAfterHistoryWrap(t *testing.T) {
	p := &pane{history: make([]byte, historyBytes)}
	for i := range 33 {
		p.publish(bytes.Repeat([]byte{byte(i)}, 16<<10))
	}

	a, err := p.attach(0)
	if err != nil {
		t.Fatal(err)
	}
	if !a.Reset || a.Offset != 16<<10 || len(a.replay) != historyBytes {
		t.Fatalf("unexpected replay bounds: reset=%t offset=%d length=%d", a.Reset, a.Offset, len(a.replay))
	}
	for i, value := range a.replay {
		if want := byte(i/(16<<10) + 1); value != want {
			t.Fatalf("replay byte %d = %d, want %d", i, value, want)
		}
	}
}

// A TUI's retained delta stream is not a complete screen after history wraps.
// Only a browser reset needs a fresh application frame; valid resumes and
// native viewers must keep their existing output/resize semantics.
func TestTruncatedBrowserReplayRequestsRedraw(t *testing.T) {
	for _, test := range []struct {
		name    string
		browser bool
		offset  int64
		redraw  bool
	}{
		{"truncated browser", true, 0, true},
		{"valid browser resume", true, historyBytes, false},
		{"truncated native", false, 0, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			cmd := exec.Command("/bin/sh", "-c", `trap 'printf "REDRAW\n"' WINCH; printf 'READY\n'; while :; do read line; done`)
			cmd.Dir = t.TempDir()
			file, err := pty.Start(cmd)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { cmd.Process.Kill(); file.Close(); cmd.Wait() })
			output := make(chan string, 16)
			go func() {
				defer close(output)
				buf := make([]byte, 1024)
				for {
					n, err := file.Read(buf)
					if n > 0 {
						output <- string(buf[:n])
					}
					if err != nil {
						return
					}
				}
			}()
			waitFor := func(marker string, timeout time.Duration) bool {
				timer := time.NewTimer(timeout)
				defer timer.Stop()
				var text string
				for {
					select {
					case chunk, ok := <-output:
						if !ok {
							return false
						}
						text += chunk
						if strings.Contains(text, marker) {
							return true
						}
					case <-timer.C:
						return false
					}
				}
			}
			if !waitFor("READY", 3*time.Second) {
				t.Fatal("foreground job did not start")
			}
			p := &pane{file: file, history: make([]byte, historyBytes)}
			p.publish(bytes.Repeat([]byte("x"), historyBytes+1))
			a, err := p.attachViewer(test.offset, "test", test.browser)
			if err != nil {
				t.Fatal(err)
			}
			defer p.detach(a)
			timeout := 200 * time.Millisecond
			if test.redraw {
				timeout = 3 * time.Second
			}
			if got := waitFor("REDRAW", timeout); got != test.redraw {
				t.Fatalf("redraw = %t, want %t", got, test.redraw)
			}
		})
	}
}

func TestMetadataCacheStableAcrossPolls(t *testing.T) {
	p := &pane{history: make([]byte, historyBytes), size: pty.Winsize{Cols: 80, Rows: 24}}
	first := p.metadataSummary()
	second := p.metadataSummary()
	// Unchanged authoritative state reuses the exact same field map.
	if fmt.Sprintf("%p", first) != fmt.Sprintf("%p", second) {
		t.Fatal("unchanged metadata did not reuse the cached map")
	}
	// Exit-state changes invalidate the cache.
	p.finished = true
	p.exitCode = 3
	third := p.metadataSummary()
	if third["state"] != "error" || third["message"] != "Exited with status 3" {
		t.Fatalf("exit state not reflected: %v", third)
	}
	if fmt.Sprintf("%p", first) == fmt.Sprintf("%p", third) {
		t.Fatal("cached map reused across a state change")
	}
}

func TestSlowViewerCanResume(t *testing.T) {
	p := &pane{history: make([]byte, historyBytes)}
	p.publish([]byte("before"))
	first, err := p.attachFor(-1, "native")
	if err != nil {
		t.Fatal(err)
	}
	for range cap(first.live) + 2 {
		p.publish([]byte("x"))
	}
	if _, err := p.attach(6); err != errPaneAttached {
		t.Fatalf("second viewer: %v", err)
	}
	count := 0
	for data := range first.live {
		count += len(data.output)
	}
	p.detach(first)
	second, err := p.attachFor(6+int64(count), "native")
	if err != nil {
		t.Fatal(err)
	}
	if second.Reset || string(second.replay) != "xx" {
		t.Fatalf("unexpected resume: reset=%t replay=%q", second.Reset, second.replay)
	}
	p.publish([]byte("after"))
	select {
	case data := <-second.live:
		if string(data.output) != "after" {
			t.Fatalf("live output = %q", data.output)
		}
	default:
		t.Fatal("missing live output")
	}
}
