package vt

import (
	"bytes"
	"context"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"os"
	"slices"
	"strings"
	"testing"
)

func testEngine(t *testing.T) *Engine {
	t.Helper()
	wasm, err := os.ReadFile("../../web/dist/static/js/ghostty-vt.wasm")
	if err != nil {
		t.Fatal("build frontend before VT tests:", err)
	}
	engine, err := NewEngine(context.Background(), wasm)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(engine.Close)
	return engine
}
func TestMouseModes(t *testing.T) {
	state, err := testEngine(t).NewTerminal(context.Background(), 40, 5)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	for _, step := range []struct {
		input string
		want  []uint16
	}{
		{"", nil},
		{"\x1b[?1002h\x1b[?1015h\x1b[?1006h", []uint16{1002, 1006}},
		{"\x1b[?1006l", []uint16{1002}},
		{"\x1b[?1002l", nil},
		{"\x1b[?1003;1006h", []uint16{1003, 1006}},
		{"\x1bc", nil},
	} {
		if _, err := state.Feed([]byte(step.input)); err != nil {
			t.Fatal(err)
		}
		if got, err := state.MouseModes(); err != nil || !slices.Equal(got, step.want) {
			t.Fatalf("after %q: mouse modes %v, want %v; err=%v", step.input, got, step.want, err)
		}
	}

	if _, err := state.Feed([]byte("\x1b[?1049h\x1b[?7l\x1b[?25l\x1b[?1h\x1b[?1004h\x1b[?2004h\x1b[1;1Hbtop\x1b[5;3Hpi")); err != nil {
		t.Fatal(err)
	}
	mouse, set, reset, err := state.TerminalModes()
	if err != nil {
		t.Fatal(err)
	}
	if len(mouse) != 0 || !slices.Equal(set, []uint16{1, 1004, 2004}) || !slices.Equal(reset, []uint16{7, 25}) {
		t.Fatalf("TerminalModes() = (%v, %v, %v), want ([], [1 1004 2004], [7 25])", mouse, set, reset)
	}
	snapshot, err := state.ScreenSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	snapText := string(snapshot)
	if strings.Contains(snapText, "\x1b]4;") || !strings.Contains(snapText, "\x1b[?25l") || !strings.Contains(snapText, "\x1b[?7l") || !strings.Contains(snapText, "btop") || !strings.Contains(snapText, "pi") {
		t.Fatalf("unexpected ScreenSnapshot(): %q", snapText)
	}
}

func TestHeadlessCapture(t *testing.T) {
	engine := testEngine(t)
	state, err := engine.NewTerminal(context.Background(), 40, 5)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	for _, data := range []string{"hello λ\r\n", "\x1b[1;31mred\x1b[0m <script>\r\n"} {
		if _, err = state.Feed([]byte(data)); err != nil {
			t.Fatal(err)
		}
	}
	text, err := state.Capture("text", true, false)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(text), "hello λ") || !strings.Contains(string(text), "red <script>") {
		t.Fatal(string(text))
	}
	html, err := state.Capture("html", true, false)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(html, []byte("<script>")) || !bytes.Contains(html, []byte("&lt;script&gt;")) {
		t.Fatal(string(html))
	}
	vt, err := state.Capture("vt", true, false)
	if err != nil {
		t.Fatal(err)
	}
	clone, err := engine.NewTerminal(context.Background(), 40, 5)
	if err != nil {
		t.Fatal(err)
	}
	defer clone.Close()
	if _, err = clone.Feed(vt); err != nil {
		t.Fatal(err)
	}
	copied, err := clone.Capture("text", true, false)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(copied, text) {
		t.Fatalf("replay differs:\n%s\n%s", text, copied)
	}
}
func TestRepliesAndMetadata(t *testing.T) {
	engine := testEngine(t)
	state, err := engine.NewTerminal(context.Background(), 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	if _, err = state.Feed([]byte("\x1b[6")); err != nil {
		t.Fatal(err)
	}
	reply, err := state.Feed([]byte("n"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(reply, []byte("\x1b[1;1R")) {
		t.Fatalf("DSR: %q", reply)
	}
	_, err = state.Feed([]byte("\x1b]0;headless-title\x07\x1b]7;file://localhost/tmp/work\x1b\\\x1b]133;A\x07prompt\r\n\x1b]133;B\x07"))
	if err != nil {
		t.Fatal(err)
	}
	info := state.Info()
	if info.Title != "headless-title" || !strings.Contains(info.PWD, "/tmp/work") || len(info.Prompts) < 2 {
		t.Fatalf("metadata: %+v", info)
	}
	if info.Prompts[0].Line == info.Prompts[1].Line {
		t.Fatal("prompt callbacks did not capture distinct rows")
	}
	if err = state.Resize(93, 31, 8, 16); err != nil {
		t.Fatal(err)
	}
	reply, err = state.Feed([]byte("\x1b[18t"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(reply, []byte("31;93")) {
		t.Fatalf("size reply: %q", reply)
	}
}

func TestBellCountUsesParsedEvents(t *testing.T) {
	state, err := testEngine(t).NewTerminal(context.Background(), 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	for _, step := range []struct {
		output string
		bells  uint64
	}{
		{"plain output\r\n", 0},
		{"\x1b]0;title", 0},
		{"\x07", 0}, // Finishes the OSC title across two feeds.
		{"\x1b]133;A\x07\x1b]7501;state=working:id=task\x07", 0},
		{"\x07", 1},
		{"\x1b]0;new title\x07\x07", 2}, // One terminator, then a real bell.
		{"\x1bc", 2},                    // A terminal reset does not replay or forget bells.
	} {
		if _, err := state.Feed([]byte(step.output)); err != nil {
			t.Fatal(err)
		}
		if got := state.Info().BellCount; got != step.bells {
			t.Fatalf("after %q: bell count %d, want %d", step.output, got, step.bells)
		}
	}
}

func TestProgramReports(t *testing.T) {
	engine := testEngine(t)
	state, err := engine.NewTerminal(context.Background(), 40, 5)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	_, err = state.Feed([]byte("\x1b]7501;state=blocked:kind=permission:progress=40:id=task:app=agent:title=UGxhbg==:msg=QXBwbHk/\x07"))
	if err != nil {
		t.Fatal(err)
	}
	info := state.Info()
	if len(info.Records) != 1 || info.Records[0].State != "blocked" || info.Records[0].Message != "Apply?" {
		t.Fatalf("status: %+v", info)
	}
	_, err = state.Feed([]byte("\x1b]7501;state=clear:id=task\x1b\\"))
	if err != nil {
		t.Fatal(err)
	}
	if len(state.Info().Records) != 0 {
		t.Fatal("clear did not remove record")
	}
}
func TestHTMLLinkPolicy(t *testing.T) {
	engine := testEngine(t)
	state, err := engine.NewTerminal(context.Background(), 40, 5)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	state.Feed([]byte("\x1b]8;;javascript:alert(1)\x1b\\CLICK\x1b]8;;\x1b\\"))
	html, err := state.Capture("html", true, false)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(html), "href=\"javascript:") || !strings.Contains(string(html), "Content-Security-Policy") {
		t.Fatal(string(html))
	}
}

func TestResetClearsMetadata(t *testing.T) {
	engine := testEngine(t)
	state, err := engine.NewTerminal(context.Background(), 40, 5)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	_, err = state.Feed([]byte("\x1b]7501;state=working:id=task\x07\x1b]133;A\x07"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = state.Feed([]byte("\x1bc"))
	if err != nil {
		t.Fatal(err)
	}
	if len(state.Info().Records) != 0 || len(state.Info().Prompts) != 0 {
		t.Fatal("reset retained stale metadata")
	}
}

func TestServerPNGDecoderAcknowledgesImages(t *testing.T) {
	engine := testEngine(t)
	state, err := engine.NewTerminal(context.Background(), 40, 5)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	picture := image.NewNRGBA(image.Rect(0, 0, 1, 1))
	picture.SetNRGBA(0, 0, color.NRGBA{R: 255, A: 255})
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, picture); err != nil {
		t.Fatal(err)
	}
	command := "\x1b_Ga=T,f=100,i=1,s=1,v=1,c=1,r=1;" + base64.StdEncoding.EncodeToString(encoded.Bytes()) + "\x1b\\"
	reply, err := state.Feed([]byte(command))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(reply, []byte("OK")) {
		t.Fatalf("PNG acknowledgement: %q", reply)
	}
}

func TestViewportSnapshotExcludesScrollback(t *testing.T) {
	engine := testEngine(t)
	state, err := engine.NewTerminal(context.Background(), 60, 6)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()

	var chunk bytes.Buffer
	chunk.WriteString("OFFSCREEN-ROW-START\r\n")
	line := "\x1b[38;2;120;180;240m\x1b[48;2;20;24;32m" + strings.Repeat("S", 50) + "\x1b[0m\r\n"
	for range 1200 {
		chunk.WriteString(line)
		if chunk.Len() > 32<<10 {
			if _, err := state.Feed(chunk.Bytes()); err != nil {
				t.Fatal(err)
			}
			chunk.Reset()
		}
	}
	chunk.WriteString("\x1b[?25lVISIBLE-VIEWPORT-END")
	if _, err := state.Feed(chunk.Bytes()); err != nil {
		t.Fatal(err)
	}

	fullText, err := state.Capture("text", true, false)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(fullText, []byte("OFFSCREEN-ROW-START")) {
		t.Fatal("Capture lost scrollback")
	}

	snap, err := state.ViewportSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(snap, []byte("OFFSCREEN-ROW-START")) {
		t.Fatalf("ViewportSnapshot included off-screen scrollback (%d bytes)", len(snap))
	}
	if !bytes.Contains(snap, []byte("VISIBLE-VIEWPORT-END")) || !bytes.Contains(snap, []byte("\x1b[?25l")) {
		t.Fatalf("ViewportSnapshot missed visible viewport or cursor mode: %q", snap)
	}
	if len(snap) > 32<<10 {
		t.Fatalf("ViewportSnapshot unexpectedly large: %d bytes", len(snap))
	}
}
