package workspace

import (
	"bytes"
	"testing"
)

func TestBrowserOutputAfterStall(t *testing.T) {
	p := &pane{history: make([]byte, historyBytes)}
	// Start near the physical wrap and exercise replay, live output and exit.
	for range historyBytes/(16<<10) - 1 {
		p.publish(make([]byte, 16<<10))
	}
	offset := p.end
	p.publish([]byte("replay"))
	a, err := p.attach(offset)
	if err != nil || a.Reset || string(a.replay) != "replay" {
		t.Fatalf("attach: reset=%t, replay=%q, err=%v", a.Reset, a.replay, err)
	}
	defer p.detach(a)
	offset = a.Offset + int64(len(a.replay))
	if _, err := p.attachFor(-1, "native"); err != errPaneAttached || p.canControl("native") {
		t.Fatal("browser attachment did not retain exclusive ownership")
	}
	var want []byte
	// The writer does not drain while the PTY publishes: many more than 32
	// reads, but fewer bytes than the retention limit.
	for i := range 300 {
		data := bytes.Repeat([]byte{byte(i)}, 257)
		want = append(want, data...)
		p.publish(data)
	}
	if len(a.wake) != 1 {
		t.Fatal("wakeup not coalesced")
	}
	p.finished = true
	var got []byte
	var frame [32 << 10]byte
	frames := 0
	for {
		n, more, exited, expired := p.readOutput(frame[:], offset)
		if expired || !more {
			t.Fatal("stalled browser lost retained data or exit")
		}
		if exited {
			break
		}
		if n == 0 {
			t.Fatal("writer failed to make progress")
		}
		frames++
		got = append(got, frame[:n]...)
		offset += int64(n)
	}
	if frames != 3 || !bytes.Equal(got, want) {
		t.Fatalf("live bytes corrupted: got %d bytes in %d frames, want %d bytes in 3 frames", len(got), frames, len(want))
	}
}

func TestBrowserOutputExpiredOffsetResets(t *testing.T) {
	p := &pane{history: make([]byte, historyBytes)}
	a, err := p.attach(0)
	if err != nil {
		t.Fatal(err)
	}
	data := make([]byte, 16<<10)
	for range historyBytes/len(data) + 1 {
		p.publish(data)
	}
	if n, _, _, expired := p.readOutput(data, a.Offset); n != 0 || !expired {
		t.Fatalf("expected expired offset, got n=%d, expired=%t", n, expired)
	}
	p.detach(a)
	resumed, err := p.attach(0)
	if err != nil || !resumed.Reset || resumed.Offset != int64(len(data)) || len(resumed.replay) != historyBytes {
		t.Fatalf("reset: offset=%d reset=%t replay length=%d err=%v", resumed.Offset, resumed.Reset, len(resumed.replay), err)
	}
}

// Compare the pre-change browser's per-read queue (still used by native Rex)
// with the history-backed browser writer. A stalled consumer is scheduled once
// per burst of 256 small PTY reads; this models a transport or scheduling stall,
// not a bandwidth benchmark or a measurement of the VT parser.
func BenchmarkOutputBackpressure(b *testing.B) {
	const reads, size = 256, 128
	data := make([]byte, size)
	for _, mode := range []string{"queued", "history"} {
		b.Run(mode, func(b *testing.B) {
			p := &pane{history: make([]byte, historyBytes)}
			var frame [32 << 10]byte
			var bytesDelivered, frames, drops int64
			for b.Loop() {
				var a attachment
				if mode == "queued" {
					a, _ = p.attachFor(p.end, "native")
				} else {
					a, _ = p.attach(p.end)
				}
				for range reads {
					p.publish(data)
				}
				if mode == "queued" {
					for len(a.live) != 0 {
						bytesDelivered += int64(len((<-a.live).output))
						frames++
					}
					if p.lagging {
						drops++
					}
				} else {
					n, _, _, expired := p.readOutput(frame[:], a.Offset)
					if expired || n != reads*size {
						b.Fatalf("history delivery: n=%d expired=%t", n, expired)
					}
					bytesDelivered += int64(n)
					frames++
				}
				p.detach(a)
			}
			b.ReportMetric(float64(bytesDelivered)/float64(b.N), "delivered-B/burst")
			b.ReportMetric(float64(frames)/float64(b.N), "frames/burst")
			b.ReportMetric(float64(drops)/float64(b.N), "detach/burst")
		})
	}
}
