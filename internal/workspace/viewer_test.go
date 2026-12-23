package workspace

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
)

func TestViewerBlockConfinementRangeAndRevocation(t *testing.T) {
	root := t.TempDir()
	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("outside-secret"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "site", "assets"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "site", "index.html"), []byte("<!doctype html><img src=\"assets/dot.svg\">"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "site", "assets", "dot.svg"), []byte("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"/>"), 0600); err != nil {
		t.Fatal(err)
	}
	videoBytes := []byte("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
	if err := os.WriteFile(filepath.Join(root, "clip.mp4"), videoBytes, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "doc.pdf"), []byte("%PDF-1.4\n%%EOF\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "part.stl"), []byte("solid p\nendsolid p\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "part.step"), []byte("ISO-10303-21;\nEND-ISO-10303-21;\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "part.igs"), []byte("S      1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "raw-step"), []byte("ISO-10303-21;\nHEADER;\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("# Hello\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "escape-link.txt")); err != nil {
		t.Fatal(err)
	}

	// Sandbox isolation: viewers are confined to the workspace.
	s := New("/bin/sh", Sandbox{root: root})
	defer s.Close()
	s.SetWebAssets(fstest.MapFS{
		"static/vendor/three/three.module.js": {Data: []byte("export const REVISION = '188';")},
		"static/vendor/three/addons.js":       {Data: []byte("export class STLLoader {}")},
	})

	created, err := s.mutate(action{Op: "create", Label: "viewer-test", Flavor: rexViewerFlavor, Path: "site"})
	if err != nil {
		t.Fatalf("create viewer session: %v", err)
	}
	sessionID := created["session_id"].(string)

	// Path traversal and outside paths fail closed and name the workspace.
	for _, bad := range []string{"../secret.txt", "/etc/passwd", outside} {
		_, err := s.mutate(action{Op: "open-viewer", Session: sessionID, Path: bad})
		if err == nil {
			t.Fatalf("accepted escaped path %q", bad)
		}
		if !strings.Contains(err.Error(), root) {
			t.Fatalf("refusal for %q does not name the workspace: %v", bad, err)
		}
	}

	s.mu.Lock()
	snap, panes, viewers, vroot := s.browserWorkspaceWithViewersLocked(sessionID)
	s.mu.Unlock()
	addBrowserMetadata(snap.View, panes)
	addBrowserViewerMetadata(snap.View, viewers, vroot)

	if len(viewers) != 1 {
		t.Fatalf("expected 1 viewer, got %d", len(viewers))
	}
	v := viewers[0]
	metaMap := snap.View["viewer_metadata"].(map[string]*browserViewerMetadata)
	meta := metaMap[v.id]
	if meta.Kind != "html" || meta.EntryPath != "site/index.html" || meta.Status != "ready" {
		t.Fatalf("unexpected directory index.html resolution: %+v", meta)
	}

	// Serve HTML and relative SVG subresource via capability token without cookies.
	req := httptest.NewRequest(http.MethodGet, "/"+meta.Src, nil)
	rec := httptest.NewRecorder()
	s.ServeViewerContent(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("HTML fetch failed: %d %v", rec.Code, rec.Header())
	}
	if rec.Header().Get("X-Frame-Options") != "" || !strings.Contains(rec.Header().Get("Content-Security-Policy"), "frame-ancestors 'self'") {
		t.Fatalf("unexpected framing headers: XFO=%q CSP=%q", rec.Header().Get("X-Frame-Options"), rec.Header().Get("Content-Security-Policy"))
	}

	svgReq := httptest.NewRequest(http.MethodGet, "/viewer/"+v.token+"/site/assets/dot.svg", nil)
	svgRec := httptest.NewRecorder()
	s.ServeViewerContent(svgRec, svgReq)
	if svgRec.Code != http.StatusOK || svgRec.Header().Get("Content-Type") != "image/svg+xml" {
		t.Fatalf("SVG subresource fetch failed: %d %q", svgRec.Code, svgRec.Header().Get("Content-Type"))
	}

	// HTTP Range 206 Partial Content for video streaming.
	rangeReq := httptest.NewRequest(http.MethodGet, "/viewer/"+v.token+"/clip.mp4", nil)
	rangeReq.Header.Set("Range", "bytes=10-19")
	rangeRec := httptest.NewRecorder()
	s.ServeViewerContent(rangeRec, rangeReq)
	if rangeRec.Code != http.StatusPartialContent || rangeRec.Body.String() != "abcdefghij" {
		t.Fatalf("Range request failed: status=%d body=%q", rangeRec.Code, rangeRec.Body.String())
	}
	if !strings.HasPrefix(rangeRec.Header().Get("Content-Range"), "bytes 10-19/") {
		t.Fatalf("missing Content-Range: %q", rangeRec.Header().Get("Content-Range"))
	}

	// PDF framing headers allow native PDF viewer inside same-origin workspace.
	pdfReq := httptest.NewRequest(http.MethodGet, "/viewer/"+v.token+"/doc.pdf", nil)
	pdfRec := httptest.NewRecorder()
	s.ServeViewerContent(pdfRec, pdfReq)
	if pdfRec.Code != http.StatusOK || pdfRec.Header().Get("Content-Type") != "application/pdf" || pdfRec.Header().Get("Content-Disposition") != "inline" {
		t.Fatalf("PDF fetch failed: status=%d headers=%v", pdfRec.Code, pdfRec.Header())
	}

	// STL MIME and vendored Three.js resolution at both root and nested directory depths.
	stlReq := httptest.NewRequest(http.MethodGet, "/viewer/"+v.token+"/part.stl", nil)
	stlRec := httptest.NewRecorder()
	s.ServeViewerContent(stlRec, stlReq)
	if stlRec.Code != http.StatusOK || stlRec.Header().Get("Content-Type") != "model/stl" {
		t.Fatalf("STL fetch failed: status=%d type=%q", stlRec.Code, stlRec.Header().Get("Content-Type"))
	}
	for _, tc := range []struct {
		rel  string
		mime string
		kind string
	}{
		{"part.step", "model/step", "step"},
		{"part.igs", "model/iges", "step"},
		{"raw-step", "model/step", "step"},
		{"README.md", "text/markdown; charset=utf-8", "markdown"},
	} {
		cReq := httptest.NewRequest(http.MethodGet, "/viewer/"+v.token+"/"+tc.rel, nil)
		cRec := httptest.NewRecorder()
		s.ServeViewerContent(cRec, cReq)
		if cRec.Code != http.StatusOK || cRec.Header().Get("Content-Type") != tc.mime {
			t.Fatalf("CAD fetch %q failed: status=%d type=%q", tc.rel, cRec.Code, cRec.Header().Get("Content-Type"))
		}
		if _, err := s.mutate(action{Op: "open-viewer", Session: sessionID, Block: v.id, Path: tc.rel}); err != nil {
			t.Fatalf("open-viewer %q: %v", tc.rel, err)
		}
		s.mu.Lock()
		_, _, curViewers, curRoot := s.browserWorkspaceWithViewersLocked(sessionID)
		s.mu.Unlock()
		tmpView := fields{}
		addBrowserViewerMetadata(tmpView, curViewers, curRoot)
		gotMeta := tmpView["viewer_metadata"].(map[string]*browserViewerMetadata)[v.id]
		if gotMeta.Kind != tc.kind || gotMeta.Mime != tc.mime {
			t.Fatalf("metadata for %q: got kind=%q mime=%q, want kind=%q mime=%q", tc.rel, gotMeta.Kind, gotMeta.Mime, tc.kind, tc.mime)
		}
	}
	for _, vendorPath := range []string{
		"/viewer/" + v.token + "/_vendor/three/three.module.js",
		"/viewer/" + v.token + "/cad/nested/_vendor/three/addons.js",
	} {
		vReq := httptest.NewRequest(http.MethodGet, vendorPath, nil)
		vRec := httptest.NewRecorder()
		s.ServeViewerContent(vRec, vReq)
		if vRec.Code != http.StatusOK || !strings.Contains(vRec.Header().Get("Content-Type"), "text/javascript") {
			t.Fatalf("vendored Three.js %q failed: status=%d type=%q", vendorPath, vRec.Code, vRec.Header().Get("Content-Type"))
		}
	}

	// Symlink escape and '..' segments fail closed, including ?tree=1 queries.
	for _, esc := range []string{
		"/viewer/" + v.token + "/escape-link.txt",
		"/viewer/" + v.token + "/site/../../secret.txt",
		"/viewer/" + v.token + "/?tree=1&sub=../secret",
	} {
		escReq := httptest.NewRequest(http.MethodGet, esc, nil)
		escRec := httptest.NewRecorder()
		s.ServeViewerContent(escRec, escReq)
		if escRec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for %q, got %d", esc, escRec.Code)
		}
	}

	// Tree mode forces directory kind even when index.html exists, preserves agent parameters, and ?tree=1 paginates children without symlinks or sandbox dot-dirs.
	if err := os.MkdirAll(filepath.Join(root, ".home"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, ".tmp"), 0700); err != nil {
		t.Fatal(err)
	}
	treeTrue := true
	depthTwo := 2
	if _, err := s.mutate(action{
		Op:          "open-viewer",
		Session:     sessionID,
		Block:       v.id,
		Path:        "site",
		Tree:        &treeTrue,
		TargetBlock: "split",
		Filter:      "dot",
		Depth:       &depthTwo,
	}); err != nil {
		t.Fatalf("open-viewer site with tree=true: %v", err)
	}
	s.mu.Lock()
	_, _, treeViewers, treeRoot := s.browserWorkspaceWithViewersLocked(sessionID)
	s.mu.Unlock()
	treeView := fields{}
	addBrowserViewerMetadata(treeView, treeViewers, treeRoot)
	gotTreeMeta := treeView["viewer_metadata"].(map[string]*browserViewerMetadata)[v.id]
	if gotTreeMeta.Kind != "directory" || gotTreeMeta.TargetBlock != "split" || gotTreeMeta.Filter != "dot" || gotTreeMeta.Depth != 2 {
		t.Fatalf("unexpected tree metadata: %+v", gotTreeMeta)
	}

	for range 3 {
		treeRec := httptest.NewRecorder()
		s.ServeViewerContent(treeRec, httptest.NewRequest(http.MethodGet, "/viewer/"+v.token+"/?tree=1", nil))
		if treeRec.Code != http.StatusOK || !strings.Contains(treeRec.Header().Get("Content-Type"), "application/json") {
			t.Fatalf("root ?tree=1 failed: status=%d type=%q", treeRec.Code, treeRec.Header().Get("Content-Type"))
		}
		var listing struct {
			Paths    []string `json:"paths"`
			Unloaded []string `json:"unloaded_directories"`
		}
		if err := json.Unmarshal(treeRec.Body.Bytes(), &listing); err != nil {
			t.Fatalf("unmarshal ?tree=1: %v", err)
		}
		if !slices.Contains(listing.Paths, "site/") || !slices.Contains(listing.Unloaded, "site/") || !slices.Contains(listing.Paths, "README.md") {
			t.Fatalf("unexpected ?tree=1 listing: %+v", listing)
		}
		if slices.Contains(listing.Paths, "escape-link.txt") || slices.Contains(listing.Paths, ".home/") || slices.Contains(listing.Paths, ".tmp/") {
			t.Fatalf("?tree=1 exposed symlink or sandbox internal dir: %+v", listing.Paths)
		}
	}

	subRec := httptest.NewRecorder()
	s.ServeViewerContent(subRec, httptest.NewRequest(http.MethodGet, "/viewer/"+v.token+"/?tree=1&sub=site/assets", nil))
	if subRec.Code != http.StatusOK {
		t.Fatalf("sub ?tree=1 failed: status=%d", subRec.Code)
	}
	var subListing struct {
		Paths []string `json:"paths"`
	}
	if err := json.Unmarshal(subRec.Body.Bytes(), &subListing); err != nil || !slices.Contains(subListing.Paths, "site/assets/dot.svg") {
		t.Fatalf("unexpected sub ?tree=1 listing: %+v (err=%v)", subListing, err)
	}

	// Closing the viewer revokes its capability token immediately.
	if _, err := s.mutate(action{Op: "close-block", Session: sessionID, Block: v.id}); err != nil {
		t.Fatalf("close viewer block: %v", err)
	}
	revokedRec := httptest.NewRecorder()
	s.ServeViewerContent(revokedRec, httptest.NewRequest(http.MethodGet, "/"+meta.Src, nil))
	if revokedRec.Code != http.StatusNotFound {
		t.Fatalf("revoked token returned %d, want 404", revokedRec.Code)
	}
}

func TestViewerPolicyMatrix(t *testing.T) {
	root := t.TempDir()
	cases := []struct {
		policy        ViewerPolicy
		sandboxCaller bool
		targetURL     string
		allowed       bool
	}{
		{ViewerPolicyWorkspace, false, "https://example.com/doc", false},
		{ViewerPolicyWorkspace, false, "http://127.0.0.1:3000/", false},
		{ViewerPolicyTrustedURL, false, "https://example.com/doc", true},
		{ViewerPolicyTrustedURL, true, "https://example.com/doc", false},
		{ViewerPolicyTrustedURL, true, "http://127.0.0.1:3000/", false},
		{ViewerPolicyLoopbackURL, true, "http://127.0.0.1:3000/app", true},
		{ViewerPolicyLoopbackURL, true, "http://localhost:5173/", true},
		{ViewerPolicyLoopbackURL, true, "https://example.com/doc", false},
		{ViewerPolicyAnyURL, true, "https://example.com/doc", true},
		{ViewerPolicyAnyURL, false, "javascript:alert(1)", false},
		{ViewerPolicyAnyURL, false, "https://user:secret@example.com/", false},
	}

	for _, tc := range cases {
		s := New("/bin/sh", Sandbox{root: root, host: true})
		if err := s.SetViewerPolicy(tc.policy); err != nil {
			s.Close()
			t.Fatal(err)
		}
		_, err := s.mutate(action{
			Op:            "create",
			Flavor:        rexViewerFlavor,
			URL:           tc.targetURL,
			SandboxCaller: tc.sandboxCaller,
		})
		s.Close()
		if (err == nil) != tc.allowed {
			t.Errorf("policy=%s sandbox=%v url=%q: err=%v, want allowed=%v", tc.policy, tc.sandboxCaller, tc.targetURL, err, tc.allowed)
		}
	}
}

func TestScopedSandboxRexServerIsolation(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.html"), []byte("<h1>A</h1>"), 0600); err != nil {
		t.Fatal(err)
	}
	s := New("/bin/sh", Sandbox{root: root, host: true})
	defer s.Close()

	resA, err := s.mutate(action{Op: "create", Label: "session-a"})
	if err != nil {
		t.Fatal(err)
	}
	sessionA := resA["session_id"].(string)
	blockA := resA["initial_windows"].([]fields)[0]["block_ids"].([]string)[0]

	resB, err := s.mutate(action{Op: "create", Label: "session-b"})
	if err != nil {
		t.Fatal(err)
	}
	sessionB := resB["session_id"].(string)

	srv := &rexServer{store: s, instance: "test", scopedSession: sessionA}
	client := &rexClient{id: "client:1", done: make(chan struct{}), attached: map[string]bool{sessionA: true}}
	defer close(client.done)

	call := func(method string, payload any) (fields, error) {
		raw, _ := json.Marshal(payload)
		return srv.call(client, method, raw)
	}

	// Only session A is visible.
	listed, err := call("session.list", map[string]any{})
	if err != nil || len(listed["sessions"].([]fields)) != 1 || listed["sessions"].([]fields)[0]["session_id"] != sessionA {
		t.Fatalf("scoped session.list leaked other sessions: %v (%v)", listed, err)
	}

	// Cross-session access, session creation/destruction, and terminal writes are refused.
	for _, denied := range []struct {
		method  string
		payload map[string]any
	}{
		{"session.view", map[string]any{"session_id": sessionB}},
		{"session.create", map[string]any{"label": "escape"}},
		{"session.destroy", map[string]any{"session_id": sessionA}},
		{"com.superlogical.terminal.write", map[string]any{"session_id": sessionA, "block_id": blockA, "args": map[string]any{"data": "id\n"}}},
		{"block.close", map[string]any{"session_id": sessionA, "block_id": blockA}},
		{"session.new_split", map[string]any{
			"session_id": sessionA,
			"anchor_id":  blockA,
			"direction":  "horizontal",
			"side":       "after",
			"layout":     map[string]any{"block": map[string]any{"flavor": rexShellFlavor}},
		}},
	} {
		if _, err := call(denied.method, denied.payload); err == nil {
			t.Fatalf("scoped server allowed %s", denied.method)
		}
	}

	// Splitting, updating, inspecting, and closing a viewer block in session A succeeds.
	splitRes, err := call("session.new_split", map[string]any{
		"session_id": sessionA,
		"anchor_id":  blockA,
		"direction":  "horizontal",
		"side":       "after",
		"layout": map[string]any{
			"block": map[string]any{
				"flavor": rexViewerFlavor,
				"options": map[string]any{
					"path":         "a.html",
					"target_block": "split",
					"filter":       "sub",
					"depth":        2,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("scoped viewer split failed: %v", err)
	}
	viewerID := splitRes["block_ids"].([]string)[0]

	stateRes, err := call(rexViewerCreator+".state", map[string]any{
		"session_id": sessionA,
		"block_id":   viewerID,
	})
	if err != nil || stateRes["kind"] != "html" {
		t.Fatalf("scoped viewer state failed: %v (%v)", stateRes, err)
	}
	if stateRes["target_block"] != "split" || stateRes["filter"] != "sub" || stateRes["depth"] != 2 {
		t.Fatalf("session.new_split dropped file-tree viewer options: %+v", stateRes)
	}

	if _, err := call("block.close", map[string]any{"session_id": sessionA, "block_id": viewerID}); err != nil {
		t.Fatalf("scoped viewer close failed: %v", err)
	}
}

func TestDefaultStartSessionAndGroupTabs(t *testing.T) {
	s := New("/bin/sh", Sandbox{root: t.TempDir(), host: true})
	defer s.Close()
	if err := s.EnsureDefault(); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	snap, _, _, _ := s.browserWorkspaceWithViewersLocked("")
	sessionID := s.sessions[0].ID
	s.mu.Unlock()
	if snap.View["label"] != "Start" {
		t.Fatalf("default session label = %q, want Start", snap.View["label"])
	}
	var windows []struct {
		Label string `json:"label"`
	}
	if err := json.Unmarshal(snap.View["windows"].(json.RawMessage), &windows); err != nil || len(windows) != 1 || windows[0].Label != "Group 1" {
		t.Fatalf("initial windows = %+v (err=%v), want Group 1", windows, err)
	}
	if _, err := s.mutate(action{Op: "new-window", Session: sessionID}); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	snap2, _, _, _ := s.browserWorkspaceWithViewersLocked(sessionID)
	s.mu.Unlock()
	if err := json.Unmarshal(snap2.View["windows"].(json.RawMessage), &windows); err != nil || len(windows) != 2 || windows[1].Label != "Group 2" {
		t.Fatalf("second tab = %+v (err=%v), want Group 2", windows, err)
	}
}

func TestHostViewerOpensFilesOutsideWorkspace(t *testing.T) {
	root := t.TempDir()
	project := t.TempDir()
	secret := filepath.Join(t.TempDir(), "secret.txt")
	for name, body := range map[string]string{
		filepath.Join(project, "report.html"):    "<!doctype html><img src=\"assets/dot.svg\">",
		filepath.Join(project, "assets/dot.svg"): "<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
		secret:                                   "outside-secret",
	} {
		if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(name, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	s := New("/bin/sh", Sandbox{root: root, host: true})
	defer s.Close()
	created, err := s.mutate(action{Op: "create", Label: "host", Flavor: rexViewerFlavor, Path: filepath.Join(project, "report.html")})
	if err != nil {
		t.Fatalf("host-mode outside path refused: %v", err)
	}
	sessionID := created["session_id"].(string)
	if _, err := s.mutate(action{Op: "open-viewer", Session: sessionID, Path: "../outside.txt"}); err == nil {
		t.Fatal("relative path escaping the workspace was accepted")
	}
	s.mu.Lock()
	_, _, viewers, _ := s.browserWorkspaceWithViewersLocked(sessionID)
	s.mu.Unlock()
	v := viewers[0]
	get := func(rel string) int {
		rec := httptest.NewRecorder()
		s.ServeViewerContent(rec, httptest.NewRequest(http.MethodGet, "/viewer/"+v.token+"/"+rel, nil))
		return rec.Code
	}
	if code := get("report.html"); code != http.StatusOK {
		t.Fatalf("outside report.html: %d", code)
	}
	if code := get("assets/dot.svg"); code != http.StatusOK {
		t.Fatalf("outside relative asset: %d", code)
	}
	// The viewer is rooted at the file's directory, not the filesystem.
	if code := get("../" + filepath.Base(filepath.Dir(secret)) + "/secret.txt"); code == http.StatusOK {
		t.Fatal("served a file above the viewer's directory")
	}
	external := v.external
	if _, err := s.mutate(action{Op: "open-viewer", Session: sessionID, Block: v.id, Path: "."}); err != nil {
		t.Fatalf("retarget to workspace: %v", err)
	}
	if v.external != nil || external.fd >= 0 {
		t.Fatal("retargeting did not release the external root")
	}
}

func TestPaneEnvironmentAdvertisesInlineImages(t *testing.T) {
	root := t.TempDir()
	cmd := Sandbox{root: root, host: true}.commandWithSession("", "session:1", "block:1", "", "", "/bin/sh")
	want := "GHOSTTY_RESOURCES_DIR=" + filepath.Join(root, ".home", ".local", "share", "rexweb", "ghostty")
	found := false
	for _, kv := range cmd.Env {
		if kv == want {
			found = true
		}
	}
	if !found {
		t.Fatalf("pane environment lacks %q: %v", want, cmd.Env)
	}
	if info, err := os.Stat(strings.TrimPrefix(want, "GHOSTTY_RESOURCES_DIR=")); err != nil || !info.IsDir() {
		t.Fatalf("advertised Ghostty resources directory missing: %v", err)
	}
}

func TestHostAccountHomeWorkspaceUsesRealHome(t *testing.T) {
	root := t.TempDir()
	if !sameDirectory(root, root+"/.") || sameDirectory(root, t.TempDir()) {
		t.Fatal("sameDirectory mismatch")
	}
	s := Sandbox{root: root, host: true, accountHome: true}
	env := strings.Join(s.commandWithSession("", "session:1", "block:1", "", "", "/bin/sh").Env, "\n")
	for _, want := range []string{"HOME=" + root, "TMPDIR=" + os.TempDir(), "PWD=" + root} {
		if !strings.Contains(env+"\n", want+"\n") {
			t.Fatalf("account-home workspace env lacks %q:\n%s", want, env)
		}
	}
	if s.Home() != root {
		t.Fatalf("Home() = %q, want %q", s.Home(), root)
	}
	if got := (Sandbox{root: root, host: true}).Home(); got != filepath.Join(root, ".home") {
		t.Fatalf("separate workspace Home() = %q", got)
	}
}
