package vt

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"testing"
)

// tuiFrame mirrors the workspace benchmark's realistic dashboard-TUI frame:
// cursor moves, SGR/box-drawing output and a status line. It is typical of a
// running btop-style refresh tick.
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

// TestFeedSteadyStateAllocationBudget pins the steady-state per-feed allocation
// budget. After warming the compiler cache, a feed should allocate a small,
// bounded number of objects. Regressing to the close-on-done behavior would
// push this well above the threshold.
func TestFeedSteadyStateAllocationBudget(t *testing.T) {
	state, err := testEngine(t).NewTerminal(context.Background(), 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	frame := tuiFrame(80)
	for i := 0; i < 400; i++ {
		if _, err := state.Feed(frame); err != nil {
			t.Fatalf("warmup feed %d: %v", i, err)
		}
	}
	allocs := testing.AllocsPerRun(200, func() {
		if _, err := state.Feed(frame); err != nil {
			t.Fatal(err)
		}
	})
	t.Logf("steady-state Feed allocates %.1f objects/op", allocs)
	if allocs >= 18 {
		t.Fatalf("steady-state Feed allocates %.1f objects/op; expected < 18", allocs)
	}
}

// TestFeedReturnsNilWithoutReplies checks that a feed that produced no terminal
// replies returns a nil slice (no per-read reply allocation).
func TestFeedReturnsNilWithoutReplies(t *testing.T) {
	state, err := testEngine(t).NewTerminal(context.Background(), 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	replies, err := state.Feed([]byte("plain text line\n"))
	if err != nil {
		t.Fatal(err)
	}
	if replies != nil {
		t.Fatalf("expected nil replies, got %q", replies)
	}
}

func BenchmarkTerminalColours(b *testing.B) {
	wasm, err := os.ReadFile("../../web/dist/static/js/ghostty-vt.wasm")
	if err != nil {
		b.Fatal(err)
	}
	engine, err := NewEngine(context.Background(), wasm)
	if err != nil {
		b.Fatal(err)
	}
	defer engine.Close()
	state, err := engine.NewTerminal(context.Background(), 80, 24)
	if err != nil {
		b.Fatal(err)
	}
	defer state.Close()
	colours := DefaultTerminalColors()
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if err := state.SetColors(colours); err != nil {
			b.Fatal(err)
		}
	}
}
