package workspace

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"
	"rexweb/internal/vt"
)

func buildTestVTEngine(t *testing.T) *vt.Engine {
	t.Helper()
	wasm, err := os.ReadFile("../../web/dist/static/js/ghostty-vt.wasm")
	if err != nil {
		t.Fatalf("load wasm: %v", err)
	}
	engine, err := vt.NewEngine(context.Background(), wasm)
	if err != nil {
		t.Fatalf("new engine: %v", err)
	}
	t.Cleanup(func() { engine.Close() })
	return engine
}

func testKittyPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 32, 24))
	for y := range 24 {
		for x := range 32 {
			img.SetNRGBA(x, y, color.NRGBA{R: uint8(x * 7), G: uint8(y * 9), B: 180, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestTrimDanglingAPC(t *testing.T) {
	if got := trimDanglingAPC([]byte("AAAA\x1b\\next")); got != 6 {
		t.Fatalf("dangling APC trim = %d, want 6", got)
	}
	orphaned := []byte("AAAA\x1b\\\x1b_Gm=1;BBBB\x1b\\\x1b_Gm=0;CCCC\x1b\\next")
	if got := trimDanglingAPC(orphaned); string(orphaned[got:]) != "next" {
		t.Fatalf("orphaned continuation trim left %q, want %q", orphaned[got:], "next")
	}
	orphanAligned := []byte("\x1b_Gm=1;BBBB\x1b\\\x1b_Gm=0;CCCC\x1b\\\x1b_Ga=p,i=7\x1b\\")
	if got := trimDanglingAPC(orphanAligned); string(orphanAligned[got:]) != "\x1b_Ga=p,i=7\x1b\\" {
		t.Fatalf("aligned orphan continuation trim left %q", orphanAligned[got:])
	}
	if got := trimDanglingAPC([]byte("\x1b_Ga=T;AAAA\x1b\\next")); got != 0 {
		t.Fatalf("complete APC trim = %d, want 0", got)
	}
	if got := trimDanglingAPC([]byte("plain line\r\n")); got != 0 {
		t.Fatalf("plain line trim = %d, want 0", got)
	}
	if got := trimDanglingAPC(bytes.Repeat([]byte("A"), 9000)); got != 0 {
		t.Fatalf("unterminated payload trim = %d, want 0", got)
	}
}

func TestTruncatedAttachmentIncludesKittySnapshot(t *testing.T) {
	engine := buildTestVTEngine(t)
	encoded := base64.StdEncoding.EncodeToString(testKittyPNG(t))

	t.Run("alternate screen", func(t *testing.T) {
		state, err := engine.NewTerminal(context.Background(), 80, 24)
		if err != nil {
			t.Fatal(err)
		}
		defer state.Close()
		_ = state.Resize(80, 24, 9, 18)

		p := &pane{
			history:      make([]byte, historyBytes),
			browserDrain: make(chan struct{}, 1),
			state:        state,
			size:         pty.Winsize{Cols: 80, Rows: 24, X: 720, Y: 432},
		}
		p.publish(fmt.Appendf(nil, "\x1b[?1049h\x1b_Ga=t,f=100,q=2,i=11;%s\x1b\\\x1b[3;2H\x1b_Ga=T,f=100,q=2,i=22,c=12,r=4;%s\x1b\\", encoded, encoded))
		// Place an APC chunk whose prefix will age out by 3 bytes once historyBytes wraps.
		p.publish([]byte("\x1b_Gm=0;QUFBQQ==\x1b\\TAIL"))
		remaining := historyBytes - 17
		for remaining > 0 {
			n := min(remaining, 16<<10)
			p.publish(bytes.Repeat([]byte("x"), n))
			remaining -= n
		}

		a, err := p.attach(0)
		if err != nil {
			t.Fatal(err)
		}
		defer p.detach(a)
		if !a.Reset || !a.AltScreen || len(a.screen) == 0 || len(a.kitty) == 0 {
			t.Fatalf("unexpected attachment: reset=%t alt=%t screen=%d kitty=%d", a.Reset, a.AltScreen, len(a.screen), len(a.kitty))
		}
		if !strings.Contains(string(a.kitty), "i=11,") || !strings.Contains(string(a.kitty), "i=22,") {
			t.Fatalf("missing uploaded Kitty IDs in snapshot (%d bytes)", len(a.kitty))
		}
		if !bytes.HasPrefix(a.replay, []byte("TAIL")) {
			t.Fatalf("dangling APC was not trimmed cleanly: prefix=%q", a.replay[:min(16, len(a.replay))])
		}
	})

	t.Run("primary screen", func(t *testing.T) {
		state, err := engine.NewTerminal(context.Background(), 80, 24)
		if err != nil {
			t.Fatal(err)
		}
		defer state.Close()
		_ = state.Resize(80, 24, 9, 18)

		p := &pane{
			history:      make([]byte, historyBytes),
			browserDrain: make(chan struct{}, 1),
			state:        state,
			size:         pty.Winsize{Cols: 80, Rows: 24, X: 720, Y: 432},
		}
		p.publish(fmt.Appendf(nil, "before-image\r\n\x1b_Ga=T,f=100,q=2,i=33,c=12,r=4;%s\x1b\\\r\n", encoded))
		// Push the original upload past historyBytes using a discarded second upload ID.
		for range (historyBytes / 4096) + 4 {
			p.publish([]byte("\x1b_Ga=t,f=24,s=1,v=1,q=2,i=99,m=1;" + strings.Repeat("A", 4000) + "\x1b\\"))
		}
		p.publish([]byte("\x1b_Gm=0;QUFB\x1b\\$ "))

		a, err := p.attach(0)
		if err != nil {
			t.Fatal(err)
		}
		defer p.detach(a)
		if !a.Reset || a.AltScreen || len(a.screen) == 0 || len(a.kitty) == 0 || len(a.replay) != 0 || a.Offset != p.end {
			t.Fatalf("unexpected primary attachment: reset=%t alt=%t screen=%d kitty=%d replay=%d offset=%d end=%d", a.Reset, a.AltScreen, len(a.screen), len(a.kitty), len(a.replay), a.Offset, p.end)
		}
		if !strings.Contains(string(a.kitty), "i=33,") {
			t.Fatalf("missing primary Kitty image i=33 in snapshot")
		}
	})
}

func TestPaceLiveBrowserDrainingAndStalled(t *testing.T) {
	t.Run("draining viewer never expires multi-megabyte burst", func(t *testing.T) {
		p := &pane{history: make([]byte, historyBytes), browserDrain: make(chan struct{}, 1)}
		a, err := p.attach(0)
		if err != nil {
			t.Fatal(err)
		}
		defer p.detach(a)

		const totalBytes = 2 << 20
		done := make(chan int, 1)
		errCh := make(chan string, 1)
		go func() {
			var offset int64
			var received int
			var frame [32 << 10]byte
			for received < totalBytes {
				<-a.wake
				for {
					n, more, _, expired := p.readOutput(frame[:], offset)
					if expired {
						errCh <- fmt.Sprintf("live stream expired at offset %d", offset)
						return
					}
					if n == 0 {
						break
					}
					offset += int64(n)
					received += n
					time.Sleep(200 * time.Microsecond)
					if !more {
						break
					}
				}
			}
			done <- received
		}()

		chunk := bytes.Repeat([]byte("K"), 32<<10)
		for sent := 0; sent < totalBytes; sent += len(chunk) {
			p.paceLiveBrowser()
			p.publish(chunk)
		}

		select {
		case msg := <-errCh:
			t.Fatal(msg)
		case got := <-done:
			if got != totalBytes {
				t.Fatalf("received %d bytes, want %d", got, totalBytes)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out draining paced burst")
		}
	})

	t.Run("stalled viewer does not block PTY", func(t *testing.T) {
		p := &pane{history: make([]byte, historyBytes), browserDrain: make(chan struct{}, 1)}
		a, err := p.attach(0)
		if err != nil {
			t.Fatal(err)
		}
		defer p.detach(a)

		p.publish(make([]byte, liveBrowserHighWater+4096))
		p.mu.Lock()
		p.browserProgress = time.Now().Add(-liveBrowserStallTimeout - 50*time.Millisecond)
		p.mu.Unlock()

		start := time.Now()
		p.paceLiveBrowser()
		if elapsed := time.Since(start); elapsed > 50*time.Millisecond {
			t.Fatalf("stalled viewer blocked paceLiveBrowser for %v", elapsed)
		}
	})
}
