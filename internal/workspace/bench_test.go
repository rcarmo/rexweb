package workspace

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"testing"

	"rexweb/internal/vt"
)

// buildBenchEngine loads the bundled Ghostty WASM once for benchmarks.
func buildBenchEngine(b *testing.B) *vt.Engine {
	b.Helper()
	wasm, err := os.ReadFile("../../web/dist/static/js/ghostty-vt.wasm")
	if err != nil {
		b.Fatalf("load wasm: %v", err)
	}
	engine, err := vt.NewEngine(context.Background(), wasm)
	if err != nil {
		b.Fatalf("new engine: %v", err)
	}
	b.Cleanup(func() { engine.Close() })
	return engine
}

// tuiFrame is a realistic btop-style incremental frame: cursor movements,
// SGR sequences, box drawing and a status line. It is typical of the output
// a running dashboard TUI produces on each refresh tick.
func tuiFrame(cols int) []byte {
	var buf bytes.Buffer
	buf.WriteString("\x1b[?25l")
	for row := 0; row < 24; row++ {
		fmt.Fprintf(&buf, "\x1b[%d;1H", row+1)
		for col := 0; col < cols; col += 8 {
			buf.WriteString("\x1b[3m\x1b[1m▞▟▚▙▛▜▝▘")
		}
		buf.WriteString("\x1b[0m\x1b[K")
	}
	buf.WriteString("\x1b[24;1H\x1b[7m STATUS 0% \x1b[0m\x1b[?25h")
	return buf.Bytes()
}

func BenchmarkPublishRealFeed(b *testing.B) {
	engine := buildBenchEngine(b)
	state, err := engine.NewTerminal(context.Background(), 80, 24)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { state.Close() })
	p := &pane{history: make([]byte, historyBytes), state: state}
	frame := tuiFrame(80)
	// Warm the wazevo compilation cache and parser metadata so the timed loop
	// reflects steady-state per-feed cost, not one-time lazy compilation.
	for i := 0; i < 400; i++ {
		p.publish(frame)
	}
	b.ReportAllocs()
	b.SetBytes(int64(len(frame)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		p.publish(frame)
	}
}

func BenchmarkPublishNoState(b *testing.B) {
	// The frontier around the VT feed: history slice, terminal-mode detector,
	// native copy and channel wake.
	p := &pane{history: make([]byte, historyBytes)}
	frame := tuiFrame(80)
	b.ReportAllocs()
	b.SetBytes(int64(len(frame)))
	for i := 0; i < b.N; i++ {
		p.publish(frame)
	}
}

func BenchmarkCopyHistory(b *testing.B) {
	p := &pane{history: make([]byte, historyBytes)}
	for i := range 256 {
		p.publish(bytes.Repeat([]byte{byte(i)}, 16<<10))
	}
	b.ResetTimer()
	dst := make([]byte, 32<<10)
	b.ReportAllocs()
	b.SetBytes(int64(len(dst)))
	for i := 0; i < b.N; i++ {
		p.readOutput(dst, p.end-int64(len(dst)))
	}
}

func BenchmarkMetadataSummaryCached(b *testing.B) {
	engine := buildBenchEngine(b)
	state, err := engine.NewTerminal(context.Background(), 80, 24)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { state.Close() })
	p := &pane{history: make([]byte, historyBytes), state: state}
	// Populate status records once; thereafter the poll is unchanged.
	p.publish([]byte("\x1b]7501;state=working:progress=42:app=bench\x07"))
	p.metadataSummary() // warm the cache
	b.ResetTimer()
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		p.metadataSummary()
	}
}

func BenchmarkAttachReplay(b *testing.B) {
	p := &pane{history: make([]byte, historyBytes)}
	for i := range 256 {
		p.publish(bytes.Repeat([]byte{byte(i)}, 16<<10))
	}
	b.ResetTimer()
	b.ReportAllocs()
	b.SetBytes(historyBytes)
	for i := 0; i < b.N; i++ {
		a, err := p.attach(p.end - historyBytes)
		if err != nil {
			b.Fatal(err)
		}
		p.detach(a)
	}
}
