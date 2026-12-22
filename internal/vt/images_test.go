package vt

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"strings"
	"testing"
	"time"
)

func makeTestPNG(t *testing.T, width, height int) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		for x := range width {
			img.SetNRGBA(x, y, color.NRGBA{
				R: uint8((x * 17) & 0xff),
				G: uint8((y * 29) & 0xff),
				B: uint8(((x + y) * 13) & 0xff),
				A: 255,
			})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func chunkedKittyPNG(header string, pngBytes []byte, chunkSize int) []byte {
	encoded := base64.StdEncoding.EncodeToString(pngBytes)
	var out bytes.Buffer
	for start := 0; start < len(encoded); start += chunkSize {
		end := min(start+chunkSize, len(encoded))
		more := 1
		if end == len(encoded) {
			more = 0
		}
		if start == 0 {
			fmt.Fprintf(&out, "\x1b_G%s,m=%d;%s\x1b\\", header, more, encoded[start:end])
		} else {
			fmt.Fprintf(&out, "\x1b_Gm=%d;%s\x1b\\", more, encoded[start:end])
		}
	}
	return out.Bytes()
}

func TestKittySnapshotRestoresAltScreenAndCachedIDs(t *testing.T) {
	engine := testEngine(t)
	state, err := engine.NewTerminal(context.Background(), 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	if err := state.Resize(80, 24, 9, 18); err != nil {
		t.Fatal(err)
	}

	// Enter alternate screen (like Pi TUI), upload an unplaced cached PNG (i=7)
	// and a multi-chunk visible PNG without explicit s=/v= dimensions (i=42).
	pngCached := makeTestPNG(t, 48, 32)
	pngVisible := makeTestPNG(t, 96, 64)

	var stream bytes.Buffer
	stream.WriteString("\x1b[?1049h\x1b[?25l\x1b[1;1HHeader line")
	stream.Write(chunkedKittyPNG("a=t,f=100,q=2,i=7", pngCached, 64))
	stream.WriteString("\x1b[4;3H")
	stream.Write(chunkedKittyPNG("a=T,f=100,q=2,i=42,p=1,c=20,r=6", pngVisible, 64))
	stream.WriteString("\x1b[12;1HFooter prompt > ")
	if _, err := state.Feed(stream.Bytes()); err != nil {
		t.Fatal(err)
	}

	screenSnap, err := state.ScreenSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	kittySnap, err := state.KittySnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if len(kittySnap) == 0 {
		t.Fatal("expected non-empty KittySnapshot")
	}
	if !strings.Contains(string(kittySnap), "i=7,") || !strings.Contains(string(kittySnap), "i=42,") {
		t.Fatalf("expected both cached (i=7) and visible (i=42) uploads in snapshot, got %d bytes", len(kittySnap))
	}

	clone, err := engine.NewTerminal(context.Background(), 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer clone.Close()
	if err := clone.Resize(80, 24, 9, 18); err != nil {
		t.Fatal(err)
	}
	if _, err := clone.Feed([]byte("\x1b[?1049h\x1b[?25l")); err != nil {
		t.Fatal(err)
	}
	if _, err := clone.Feed(screenSnap); err != nil {
		t.Fatal(err)
	}
	if _, err := clone.Feed(kittySnap); err != nil {
		t.Fatal(err)
	}

	// Simulate Pi TUI SIGWINCH differential redraw: place cached i=7 via a=p
	// WITHOUT re-uploading pixel data.
	if _, err := clone.Feed([]byte("\x1b[14;2H\x1b_Ga=p,q=2,i=7,p=2,c=12,r=4\x1b\\")); err != nil {
		t.Fatal(err)
	}
	cloneSnap, err := clone.KittySnapshot()
	if err != nil {
		t.Fatal(err)
	}
	cloneStr := string(cloneSnap)
	if !strings.Contains(cloneStr, "\x1b[4;3H\x1b_Ga=p,q=2,C=1,i=42,p=1") {
		t.Fatalf("missing restored placement for i=42 in clone snapshot: %q", cloneStr)
	}
	if !strings.Contains(cloneStr, "\x1b[14;2H\x1b_Ga=p,q=2,C=1,i=7,p=2") {
		t.Fatalf("cached image i=7 placement-only reuse failed after reset: %q", cloneStr)
	}
}

func TestKittySnapshotPrimaryScrollbackAndClippedPlacement(t *testing.T) {
	engine := testEngine(t)
	state, err := engine.NewTerminal(context.Background(), 80, 12)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	if err := state.Resize(80, 12, 9, 18); err != nil {
		t.Fatal(err)
	}

	for i := 1; i <= 20; i++ {
		if _, err := state.Feed(fmt.Appendf(nil, "history-%02d\r\n", i)); err != nil {
			t.Fatal(err)
		}
	}
	pngBytes := makeTestPNG(t, 80, 80)
	if _, err := state.Feed(chunkedKittyPNG("a=T,f=100,q=2,i=9,c=16,r=6", pngBytes, 128)); err != nil {
		t.Fatal(err)
	}
	// Scroll enough lines so the 6-row image is partially clipped at the top of the 12-row viewport.
	for i := 1; i <= 8; i++ {
		if _, err := state.Feed(fmt.Appendf(nil, "\r\nafter-%02d", i)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := state.Feed([]byte("\r\n$ ")); err != nil {
		t.Fatal(err)
	}

	wantText, err := state.Capture("text", true, false)
	if err != nil {
		t.Fatal(err)
	}
	screenSnap, err := state.ScreenSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	kittySnap, err := state.KittySnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(kittySnap), "\x1b[1;1H\x1b_Ga=p,q=2,C=1,i=9,") {
		t.Fatalf("expected top-clipped placement at row 1, got: %q", string(kittySnap))
	}

	clone, err := engine.NewTerminal(context.Background(), 80, 12)
	if err != nil {
		t.Fatal(err)
	}
	defer clone.Close()
	if err := clone.Resize(80, 12, 9, 18); err != nil {
		t.Fatal(err)
	}
	if _, err := clone.Feed(screenSnap); err != nil {
		t.Fatal(err)
	}
	if _, err := clone.Feed(kittySnap); err != nil {
		t.Fatal(err)
	}
	gotText, err := clone.Capture("text", true, false)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotText, wantText) {
		t.Fatalf("primary text mismatch after ScreenSnapshot+KittySnapshot:\ngot:\n%s\nwant:\n%s", gotText, wantText)
	}
}

func TestKittySnapshotDefaultCellGeometryAndMulti1080pCache(t *testing.T) {
	engine := testEngine(t)
	// Deliberately omit Resize before feeding Kitty placements to verify that
	// NewTerminal seeds valid cell pixel geometry while keeping CSI 14t/16t idle.
	state, err := engine.NewTerminal(context.Background(), 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()

	reply, err := state.Feed([]byte("\x1b[14t"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(reply, []byte("\x1b[4;0;0t")) {
		t.Fatalf("unexpected pixel size report before browser resize: %q", reply)
	}

	feedAll := func(b []byte) {
		t.Helper()
		for len(b) > 0 {
			n := min(len(b), 32<<10)
			if _, err := state.Feed(b[:n]); err != nil {
				t.Fatal(err)
			}
			b = b[n:]
		}
	}

	// Build a solid-colour 1920x1080 PNG (~8.3 MiB decoded RGBA each) and a
	// >4096px wide banner PNG to exercise the expanded host PNG decoder and
	// 96 MiB Kitty storage ceiling across Pi-style a=d,d=a + a=p redraws.
	solidPNG := func(width, height int, c color.NRGBA) []byte {
		img := image.NewNRGBA(image.Rect(0, 0, width, height))
		for i := 0; i < len(img.Pix); i += 4 {
			img.Pix[i], img.Pix[i+1], img.Pix[i+2], img.Pix[i+3] = c.R, c.G, c.B, c.A
		}
		var buf bytes.Buffer
		if err := png.Encode(&buf, img); err != nil {
			t.Fatal(err)
		}
		return buf.Bytes()
	}
	hd1 := solidPNG(1920, 1080, color.NRGBA{R: 220, G: 40, B: 40, A: 255})
	hd2 := solidPNG(1920, 1080, color.NRGBA{R: 40, G: 200, B: 60, A: 255})
	hd3 := solidPNG(1920, 1080, color.NRGBA{R: 40, G: 80, B: 230, A: 255})
	wide := solidPNG(4200, 32, color.NRGBA{R: 200, G: 180, B: 20, A: 255})

	feedAll([]byte("\x1b[?1049h\x1b[?25l\x1b[3;1H"))
	feedAll(chunkedKittyPNG("a=T,f=100,q=2,C=1,c=40,r=12,i=101", hd1, 4096))
	feedAll([]byte("\x1b_Ga=d,d=a,q=2\x1b\\\x1b[3;1H"))
	feedAll(chunkedKittyPNG("a=T,f=100,q=2,C=1,c=40,r=12,i=102", hd2, 4096))
	feedAll([]byte("\x1b_Ga=d,d=a,q=2\x1b\\\x1b[3;1H"))
	feedAll(chunkedKittyPNG("a=T,f=100,q=2,C=1,c=40,r=12,i=103", hd3, 4096))
	feedAll(chunkedKittyPNG("a=t,f=100,q=2,i=104", wide, 4096))
	// Scroll back to cached image 101 using placement-only a=p (like Pi TUI).
	feedAll([]byte("\x1b_Ga=d,d=a,q=2\x1b\\\x1b[3;1H\x1b_Ga=p,q=2,C=1,c=40,r=12,i=101\x1b\\"))

	snap1, err := state.KittySnapshot()
	if err != nil {
		t.Fatal(err)
	}
	s := string(snap1)
	for _, want := range []string{
		"i=101,f=24,s=1920,v=1080,o=z",
		"i=102,f=24,s=1920,v=1080,o=z",
		"i=103,f=24,s=1920,v=1080,o=z",
		"i=104,f=24,s=4200,v=32,o=z",
		"\x1b[3;1H\x1b_Ga=p,q=2,C=1,i=101,",
		",c=40,r=12\x1b\\",
	} {
		if !strings.Contains(s, want) {
			t.Fatalf("missing %q in multi-1080p snapshot (%d bytes)", want, len(snap1))
		}
	}
	// Placed image 101 must appear before offscreen cached IDs.
	if strings.Index(s, "i=101,f=24") > strings.Index(s, "i=102,f=24") {
		t.Fatal("expected placed image i=101 to precede offscreen cached images")
	}

	// Second snapshot should hit the compressed wire cache without re-running zlib.
	start := time.Now()
	snap2, err := state.KittySnapshot()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(snap1, snap2) {
		t.Fatal("cached KittySnapshot bytes differed")
	}
	if elapsed := time.Since(start); elapsed > 250*time.Millisecond {
		t.Fatalf("cached KittySnapshot took %v, expected fast wire-cache hit", elapsed)
	}

	// Verify scanKittyIDs makes zero heap allocations once capacity is warm.
	sample := []byte("\x1b_Ga=d,d=a,q=2\x1b\\\x1b[3;1H\x1b_Ga=p,q=2,C=1,c=40,r=12,i=101\x1b\\")
	allocs := testing.AllocsPerRun(100, func() {
		state.scanKittyIDs(sample)
	})
	if allocs != 0 {
		t.Fatalf("scanKittyIDs allocated %.1f objects/call, want 0", allocs)
	}
}
