package workspace

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"
	"testing"
)

func benchmarkBrowserStore(panes int) *Store {
	s := New("/bin/sh", Sandbox{})
	item := &session{ID: "selected", Label: "Selected", rev: 1, panes: make(map[string]*pane), active: "window"}
	var layout func(int, int) *node
	layout = func(first, end int) *node {
		if end-first == 1 {
			id := fmt.Sprintf("pane-%d", first)
			item.panes[id] = &pane{id: id}
			return &node{block: id}
		}
		mid := first + (end-first)/2
		return &node{split: fmt.Sprintf("split-%d", mid), direction: "horizontal", ratio: 0.5,
			before: layout(first, mid), after: layout(mid, end)}
	}
	item.tabs = []*window{{id: "window", label: "Window", focused: "pane-0", root: layout(0, panes)}}
	s.sessions = []*session{item}
	return s
}

func BenchmarkBrowserWorkspaceSnapshot(b *testing.B) {
	for _, n := range []int{3, 32} {
		b.Run(fmt.Sprintf("%d_panes", n), func(b *testing.B) {
			s := benchmarkBrowserStore(n)
			b.ReportAllocs()
			for b.Loop() {
				snapshot, panes := s.browserWorkspaceLocked("selected")
				addBrowserMetadata(snapshot.View, panes)
				if snapshot.View == nil || len(panes) != n {
					b.Fatal("missing fixture")
				}
			}
		})
	}
}

func BenchmarkBrowserWorkspaceJSON(b *testing.B) {
	s := benchmarkBrowserStore(32)
	encoder := json.NewEncoder(io.Discard)
	b.ReportAllocs()
	for b.Loop() {
		snapshot, panes := s.browserWorkspaceLocked("selected")
		addBrowserMetadata(snapshot.View, panes)
		if err := encoder.Encode(snapshot); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkRejectedTerminalUpgrade(b *testing.B) {
	s := benchmarkBrowserStore(1)
	p := s.sessions[0].panes["pane-0"]
	p.history = make([]byte, historyBytes)
	p.end = historyBytes + 1
	request := httptest.NewRequest("GET", "/api/terminal?session=selected&block=pane-0", nil)
	b.ReportAllocs()
	for b.Loop() {
		w := httptest.NewRecorder()
		s.terminal(w, request)
		if w.Code != 400 {
			b.Fatalf("failed upgrade returned %d", w.Code)
		}
	}
}
