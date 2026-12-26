// Package workspace runs the local PTY sessions and their browser API.
package workspace

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"rexweb/internal/vt"
	"slices"
	"strings"
	"sync"
	"time"
)

type fields map[string]any

const (
	maxSessions = 32
	maxPanes    = 64
)

type Store struct {
	mu            sync.Mutex
	shell         string
	sandbox       Sandbox
	rexSocket     string
	sessions      []*session
	hostID        string
	watchers      map[chan workspaceEvent]struct{}
	vtEngine      *vt.Engine
	uploads       *uploadRoot
	viewerRoot    *uploadRoot
	viewerPolicy  ViewerPolicy
	viewerByToken map[string]*viewerBlock
	webAssets     fs.FS

	// Keepalive timings for the browser terminal stream, mirroring the native
	// rex streams. Set at construction; tests shorten them before serving.
	browserKeepaliveInterval time.Duration
	browserKeepaliveTimeout  time.Duration
}

type session struct {
	ID        string `json:"session_id"`
	Label     string `json:"label"`
	active    string
	rev       uint64
	nextGroup int
	tabs      []*window
	panes     map[string]*pane
	viewers   map[string]*viewerBlock
	agentIPC  *sessionAgentIPC

	// Immutable browser layout for this revision, protected by Store.mu.
	browserView    fields
	browserRev     uint64
	browserPanes   []*pane
	browserViewers []*viewerBlock
}

type window struct {
	id      string
	layerID string
	label   string
	focused string
	zoomed  string
	root    *node
}

type node struct {
	block, split, direction string
	ratio                   float64
	before, after           *node
}

func New(shell string, sandbox Sandbox) *Store {
	return &Store{
		shell: shell, sandbox: sandbox, hostID: uuid(),
		watchers:                 make(map[chan workspaceEvent]struct{}),
		viewerPolicy:             ViewerPolicyTrustedURL,
		viewerByToken:            make(map[string]*viewerBlock),
		browserKeepaliveInterval: 15 * time.Second,
		browserKeepaliveTimeout:  45 * time.Second,
	}
}

// SetNativeSocket records the local Rex Unix socket path for host-mode shells.
func (s *Store) SetNativeSocket(path string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rexSocket = path
}

// InstanceID identifies this in-memory store for its lifetime.
func (s *Store) InstanceID() string { return s.hostID }

// EnableVT installs the shared compilation cache before any panes are started.
func (s *Store) EnableVT(ctx context.Context, wasm []byte) error {
	engine, err := vt.NewEngine(ctx, wasm)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.sessions) != 0 || s.vtEngine != nil {
		engine.Close()
		return fmt.Errorf("VT must be enabled before creating sessions")
	}
	s.vtEngine = engine
	return nil
}

func newID(kind string) string { return kind + ":" + uuid() }

func uuid() string {
	var raw [16]byte
	rand.Read(raw[:])
	raw[6] = raw[6]&0x0f | 0x40
	raw[8] = raw[8]&0x3f | 0x80
	h := hex.EncodeToString(raw[:])
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func (s *Store) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, item := range s.sessions {
		item.closeAll()
	}
	s.sessions = nil
	s.viewerByToken = nil
	if s.uploads != nil {
		s.uploads.close()
		s.uploads = nil
	}
	if s.viewerRoot != nil {
		s.viewerRoot.close()
		s.viewerRoot = nil
	}
	if s.vtEngine != nil {
		s.vtEngine.Close()
		s.vtEngine = nil
	}
}

func (s *Store) find(id string) *session {
	for _, item := range s.sessions {
		if item.ID == id {
			return item
		}
	}
	return nil
}

func (s *Store) totalBlocksLocked() int {
	count := 0
	for _, item := range s.sessions {
		count += len(item.panes) + len(item.viewers)
	}
	return count
}

func (s *Store) newPane(sessionID, customLabel, agentSock string) (*pane, error) {
	if s.totalBlocksLocked() >= maxPanes {
		return nil, &apiError{http.StatusConflict, "pane limit reached"}
	}
	return startPane(s.sandbox, s.shell, s.vtEngine, sessionID, customLabel, agentSock, s.rexSocket)
}

func (s *session) closeBlock(id string) {
	if p := s.panes[id]; p != nil {
		p.close()
		delete(s.panes, id)
	}
	if v := s.viewers[id]; v != nil {
		v.close()
		delete(s.viewers, id)
	}
}

func (s *session) closeAll() {
	for _, p := range s.panes {
		p.close()
	}
	for _, v := range s.viewers {
		v.close()
	}
	s.agentIPC.close()
	s.agentIPC = nil
}

func (s *session) blockLabel(id string) string {
	if p := s.panes[id]; p != nil {
		return p.blockLabel()
	}
	if v := s.viewers[id]; v != nil {
		return v.label
	}
	return "shell"
}

func (s *session) nextGroupLabel() string {
	s.nextGroup++
	return fmt.Sprintf("Group %d", s.nextGroup)
}

func (s *session) addBlockWindow(blockID, defaultName, name string) *window {
	if strings.TrimSpace(name) != "" {
		name = strings.TrimSpace(name)
	} else if defaultName != "" {
		name = defaultName
	} else {
		name = s.nextGroupLabel()
	}
	w := &window{id: newID("window"), layerID: newID("layer"), label: name, focused: blockID, root: &node{block: blockID}}
	s.tabs = append(s.tabs, w)
	s.active = w.id
	return w
}

func (s *session) addWindow(p *pane, name string) *window {
	s.panes[p.id] = p
	return s.addBlockWindow(p.id, "", name)
}

type action struct {
	Op             string  `json:"op"`
	Session        string  `json:"session"`
	InstanceID     string  `json:"instance_id"`
	LayoutRevision *uint64 `json:"layout_revision"`
	Window         string  `json:"window"`
	Block          string  `json:"block"`
	Label          string  `json:"label"`
	Direction      string  `json:"direction"`
	Anchor         string  `json:"anchor_block"`
	Other          string  `json:"other_block"`
	Zoom           *bool   `json:"zoom"`
	Before         string  `json:"before"`
	After          string  `json:"after"`
	Ratio          float64 `json:"ratio"`
	Side           string  `json:"side"`
	Focus          *bool   `json:"focus"`
	Wrap           *bool   `json:"wrap"`
	WindowLabel    string  `json:"window_label"`
	Flavor         string  `json:"flavor"`
	Path           string  `json:"path"`
	URL            string  `json:"url"`
	Title          string  `json:"title"`
	Watch          *bool   `json:"watch"`
	Tree           *bool   `json:"tree"`
	TargetBlock    string  `json:"target_block"`
	Filter         string  `json:"filter"`
	Depth          *int    `json:"depth"`
	SandboxCaller  bool    `json:"-"`
}

func (s *Store) mutate(a action) (fields, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.mutateAndNotifyLocked(a)
}

func (s *Store) mutateAndNotifyLocked(a action) (fields, error) {
	if a.Op == "ensure-default" {
		if len(s.sessions) > 0 {
			return s.sessions[0].summary(), nil
		}
		a.Op = "create"
	}
	switch a.Op {
	case "move-block", "move-block-to-new-tab", "swap-blocks", "zoom-block",
		"focus-next-window", "focus-previous-window", "focus-next-pane", "focus-previous-pane", "focus-direction":
		return s.changePaneLayoutLocked(a)
	}
	result, err := s.mutateLocked(a)
	if err == nil {
		s.notifyMutation(a, result)
	}
	return result, err
}

func (s *Store) EnsureDefault() error {
	_, err := s.mutate(action{Op: "ensure-default"})
	return err
}

func (s *Store) startNewBlockLocked(item *session, a action) (string, string, error) {
	if a.Flavor == rexViewerFlavor || a.Path != "" || a.URL != "" {
		if a.Flavor != "" && a.Flavor != rexViewerFlavor {
			return "", "", invalid("block flavor")
		}
		v, err := s.newViewerBlockLocked(item.ID, a.Label, viewerOptions{
			Path:        a.Path,
			URL:         a.URL,
			Title:       a.Title,
			Watch:       a.Watch,
			Tree:        a.Tree,
			TargetBlock: a.TargetBlock,
			Filter:      a.Filter,
			Depth:       a.Depth,
		}, a.SandboxCaller)
		if err != nil {
			return "", "", err
		}
		if item.viewers == nil {
			item.viewers = make(map[string]*viewerBlock)
		}
		item.viewers[v.id] = v
		return v.id, v.label, nil
	}
	if a.Flavor != "" && a.Flavor != rexShellFlavor {
		return "", "", invalid("block flavor")
	}
	agentSock := ""
	if item.agentIPC != nil {
		agentSock = item.agentIPC.path
	}
	p, err := s.newPane(item.ID, a.Label, agentSock)
	if err != nil {
		return "", "", err
	}
	item.panes[p.id] = p
	return p.id, "", nil
}

func (s *Store) mutateLocked(a action) (fields, error) {
	if a.Op == "create" {
		if len(s.sessions) >= maxSessions {
			return nil, &apiError{http.StatusConflict, "session limit reached"}
		}
		sessionID := newID("session")
		agentIPC, err := startSessionAgentIPC(s, sessionID)
		if err != nil {
			return nil, err
		}
		sessionName := label(a.Label)
		if strings.TrimSpace(a.Label) == "" && len(s.sessions) == 0 {
			sessionName = "Start"
		}
		item := &session{
			ID:       sessionID,
			Label:    sessionName,
			rev:      1,
			panes:    make(map[string]*pane),
			viewers:  make(map[string]*viewerBlock),
			agentIPC: agentIPC,
		}
		blockID, defaultWinName, err := s.startNewBlockLocked(item, action{
			Flavor:        a.Flavor,
			Path:          a.Path,
			URL:           a.URL,
			Title:         a.Title,
			Watch:         a.Watch,
			Tree:          a.Tree,
			TargetBlock:   a.TargetBlock,
			Filter:        a.Filter,
			Depth:         a.Depth,
			SandboxCaller: a.SandboxCaller,
		})
		if err != nil {
			agentIPC.close()
			return nil, err
		}
		// Always name the first tab of a session "Group 1" when no explicit window label was supplied.
		if a.WindowLabel == "" {
			defaultWinName = ""
		}
		tab := item.addBlockWindow(blockID, defaultWinName, a.WindowLabel)
		s.sessions = append(s.sessions, item)
		return fields{"session_id": item.ID, "initial_windows": []fields{createdWindow(tab, item.rev)}}, nil
	}
	item := s.find(a.Session)
	if item == nil {
		return nil, missing("session")
	}

	var result fields
	switch a.Op {
	case "rename":
		item.Label = label(a.Label)
	case "destroy":
		log.Printf("workspace %s: end session %s (%d panes, %d viewers)", s.hostID, item.ID, len(item.panes), len(item.viewers))
		for index, current := range s.sessions {
			if current == item {
				s.sessions = slices.Delete(s.sessions, index, index+1)
				break
			}
		}
		item.closeAll()
	case "new-window":
		blockID, defaultWinName, err := s.startNewBlockLocked(item, a)
		if err != nil {
			return nil, err
		}
		active := item.active
		result = createdWindow(item.addBlockWindow(blockID, defaultWinName, a.WindowLabel), item.rev+1)
		if active != "" && a.Focus != nil && !*a.Focus {
			item.active = active
		}
		s.sessionEvent(item.ID, "block_created", fields{"block_id": blockID})
	case "open-viewer":
		if a.Block != "" && item.viewers[a.Block] != nil {
			v := item.viewers[a.Block]
			root, err := s.ensureViewerRootLocked()
			if err != nil {
				return nil, err
			}
			if err := v.configure(viewerOptions{
				Path:        a.Path,
				URL:         a.URL,
				Title:       a.Title,
				Watch:       a.Watch,
				Tree:        a.Tree,
				TargetBlock: a.TargetBlock,
				Filter:      a.Filter,
				Depth:       a.Depth,
			}, a.SandboxCaller, s.viewerPolicyLocked(), root); err != nil {
				return nil, err
			}
			v.mu.Lock()
			v.label = cleanBlockLabel(v.title)
			gen, kind, sourceKind, mimeType, title := v.generation, v.kind, v.sourceKind, v.mime, v.title
			v.mu.Unlock()
			s.blockEventNotify(item.ID, v.id, rexViewerCreator, "state_changed", fields{
				"generation": gen, "kind": kind, "source_kind": sourceKind, "mime": mimeType, "title": title,
			})
			result = fields{"block_ids": []string{v.id}}
			break
		}
		a.Flavor = rexViewerFlavor
		if len(item.tabs) == 0 || a.WindowLabel != "" {
			blockID, defaultWinName, err := s.startNewBlockLocked(item, a)
			if err != nil {
				return nil, err
			}
			active := item.active
			result = createdWindow(item.addBlockWindow(blockID, defaultWinName, a.WindowLabel), item.rev+1)
			if active != "" && a.Focus != nil && !*a.Focus {
				item.active = active
			}
			s.sessionEvent(item.ID, "block_created", fields{"block_id": blockID})
			break
		}
		anchorID := a.Block
		if anchorID == "" {
			for _, w := range item.tabs {
				if w.id == item.active {
					anchorID = w.focused
					break
				}
			}
		}
		dir := a.Direction
		if dir == "" {
			dir = "horizontal"
		}
		return s.mutateLocked(action{
			Op:            "split",
			Session:       a.Session,
			Block:         anchorID,
			Direction:     dir,
			Side:          a.Side,
			Ratio:         a.Ratio,
			Focus:         a.Focus,
			Label:         a.Label,
			Flavor:        rexViewerFlavor,
			Path:          a.Path,
			URL:           a.URL,
			Title:         a.Title,
			Watch:         a.Watch,
			Tree:          a.Tree,
			TargetBlock:   a.TargetBlock,
			Filter:        a.Filter,
			Depth:         a.Depth,
			SandboxCaller: a.SandboxCaller,
		})
	case "reload-viewer":
		v := item.viewers[a.Block]
		if v == nil {
			return nil, missing("viewer")
		}
		root, err := s.ensureViewerRootLocked()
		if err != nil {
			return nil, err
		}
		v.mu.Lock()
		if v.sourceKind == "file" {
			v.inspectFileLocked(root)
		}
		v.generation++
		gen, kind, sourceKind, mimeType, title := v.generation, v.kind, v.sourceKind, v.mime, v.title
		v.mu.Unlock()
		s.blockEventNotify(item.ID, v.id, rexViewerCreator, "state_changed", fields{
			"generation": gen, "kind": kind, "source_kind": sourceKind, "mime": mimeType, "title": title,
		})
		result = fields{"block_id": v.id, "generation": gen}
	case "rename-block":
		if p := item.panes[a.Block]; p != nil {
			p.label = cleanBlockLabel(a.Label)
		} else if v := item.viewers[a.Block]; v != nil {
			v.label = cleanBlockLabel(a.Label)
		} else {
			return nil, missing("pane")
		}
	case "focus-window", "close-window", "rename-window":
		index := slices.IndexFunc(item.tabs, func(w *window) bool { return w.id == a.Window })
		if index < 0 {
			return nil, missing("window")
		}
		w := item.tabs[index]
		switch a.Op {
		case "focus-window":
			item.active = w.id
		case "rename-window":
			w.label = label(a.Label)
		case "close-window":
			log.Printf("workspace %s: close window %s in session %s", s.hostID, w.id, item.ID)
			w.root.eachBlock(func(id string) {
				item.closeBlock(id)
			})
			item.removeWindow(index)
		}
	case "focus-block", "close-block", "split":
		index, leaf := item.findPane(a.Block)
		if leaf == nil {
			return nil, missing("pane")
		}
		w := item.tabs[index]
		switch a.Op {
		case "focus-block":
			w.focusPane(a.Block)
			item.active = w.id
		case "close-block":
			log.Printf("workspace %s: close pane %s in session %s", s.hostID, a.Block, item.ID)
			item.closeBlock(a.Block)
			item.removePane(index, a.Block)
			s.sessionEvent(item.ID, "block_closed", fields{"block_id": a.Block})
		case "split":
			ratio := a.Ratio
			if ratio == 0 {
				ratio = .5
			}
			if !validDirection(a.Direction) || (a.Side != "" && a.Side != "before" && a.Side != "after") || ratio <= 0 || ratio >= 1 {
				return nil, invalid("split direction, side or ratio")
			}
			blockID, _, err := s.startNewBlockLocked(item, a)
			if err != nil {
				return nil, err
			}
			before, after := *leaf, &node{block: blockID}
			if a.Side == "before" {
				before, after = after, before
			}
			split := newID("split")
			*leaf = &node{split: split, direction: a.Direction, ratio: ratio, before: before, after: after}
			if a.Focus == nil || *a.Focus {
				w.focusPane(blockID)
				item.active = w.id
			}
			s.sessionEvent(item.ID, "block_created", fields{"block_id": blockID})
			result = fields{"block_ids": []string{blockID}, "anchor_id": a.Block, "split_ids": []string{split}}
		}
	case "resize-split":
		if !validDirection(a.Direction) || a.Ratio <= 0 || a.Ratio >= 1 {
			return nil, invalid("split direction or ratio")
		}
		for _, w := range item.tabs {
			if w.root.resize(a) {
				item.rev++
				return fields{"revision": item.rev}, nil
			}
		}
		return nil, missing("split")
	default:
		return nil, invalid("operation")
	}
	item.rev++
	if result == nil {
		result = fields{}
	}
	result["revision"] = item.rev
	return result, nil
}

func label(value string) string {
	if name := strings.TrimSpace(value); name != "" {
		return name
	}
	return "Shell"
}

func validDirection(direction string) bool {
	return direction == "horizontal" || direction == "vertical"
}

func createdWindow(w *window, rev uint64) fields {
	return fields{"window_id": w.id, "block_ids": []string{w.focused}, "revision": rev}
}

func (s *session) findPane(id string) (int, **node) {
	for i, w := range s.tabs {
		if leaf := findLeaf(&w.root, id); leaf != nil {
			return i, leaf
		}
	}
	return -1, nil
}

func findLeaf(root **node, id string) **node {
	if *root == nil {
		return nil
	}
	if (*root).block != "" {
		if (*root).block == id {
			return root
		}
		return nil
	}
	if leaf := findLeaf(&(*root).before, id); leaf != nil {
		return leaf
	}
	return findLeaf(&(*root).after, id)
}

func (n *node) resize(a action) bool {
	if n.block != "" {
		return false
	}
	if n.direction == a.Direction && findLeaf(&n.before, a.Before) != nil && findLeaf(&n.after, a.After) != nil {
		n.ratio = a.Ratio
		return true
	}
	return n.before.resize(a) || n.after.resize(a)
}

// cutLeaf collapses only the parent split, preserving the IDs of all other
// splits. Its caller has already checked that the block is present.
func cutLeaf(n *node, id string) (root *node, split string) {
	if n.block == id {
		return nil, ""
	}
	if n.block != "" {
		return n, ""
	}
	n.before, split = cutLeaf(n.before, id)
	if n.before == nil {
		return n.after, n.split
	}
	if split != "" {
		return n, split
	}
	n.after, split = cutLeaf(n.after, id)
	if n.after == nil {
		return n.before, n.split
	}
	return n, split
}

func (w *window) focusPane(id string) {
	if w.zoomed != id {
		w.zoomed = ""
	}
	w.focused = id
}

func firstLeaf(n *node) string {
	for n.before != nil {
		n = n.before
	}
	return n.block
}

func (s *session) removePane(index int, id string) {
	w := s.tabs[index]
	w.root, _ = cutLeaf(w.root, id)
	if w.root == nil {
		s.removeWindow(index)
	} else if w.focused == id {
		w.focusPane(firstLeaf(w.root))
	}
}

func (s *session) removeWindow(index int) {
	w := s.tabs[index]
	s.tabs = slices.Delete(s.tabs, index, index+1)
	if s.active == w.id {
		s.active = ""
		if len(s.tabs) > 0 {
			s.active = s.tabs[min(index, len(s.tabs)-1)].id
		}
	}
}

func (n *node) eachBlock(fn func(string)) {
	if n.block != "" {
		fn(n.block)
		return
	}
	n.before.eachBlock(fn)
	n.after.eachBlock(fn)
}

type rect [4]float64

func (n *node) layout(r rect, blocks *[]fields) fields {
	if n.block != "" {
		*blocks = append(*blocks, fields{"block_id": n.block, "label": "shell"})
		return fields{"rect": r, "block_id": n.block}
	}
	before, after := r, r
	axis := 0
	if n.direction == "vertical" {
		axis = 1
	}
	before[axis+2] = r[axis+2] * n.ratio
	after[axis] += before[axis+2]
	after[axis+2] -= before[axis+2]
	return fields{"rect": r, "split": fields{
		"split_id": n.split, "direction": n.direction, "ratio": n.ratio,
		"before": n.before.layout(before, blocks), "after": n.after.layout(after, blocks),
	}}
}

func (s *session) view(host string) fields {
	tabs := make([]fields, 0, len(s.tabs))
	for _, w := range s.tabs {
		var blocks []fields
		layout := w.root.layout(rect{0, 0, 1, 1}, &blocks)
		for _, block := range blocks {
			id := block["block_id"].(string)
			if v := s.viewers[id]; v != nil {
				block["label"] = v.label
				block["creator_name"], block["flavor"], block["host_id"] = rexViewerCreator, rexViewerFlavor, host
				if v.owner != "" {
					block["owner"] = v.owner
				}
				continue
			}
			p := s.panes[id]
			if p != nil {
				block["label"] = p.blockLabel()
				if p.owner != "" {
					block["owner"] = p.owner
				}
			}
			block["creator_name"], block["flavor"], block["host_id"] = rexTerminalCreator, rexShellFlavor, host
			block["ui"] = []string{"terminal"}
		}
		tab := fields{"window_id": w.id, "label": w.label, "focused_block_id": w.focused,
			"layers": []fields{{"layer_id": w.layerID, "kind": "tiled", "bounds": rect{0, 0, 1, 1}, "layout": layout, "blocks": blocks}}}
		if w.zoomed != "" {
			tab["zoomed_block_id"] = w.zoomed // Rex API revision 12
		}
		tabs = append(tabs, tab)
	}
	return fields{"session_id": s.ID, "label": s.Label, "revision": s.rev, "active_window_id": s.active, "windows": tabs}
}
