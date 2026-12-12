package workspace

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBrowserWorkspaceSelectionAndInstance(t *testing.T) {
	s := New("/bin/sh", Sandbox{})
	s.sessions = []*session{{ID: "first", Label: "First", rev: 1}, {ID: "previous", Label: "Previous", rev: 2}}
	h := s.Handler()
	get := func(path string) browserWorkspace {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		var snapshot browserWorkspace
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &snapshot) != nil || snapshot.InstanceID != s.InstanceID() {
			t.Fatalf("bad response: status=%d body=%s", w.Code, w.Body)
		}
		return snapshot
	}
	if got := get("/api/sessions?session=previous"); got.Selection != "selected" || got.View["session_id"] != "previous" {
		t.Fatalf("explicit session returned %+v", got)
	}
	if got := get("/api/sessions?session=unknown"); got.Selection != "missing" || got.View != nil || len(got.Sessions) != 2 {
		t.Fatalf("missing session returned a fallback: %+v", got)
	}
	if got := get("/api/sessions?session="); got.Selection != "selected" || got.View["session_id"] != "first" {
		t.Fatalf("missing preference did not choose first: %+v", got)
	}
	if got := get("/api/sessions"); got.View != nil || got.Selection != "" || len(got.Sessions) != 2 {
		t.Fatalf("list-only request was treated as a snapshot: %+v", got)
	}
	post := func(body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("POST", "/api/action", strings.NewReader(body)))
		return w
	}
	if w := post(`{"op":"destroy","session":"previous","instance_id":"obsolete"}`); w.Code != 409 {
		t.Fatalf("different instance accepted a mutation: %d %s", w.Code, w.Body)
	}
	if got := get("/api/sessions?session=previous"); got.Selection != "selected" {
		t.Fatal("mismatched action removed the session")
	}
	w := post(`{"op":"destroy","session":"previous","instance_id":"` + s.InstanceID() + `"}`)
	var result struct{ Workspace browserWorkspace }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || result.Workspace.View["session_id"] != "first" {
		t.Fatalf("confirmed end should return the next default: status=%d body=%s", w.Code, w.Body)
	}
	s.sessions = nil
	if got := get("/api/sessions?session="); got.Selection != "empty" || got.View != nil || len(got.Sessions) != 0 {
		t.Fatalf("empty store: %+v", got)
	}
	if got := get("/api/sessions?session=previous"); got.Selection != "missing" || got.View != nil {
		t.Fatalf("empty store hid missing selection: %+v", got)
	}
}
