package workspace

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestPaneMoveSwapZoom(t *testing.T) {
	a, b, c, d := &pane{id: "a"}, &pane{id: "b"}, &pane{id: "c"}, &pane{id: "d"}
	first := &window{id: "source", focused: "b", root: &node{split: "outer", direction: "horizontal", ratio: .4, before: &node{block: "a"}, after: &node{split: "inner", direction: "vertical", ratio: .3, before: &node{block: "b"}, after: &node{block: "c"}}}}
	second := &window{id: "target", focused: "d", root: &node{block: "d"}}
	item := &session{ID: "work", active: first.id, rev: 1, tabs: []*window{first, second}, panes: map[string]*pane{"a": a, "b": b, "c": c, "d": d}}
	store := &Store{sessions: []*session{item}}
	mutate := func(a action) fields {
		t.Helper()
		a.Session = item.ID
		result, err := store.mutate(a)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	if _, err := store.mutate(action{Op: "move-block", Session: item.ID, Block: "b", Anchor: "missing"}); err == nil || item.rev != 1 || first.root.after.before.block != "b" {
		t.Fatal("invalid move changed layout")
	}
	stale := uint64(0)
	if _, err := store.mutate(action{Op: "move-block", Session: item.ID, Block: "b", Anchor: "d", LayoutRevision: &stale}); err == nil || item.rev != 1 {
		t.Fatal("stale browser move changed layout")
	}
	zoom := mutate(action{Op: "zoom-block", Block: "b"})
	if !reflect.DeepEqual(zoom, fields{"block_id": "b", "zoomed": true, "revision": uint64(2)}) || first.root.split != "outer" || first.root.after.split != "inner" {
		t.Fatalf("zoom changed splits: %v", zoom)
	}
	yes := true
	if result := mutate(action{Op: "zoom-block", Block: "b", Zoom: &yes}); !reflect.DeepEqual(result, zoom) {
		t.Fatalf("explicit zoom was not idempotent: %v", result)
	}
	move := mutate(action{Op: "move-block", Block: "b", Anchor: "d", Direction: "vertical", Side: "before", Ratio: .3})
	if move["removed_split_id"] != "inner" || first.root.split != "outer" || first.root.ratio != .4 || first.root.after.block != "c" || first.focused != "a" || first.zoomed != "" {
		t.Fatal("move did not collapse exactly one split")
	}
	if second.root.split != move["created_split_id"] || second.root.direction != "vertical" || second.root.ratio != .3 || second.root.before.block != "b" || second.focused != "b" || item.active != second.id {
		t.Fatal("move did not place pane and move focus")
	}
	mutate(action{Op: "zoom-block", Block: "b"})
	split := second.root.split
	mutate(action{Op: "swap-blocks", Block: "b", Other: "d"})
	if second.root.split != split || second.root.ratio != .3 || second.root.after.block != "b" || second.zoomed != "b" || second.focused != "b" {
		t.Fatal("swap changed split or lost zoom")
	}
	mutate(action{Op: "move-block", Block: "a", Anchor: "b"})
	last := mutate(action{Op: "move-block", Block: "c", Anchor: "d"})
	if _, ok := last["removed_split_id"]; ok || len(item.tabs) != 1 || item.tabs[0] != second {
		t.Fatal("sole-pane move did not remove the vacated tab")
	}
	for id, p := range map[string]*pane{"a": a, "b": b, "c": c, "d": d} {
		if item.panes[id] != p {
			t.Fatalf("pane %s was replaced", id)
		}
	}
}

func TestZoomSnapshot(t *testing.T) {
	tab := &window{id: "window", focused: "a", root: &node{block: "a"}}
	item := &session{ID: "session", rev: 1, active: tab.id, tabs: []*window{tab}, panes: map[string]*pane{"a": {id: "a"}}}
	store := &Store{sessions: []*session{item}}
	plain := item.view("host")
	if _, err := store.mutate(action{Op: "zoom-block", Session: item.ID}); err != nil {
		t.Fatal(err)
	}
	zoomed := item.view("host")
	original := plain["windows"].([]fields)[0]
	current := zoomed["windows"].([]fields)[0]
	if current["zoomed_block_id"] != "a" || !reflect.DeepEqual(original["layers"], current["layers"]) {
		t.Fatalf("bad revision-12 zoom snapshot: %v", current)
	}
	encoded, err := json.Marshal(zoomed)
	if err != nil || !json.Valid(encoded) {
		t.Fatalf("invalid view: %v", err)
	}
}

func TestPromotePaneToTab(t *testing.T) {
	a, b, c := &pane{id: "a"}, &pane{id: "b"}, &pane{id: "c"}
	first := &window{id: "first", focused: "b", root: &node{split: "split", before: &node{block: "a"}, after: &node{block: "b"}}}
	second := &window{id: "second", focused: "c", root: &node{block: "c"}}
	item := &session{ID: "work", active: first.id, rev: 1, tabs: []*window{first, second}, panes: map[string]*pane{"a": a, "b": b, "c": c}}
	store := &Store{sessions: []*session{item}}
	promote := func(block, before string) string {
		t.Helper()
		result, err := store.mutate(action{Op: "move-block-to-new-tab", Session: item.ID, Block: block, Before: before})
		if err != nil {
			t.Fatal(err)
		}
		return result["window_id"].(string)
	}
	if _, err := store.mutate(action{Op: "move-block-to-new-tab", Session: item.ID, Block: "b", Before: "missing"}); err == nil || item.rev != 1 {
		t.Fatal("invalid insertion changed layout")
	}
	id := promote("b", "first")
	if len(item.tabs) != 3 || item.tabs[0].id != id || item.tabs[0].focused != "b" || item.tabs[1] != first || first.focused != "a" || item.active != id {
		t.Fatal("promotion did not insert at the chosen gap")
	}
	next := promote("b", "")
	if len(item.tabs) != 3 || item.tabs[0] != first || item.tabs[1] != second || item.tabs[2].id != next || item.active != next {
		t.Fatal("sole-pane promotion did not replace the vacated tab")
	}
	if len(item.panes) != 3 || item.panes["b"] != b {
		t.Fatal("promotion replaced a running pane")
	}
}
