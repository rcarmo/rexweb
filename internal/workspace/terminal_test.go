package workspace

import (
	"bytes"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"
)

const testBrowserTimeout = 300 * time.Millisecond

// keepaliveTestStore starts a store with one live pane behind /api/terminal
// and shortens the browser stream keepalive so tests observe it quickly.
func keepaliveTestStore(t *testing.T) string {
	t.Helper()
	store := New("/bin/sh", Sandbox{root: t.TempDir(), host: true})
	store.browserKeepaliveInterval = 20 * time.Millisecond
	store.browserKeepaliveTimeout = testBrowserTimeout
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

func TestBrowserViewerHandoffGuardsOwnership(t *testing.T) {
	p := &pane{history: []byte("output"), end: 6}
	first, err := p.attach(-1)
	if err != nil {
		t.Fatal(err)
	}
	oldSocket := new(websocket.Conn)
	if !p.bindBrowserSocket(first, oldSocket) {
		t.Fatal("could not register first viewer")
	}
	second, old, err := p.replaceBrowser(3, new(websocket.Conn))
	if err != nil || old != oldSocket || second.Reset || string(second.replay) != "put" {
		t.Fatalf("handoff did not resume at the consumed offset: %+v, %v", second, err)
	}
	if p.writeBrowser(first.wake, "stale input") != errPaneAttached || p.resizeForBrowser(first.wake, 80, 24, 0, 0) != errPaneAttached {
		t.Fatal("replaced viewer may still mutate the PTY")
	}
	p.detach(first)
	if _, err := p.attach(-1); err != errPaneAttached {
		t.Fatal("detaching the old viewer freed the new viewer's slot")
	}
	if metadata := p.metadataSummary(); !metadata.ViewerBusy || !metadata.BrowserViewer {
		t.Fatal("browser viewer was not advertised")
	}
	p.detach(second)
	native, err := p.attachFor(-1, "native-client")
	if err != nil {
		t.Fatal(err)
	}
	defer p.detach(native)
	if _, _, err := p.replaceBrowser(-1, new(websocket.Conn)); err != errPaneAttached {
		t.Fatal("browser handoff displaced a native viewer")
	}
	if metadata := p.metadataSummary(); !metadata.ViewerBusy || metadata.BrowserViewer {
		t.Fatal("native viewer was advertised as replaceable")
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

	// The socket closes before the handler releases its attachment. Permit a
	// transient 409 during cleanup, but fail if the pane remains pinned.
	deadline := time.Now().Add(2 * time.Second)
	for {
		fresh, resp, err := websocket.DefaultDialer.Dial(url, nil)
		if err == nil {
			defer fresh.Close()
			keepaliveReady(t, fresh)
			return
		}
		if resp != nil {
			resp.Body.Close()
		}
		if resp == nil || resp.StatusCode != http.StatusConflict || time.Now().After(deadline) {
			t.Fatalf("reconnect after reap: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestTerminalStreamKeepaliveKeepsHealthyPeer(t *testing.T) {
	t.Run("control pongs", func(t *testing.T) { testTerminalActivity(t, false) })
	t.Run("application heartbeats only", func(t *testing.T) { testTerminalActivity(t, true) })
}

func testTerminalActivity(t *testing.T, appOnly bool) {
	t.Helper()
	url := keepaliveTestStore(t)
	live, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer live.Close()
	if appOnly {
		live.SetPingHandler(func(string) error { return nil })
	}
	keepaliveReady(t, live)

	// Keep reading: gorilla processes control frames only while reading. Verify
	// actual shell output, not the terminal echo of the command we typed.
	const marker = "REX-KEEPALIVE-OK"
	result := make(chan error, 1)
	if err := live.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	go func() {
		var output bytes.Buffer
		for {
			kind, data, err := live.ReadMessage()
			if err != nil {
				result <- err
				return
			}
			if kind == websocket.BinaryMessage {
				output.Write(data)
				if bytes.Contains(output.Bytes(), []byte(marker)) {
					result <- nil
					return
				}
			}
		}
	}()

	// In app-only mode, send the same heartbeat as the browser, but never
	// answer a control ping. Wait longer than the original read deadline.
	heartbeat := time.NewTicker(20 * time.Millisecond)
	defer heartbeat.Stop()
	observe := time.NewTimer(2 * testBrowserTimeout)
	defer observe.Stop()
observePeer:
	for {
		select {
		case err := <-result:
			t.Fatalf("stream ended before shell command: %v", err)
		case <-observe.C:
			break observePeer
		case <-heartbeat.C:
			if appOnly {
				if err := live.WriteJSON([]any{"ping", nil}); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	if err := live.WriteJSON([]any{"stdin", "printf 'REX-KEEPALIVE-%s\\n' OK\r"}); err != nil {
		t.Fatal(err)
	}
	if err := <-result; err != nil {
		t.Fatalf("shell output not observed: %v", err)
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

// A truncated attachment must not signal an ordinary foreground shell.
// The browser integration suite also checks a successful alternate repaint.
func TestBrowserReplayDoesNotSignalOrdinaryShell(t *testing.T) {
	for _, test := range []struct {
		name    string
		browser bool
		offset  int64
	}{
		{"truncated browser", true, 0},
		{"valid browser resume", true, historyBytes},
		{"truncated native", false, 0},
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
			p.redrawTruncatedBrowser(a)
			if waitFor("REDRAW", 150*time.Millisecond) {
				t.Fatal("an ordinary shell was signalled during replay")
			}
		})
	}
}

func TestMetadataCacheStableAcrossPolls(t *testing.T) {
	p := &pane{history: make([]byte, historyBytes), size: pty.Winsize{Cols: 80, Rows: 24}}
	first := p.metadataSummary()
	second := p.metadataSummary()
	if first != second {
		t.Fatal("unchanged metadata did not reuse the cached value")
	}
	// Exit-state changes invalidate the cache.
	p.finished = true
	p.exitCode = 3
	third := p.metadataSummary()
	if third.State != "error" || third.Message != "Exited with status 3" {
		t.Fatalf("exit state not reflected: %v", third)
	}
	if first == third {
		t.Fatal("cached value reused across a state change")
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
