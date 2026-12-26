package workspace

import (
	"fmt"
	"net/http"
	"slices"
)

func (s *Store) changePaneLayoutLocked(a action) (fields, error) {
	item := s.find(a.Session)
	if item == nil {
		return nil, missing("session")
	}
	if a.LayoutRevision != nil && *a.LayoutRevision != item.rev {
		return nil, layoutError(http.StatusConflict, "layout changed; no action was taken")
	}
	switch a.Op {
	case "move-block":
		return s.movePaneLocked(item, a)
	case "move-block-to-new-tab":
		return s.movePaneToNewTabLocked(item, a)
	case "swap-blocks":
		return s.swapPanesLocked(item, a)
	case "focus-next-window":
		return s.stepWindowFocusLocked(item, 1, a.Wrap != nil && *a.Wrap)
	case "focus-previous-window":
		return s.stepWindowFocusLocked(item, -1, a.Wrap != nil && *a.Wrap)
	case "focus-next-pane":
		return s.stepPaneFocusLocked(item, 1, a.Wrap != nil && *a.Wrap)
	case "focus-previous-pane":
		return s.stepPaneFocusLocked(item, -1, a.Wrap != nil && *a.Wrap)
	case "focus-direction":
		return s.focusDirectionLocked(item, a.Direction, a.Wrap != nil && *a.Wrap)
	default:
		return s.zoomPaneLocked(item, a)
	}
}

func layoutError(status int, msg string) *apiError { return &apiError{status, msg} }
func layoutBlockMissing(id string) *apiError {
	return layoutError(http.StatusNotFound, fmt.Sprintf("block %s not found in any window", id))
}

// A revision and matching view event are generated only for an observable
// layout change. Keep the active-window event before the view event.
func (s *Store) paneLayoutChanged(item *session, oldActive string) {
	if oldActive != item.active {
		s.sessionEvent(item.ID, "active_window_changed", fields{"window_id": item.active})
	}
	item.rev++
	s.sessionEvent(item.ID, "session_view_changed", fields{"revision": item.rev})
}

func (s *Store) movePaneLocked(item *session, a action) (fields, error) {
	if a.Block == a.Anchor {
		return nil, layoutError(400, "input: validating: block_id and anchor_block_id must differ")
	}
	if a.Direction == "" {
		a.Direction = "horizontal"
	}
	if a.Side == "" {
		a.Side = "after"
	}
	if !validDirection(a.Direction) {
		return nil, layoutError(400, fmt.Sprintf("decoding input: unknown split direction %q", a.Direction))
	}
	if a.Side != "before" && a.Side != "after" {
		return nil, layoutError(400, fmt.Sprintf("decoding input: unknown side %q", a.Side))
	}
	if a.Ratio == 0 {
		a.Ratio = .5
	}
	if !(a.Ratio > 0 && a.Ratio < 1) {
		return nil, layoutError(400, "input: validating: split ratio must be greater than 0 and less than 1")
	}
	sourceIndex, leaf := item.findPane(a.Block)
	if leaf == nil {
		return nil, layoutBlockMissing(a.Block)
	}
	targetIndex, anchor := item.findPane(a.Anchor)
	if anchor == nil {
		return nil, layoutBlockMissing(a.Anchor)
	}
	source, target := item.tabs[sourceIndex], item.tabs[targetIndex]
	moved := *leaf
	takesFocus := source.focused == a.Block
	// Validate both blocks before detaching either. The anchor must be looked
	// up again after collapsing its parent when both panes share a tab.
	removedSplit := ""
	if source == target {
		source.root, removedSplit = cutLeaf(source.root, a.Block)
		anchor = findLeaf(&target.root, a.Anchor)
	} else {
		removedSplit = s.detachLayoutPane(item, sourceIndex, a.Block)
	}
	before, after := *anchor, moved
	if a.Side == "before" {
		before, after = after, before
	}
	split := newID("split")
	*anchor = &node{split: split, direction: a.Direction, ratio: a.Ratio, before: before, after: after}
	active := item.active
	if takesFocus {
		target.focusPane(a.Block)
		item.active = target.id
	}
	s.paneLayoutChanged(item, active)
	result := fields{"created_split_id": split, "revision": item.rev}
	if removedSplit != "" {
		result["removed_split_id"] = removedSplit
	}
	return result, nil
}

// detachLayoutPane releases only the pane's position. Its PTY, state and
// browser/native viewer registration remain in the session.
func (s *Store) detachLayoutPane(item *session, sourceIndex int, block string) string {
	source := item.tabs[sourceIndex]
	takesFocus := source.focused == block
	var removedSplit string
	var previous string
	if takesFocus {
		// Rex backs up one position in layout order; at the front it
		// selects the new first pane after removing the old one.
		found := false
		source.root.eachBlock(func(id string) {
			if id == block {
				found = true
			}
			if !found {
				previous = id
			}
		})
	}
	source.root, removedSplit = cutLeaf(source.root, block)
	if source.root == nil {
		item.removeWindow(sourceIndex)
		s.sessionEvent(item.ID, "window_closed", fields{"window_id": source.id})
	} else if takesFocus {
		if previous == "" {
			previous = firstLeaf(source.root)
		}
		source.focusPane(previous)
	}
	return removedSplit
}

// Browser-only promotion: no native new_window call and no throwaway shell.
// A stable tab ID marks the gap, or an empty Before appends at the end.
func (s *Store) movePaneToNewTabLocked(item *session, a action) (fields, error) {
	source, leaf := item.findPane(a.Block)
	if leaf == nil {
		return nil, layoutBlockMissing(a.Block)
	}
	insert := len(item.tabs)
	if a.Before != "" {
		insert = slices.IndexFunc(item.tabs, func(w *window) bool { return w.id == a.Before })
		if insert < 0 {
			return nil, missing("window")
		}
	}
	if item.tabs[source].root.block != "" && source < insert {
		insert--
	}
	moved := *leaf
	s.detachLayoutPane(item, source, a.Block)
	active := item.active
	name := ""
	if a.WindowLabel != "" {
		name = label(a.WindowLabel)
	} else if p := item.panes[a.Block]; p != nil {
		if title := p.metadataSummary().Title; title != "" {
			name = label(title)
		}
	} else if v := item.viewers[a.Block]; v != nil {
		name = label(v.label)
	}
	if name == "" {
		name = item.nextGroupLabel()
	}
	w := &window{id: newID("window"), layerID: newID("layer"), label: name, focused: a.Block, root: moved}
	item.tabs = slices.Insert(item.tabs, insert, w)
	item.active = w.id
	s.sessionEvent(item.ID, "window_created", fields{"window_id": w.id, "label": w.label})
	s.paneLayoutChanged(item, active)
	return fields{"window_id": w.id, "block_ids": []string{a.Block}, "revision": item.rev}, nil
}

func (s *Store) swapPanesLocked(item *session, a action) (fields, error) {
	if a.Block == a.Other {
		return nil, layoutError(400, "input: validating: block_id and other_block_id must differ")
	}
	first, leaf := item.findPane(a.Block)
	if leaf == nil {
		return nil, layoutBlockMissing(a.Block)
	}
	second, other := item.findPane(a.Other)
	if other == nil {
		return nil, layoutBlockMissing(a.Other)
	}
	w, v := item.tabs[first], item.tabs[second]
	active := item.active
	*leaf, *other = *other, *leaf
	if w != v {
		followedA := w.focused == a.Block && active == w.id
		followedB := v.focused == a.Other && active == v.id
		if w.focused == a.Block {
			w.focusPane(a.Other)
		}
		if v.focused == a.Other {
			v.focusPane(a.Block)
		}
		if followedA {
			v.focusPane(a.Block)
			item.active = v.id
		}
		if followedB {
			w.focusPane(a.Other)
			item.active = w.id
		}
	}
	s.paneLayoutChanged(item, active)
	return fields{"revision": item.rev}, nil
}

func (s *Store) zoomPaneLocked(item *session, a action) (fields, error) {
	var w *window
	if a.Block != "" {
		if a.Window != "" {
			return nil, layoutError(400, "block_id and window_id are mutually exclusive")
		}
		index, leaf := item.findPane(a.Block)
		if leaf == nil {
			return nil, layoutBlockMissing(a.Block)
		}
		w = item.tabs[index]
		active := item.active
		if active != w.id || w.focused != a.Block {
			w.focusPane(a.Block)
			item.active = w.id
			s.paneLayoutChanged(item, active)
		}
	} else {
		id := a.Window
		if id == "" {
			id = item.active
		}
		for _, tab := range item.tabs {
			if tab.id == id {
				w = tab
				break
			}
		}
		if w == nil {
			if a.Window != "" {
				return nil, layoutError(404, fmt.Sprintf("window %s not found", id))
			}
			return nil, layoutError(409, "session has no active window")
		}
	}
	zoomed := w.zoomed == w.focused
	want := !zoomed
	if a.Zoom != nil {
		want = *a.Zoom
	}
	if want != zoomed {
		w.zoomed = ""
		if want {
			w.zoomed = w.focused
		}
		s.paneLayoutChanged(item, item.active)
	}
	return fields{"block_id": w.focused, "zoomed": want, "revision": item.rev}, nil
}

func (s *Store) stepWindowFocusLocked(item *session, delta int, wrap bool) (fields, error) {
	if len(item.tabs) <= 1 {
		return fields{"revision": item.rev}, nil
	}
	index := slices.IndexFunc(item.tabs, func(w *window) bool { return w.id == item.active })
	if index < 0 {
		index = 0
	}
	next := index + delta
	if next < 0 || next >= len(item.tabs) {
		if !wrap {
			return fields{"revision": item.rev}, nil
		}
		next = (next + len(item.tabs)) % len(item.tabs)
	}
	if item.tabs[next].id != item.active {
		old := item.active
		item.active = item.tabs[next].id
		s.paneLayoutChanged(item, old)
	}
	return fields{"revision": item.rev}, nil
}

func (s *Store) stepPaneFocusLocked(item *session, delta int, wrap bool) (fields, error) {
	index := slices.IndexFunc(item.tabs, func(w *window) bool { return w.id == item.active })
	if index < 0 {
		return fields{"revision": item.rev}, nil
	}
	w := item.tabs[index]
	var order []string
	w.root.eachBlock(func(id string) { order = append(order, id) })
	if len(order) <= 1 {
		return fields{"revision": item.rev}, nil
	}
	cur := slices.Index(order, w.focused)
	if cur < 0 {
		cur = 0
	}
	next := cur + delta
	if next < 0 || next >= len(order) {
		if !wrap {
			return fields{"revision": item.rev}, nil
		}
		next = (next + len(order)) % len(order)
	}
	if order[next] != w.focused {
		w.focusPane(order[next])
		s.paneLayoutChanged(item, item.active)
	}
	return fields{"revision": item.rev}, nil
}

func (n *node) leafRects(r rect, out map[string]rect) {
	if n == nil {
		return
	}
	if n.block != "" {
		out[n.block] = r
		return
	}
	before, after := r, r
	axis := 0
	if n.direction == "vertical" {
		axis = 1
	}
	before[axis+2] = r[axis+2] * n.ratio
	after[axis] += before[axis+2]
	after[axis+2] -= before[axis+2]
	n.before.leafRects(before, out)
	n.after.leafRects(after, out)
}

func (s *Store) focusDirectionLocked(item *session, dir string, wrap bool) (fields, error) {
	switch dir {
	case "left", "right", "up", "down":
	default:
		return nil, invalid("direction")
	}
	index := slices.IndexFunc(item.tabs, func(w *window) bool { return w.id == item.active })
	if index < 0 {
		return fields{"revision": item.rev}, nil
	}
	w := item.tabs[index]
	rects := make(map[string]rect)
	w.root.leafRects(rect{0, 0, 1, 1}, rects)
	cur, ok := rects[w.focused]
	if !ok || len(rects) <= 1 {
		return fields{"revision": item.rev}, nil
	}
	const eps = 1e-9
	var order []string
	w.root.eachBlock(func(id string) { order = append(order, id) })

	pick := func(wrapped bool) string {
		bestID := ""
		bestDist := 1e9
		bestOverlap := -1.0
		for _, id := range order {
			if id == w.focused {
				continue
			}
			cand := rects[id]
			var dist, overlap float64
			switch dir {
			case "left":
				overlap = min(cur[1]+cur[3], cand[1]+cand[3]) - max(cur[1], cand[1])
				if !wrapped {
					dist = cur[0] - (cand[0] + cand[2])
				} else {
					dist = 1.0 - (cand[0] + cand[2])
				}
			case "right":
				overlap = min(cur[1]+cur[3], cand[1]+cand[3]) - max(cur[1], cand[1])
				if !wrapped {
					dist = cand[0] - (cur[0] + cur[2])
				} else {
					dist = cand[0]
				}
			case "up":
				overlap = min(cur[0]+cur[2], cand[0]+cand[2]) - max(cur[0], cand[0])
				if !wrapped {
					dist = cur[1] - (cand[1] + cand[3])
				} else {
					dist = 1.0 - (cand[1] + cand[3])
				}
			case "down":
				overlap = min(cur[0]+cur[2], cand[0]+cand[2]) - max(cur[0], cand[0])
				if !wrapped {
					dist = cand[1] - (cur[1] + cur[3])
				} else {
					dist = cand[1]
				}
			}
			if overlap <= eps || dist < -eps {
				continue
			}
			if dist < bestDist-eps || (dist <= bestDist+eps && overlap > bestOverlap) {
				bestID, bestDist, bestOverlap = id, dist, overlap
			}
		}
		return bestID
	}

	target := pick(false)
	if target == "" && wrap {
		target = pick(true)
	}
	if target != "" && target != w.focused {
		w.focusPane(target)
		s.paneLayoutChanged(item, item.active)
	}
	return fields{"revision": item.rev}, nil
}
