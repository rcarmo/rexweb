package workspace

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestDirectoryTypeaheadSandboxAndConfinement(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(outside, "escaped-dir"), 0o700); err != nil {
		t.Fatal(err)
	}

	for _, rel := range []string{
		".home/secret-dir",
		".tmp/scratch-dir",
		".git/objects",
		".github/workflows",
		"node_modules/pkg",
		"cmd/rexweb",
		"docs/guides",
		"internal/workspace",
		"projects/qwen4-zhouyi-engine/src",
		"web/src/webterm",
		"web/vendor/stepwright",
	} {
		if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(rel)), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "docs", "readme.md"), []byte("# hi\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "escape-link")); err != nil {
		t.Fatal(err)
	}

	s := New("/bin/sh", Sandbox{root: root, host: false})
	defer s.Close()
	handler := s.Handler()

	queryDirs := func(q string) (int, []string) {
		t.Helper()
		u := "/api/directories"
		if q != "" {
			u += "?" + url.Values{"q": {q}}.Encode()
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, u, nil))
		if rec.Code != http.StatusOK {
			return rec.Code, nil
		}
		var body struct {
			Directories []string `json:"directories"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("unmarshal %q: %v", q, err)
		}
		return rec.Code, body.Directories
	}

	// Empty query lists "." first, discovers subdirectories shallowest-first,
	// and hides .home, .tmp, .git, node_modules, files, and symlinks.
	code, initial := queryDirs("")
	if code != http.StatusOK || len(initial) == 0 || initial[0] != "." {
		t.Fatalf("unexpected initial directories (code=%d): %v", code, initial)
	}
	for _, want := range []string{"cmd", "docs", "internal", "projects", "web", "web/src", "web/src/webterm"} {
		if !slices.Contains(initial, want) {
			t.Fatalf("initial directories missing %q: %v", want, initial)
		}
	}
	for _, forbidden := range []string{".home", ".tmp", ".git", ".github", "node_modules", "escape-link", "docs/readme.md"} {
		for _, got := range initial {
			if got == forbidden || slices.Contains([]string{".home/secret-dir", ".tmp/scratch-dir", "escape-link/escaped-dir"}, got) {
				t.Fatalf("initial directories leaked %q: %v", got, initial)
			}
		}
	}

	// Word-boundary and basename substring typeahead find deep directories.
	_, zhouyi := queryDirs("zhouyi")
	if len(zhouyi) == 0 || zhouyi[0] != "projects/qwen4-zhouyi-engine" {
		t.Fatalf("expected projects/qwen4-zhouyi-engine first for 'zhouyi', got %v", zhouyi)
	}

	_, webterm := queryDirs("webt")
	if !slices.Equal(webterm, []string{"web/src/webterm"}) {
		t.Fatalf("unexpected matches for 'webt': %v", webterm)
	}

	// Multi-segment path shorthand ("w/s/w") finds "web/src/webterm".
	_, shorthand := queryDirs("w/s/w")
	if len(shorthand) == 0 || shorthand[0] != "web/src/webterm" {
		t.Fatalf("expected web/src/webterm for 'w/s/w', got %v", shorthand)
	}

	// Trailing slash drills strictly into that directory subtree.
	_, drilled := queryDirs("web/")
	if len(drilled) < 3 || drilled[0] != "web" || !slices.Contains(drilled, "web/src/webterm") || slices.Contains(drilled, "cmd/rexweb") {
		t.Fatalf("unexpected drill matches for 'web/': %v", drilled)
	}

	// Explicit dot query reveals normal hidden directories (.github) while keeping
	// sandbox-internal .home and .tmp hidden.
	_, hidden := queryDirs(".git")
	if !slices.Contains(hidden, ".github") || !slices.Contains(hidden, ".github/workflows") {
		t.Fatalf("expected .github matches for '.git', got %v", hidden)
	}
	for _, probe := range []string{".h", ".home", ".t", ".tmp"} {
		_, got := queryDirs(probe)
		for _, item := range got {
			if item == ".home" || item == ".tmp" || item == ".home/secret-dir" || item == ".tmp/scratch-dir" {
				t.Fatalf("sandbox leaked internal dot dir for %q: %v", probe, got)
			}
		}
	}

	// Escape attempts, symlinks, tilde, and outside absolute paths return empty in sandbox mode.
	for _, escaped := range []string{"..", "../outside", "docs/../../outside", outside, "~/projects", "escape-link", "escape-link/"} {
		c, got := queryDirs(escaped)
		if c != http.StatusOK || len(got) != 0 {
			t.Fatalf("expected empty list for %q in sandbox, got code=%d dirs=%v", escaped, c, got)
		}
	}

	// Workspace-confined absolute paths (e.g. OSC 7 pwd) resolve cleanly.
	_, absInside := queryDirs(filepath.Join(root, "web"))
	if len(absInside) == 0 || absInside[0] != filepath.Join(root, "web") {
		t.Fatalf("expected workspace-confined absolute match, got %v", absInside)
	}

	// Control characters are rejected with 400.
	badRec := httptest.NewRecorder()
	handler.ServeHTTP(badRec, httptest.NewRequest(http.MethodGet, "/api/directories?q=bad%00query", nil))
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for NUL query, got %d", badRec.Code)
	}
}

func TestDirectoryTypeaheadHostModeExternalPaths(t *testing.T) {
	wsRoot := t.TempDir()
	extBase := t.TempDir()
	for _, d := range []string{"alpha-service/config", "alpine-tools"} {
		if err := os.MkdirAll(filepath.Join(extBase, filepath.FromSlash(d)), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(wsRoot, filepath.Join(extBase, "sym-dir")); err != nil {
		t.Fatal(err)
	}

	s := New("/bin/sh", Sandbox{root: wsRoot, host: true})
	defer s.Close()
	handler := s.Handler()

	rec := httptest.NewRecorder()
	u := "/api/directories?" + url.Values{"q": {filepath.Join(extBase, "alp")}}.Encode()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, u, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("host mode external query status = %d", rec.Code)
	}
	var body struct {
		Directories []string `json:"directories"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	wantFirst := filepath.Join(extBase, "alpha-service")
	wantSecond := filepath.Join(extBase, "alpine-tools")
	if !slices.Contains(body.Directories, wantFirst) || !slices.Contains(body.Directories, wantSecond) {
		t.Fatalf("missing expected host external directories: %v", body.Directories)
	}
	if slices.Contains(body.Directories, filepath.Join(extBase, "sym-dir")) {
		t.Fatalf("host directory walk followed symlink: %v", body.Directories)
	}
}
