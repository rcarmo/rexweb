package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"rexweb/internal/workspace"
)

func TestWebSessionToken(t *testing.T) {
	auth := newWebAuth("synthetic-test-password")
	now := time.Unix(1_800_000_000, 0)
	expires := now.Add(webSessionTTL)
	value := auth.sessionToken(expires)
	if !auth.validSession(value, now) || auth.validSession(value, expires) {
		t.Fatal("session was not valid only before its expiry")
	}
	other := newWebAuth("synthetic-test-password")
	if other.validSession(value, now) {
		t.Fatal("a session survived a new signing key")
	}
	const signatureIndex = 20
	match := "A"
	if value[signatureIndex] == 'A' {
		match = "B"
	}
	if auth.validSession(value[:signatureIndex]+match+value[signatureIndex+1:], now) || auth.validSession(value+"A", now) {
		t.Fatal("accepted a modified or malformed session")
	}
}

func TestHTTPSWebSessionBoundaries(t *testing.T) {
	store := workspace.New("/bin/sh", workspace.Sandbox{})
	defer store.Close()
	o := validOptions()
	o.basePath, o.publicURL = "/terminal/", "https://terminal.example"
	assets := fstest.MapFS{
		"index.html":    {Data: []byte("index")},
		"static/app.js": {Data: []byte("asset")},
	}
	h := webHandler(o, store, assets, "synthetic-test-password")
	request := func(path, host, origin string, cookie *http.Cookie, basic bool) *httptest.ResponseRecorder {
		// Simulate TLS termination in a trusted proxy. The public URL supplies
		// the scheme; the backend request is plain HTTP.
		r := httptest.NewRequest(http.MethodGet, "http://"+host+path, nil)
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if cookie != nil {
			r.AddCookie(cookie)
		}
		if basic {
			r.SetBasicAuth("rexweb", "synthetic-test-password")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	unauthorized := request("/terminal/", "terminal.example", "", nil, false)
	if unauthorized.Code != 401 || !strings.Contains(unauthorized.Header().Get("WWW-Authenticate"), `realm="rexweb"`) || len(unauthorized.Result().Cookies()) != 0 {
		t.Fatal("unauthenticated entry did not challenge without issuing a cookie")
	}
	login := request("/terminal/index.html", "terminal.example", "", nil, true)
	cookies := login.Result().Cookies()
	if login.Code != 200 || len(cookies) != 1 {
		t.Fatalf("authenticated entry returned %d and %d cookies", login.Code, len(cookies))
	}
	cookie := cookies[0]
	if cookie.Name != webSessionCookie || cookie.Path != "/terminal/" || cookie.Domain != "" || !cookie.HttpOnly || !cookie.Secure ||
		cookie.SameSite != http.SameSiteLaxMode || cookie.MaxAge != int(webSessionTTL/time.Second) || cookie.Expires.IsZero() {
		t.Fatal("session cookie missing path, security or lifetime attributes")
	}
	if w := request("/terminal/api/sessions", "terminal.example", "", nil, true); w.Code != 200 || len(w.Result().Cookies()) != 0 {
		t.Fatal("Basic API clients should still authenticate without a cookie")
	}
	stale := &http.Cookie{Name: webSessionCookie, Value: "stale-rotated-token"}
	rRefresh := httptest.NewRequest(http.MethodGet, "http://terminal.example/terminal/api/sessions", nil)
	rRefresh.Header.Set("X-Rexweb-Browser", "1")
	rRefresh.AddCookie(stale)
	rRefresh.SetBasicAuth("rexweb", "synthetic-test-password")
	wRefresh := httptest.NewRecorder()
	h.ServeHTTP(wRefresh, rRefresh)
	if wRefresh.Code != 200 || len(wRefresh.Result().Cookies()) != 1 || wRefresh.Result().Cookies()[0].Value == stale.Value {
		t.Fatalf("browser API poll with stale cookie did not mint a fresh session cookie: code=%d cookies=%v", wRefresh.Code, wRefresh.Result().Cookies())
	}
	for _, tc := range []struct {
		path, host, origin string
		status             int
	}{
		{"/terminal/static/app.js", "terminal.example", "", 200},
		{"/terminal/api/sessions", "terminal.example", "", 200},
		{"/terminal/api/terminal", "terminal.example", "https://terminal.example", 404}, // Authenticated, but no pane was requested.
		{"/terminal/api/terminal", "terminal.example", "", 403},
		{"/terminal/api/terminal", "terminal.example", "https://evil.example", 403},
		{"/terminal/api/sessions", "evil.example", "", 403},
		{"/api/sessions", "terminal.example", "", 404},
		{"/terminal/api/control", "terminal.example", "", 404},
	} {
		w := request(tc.path, tc.host, tc.origin, cookie, false)
		if w.Code != tc.status || w.Header().Get("WWW-Authenticate") != "" {
			t.Errorf("cookie-only %s at %s: got %d, want %d without a challenge", tc.path, tc.host, w.Code, tc.status)
		}
	}

	plain := webHandler(validOptions(), store, assets, "synthetic-test-password")
	r := httptest.NewRequest("GET", "https://localhost/", nil)
	r.SetBasicAuth("rexweb", "synthetic-test-password")
	w := httptest.NewRecorder()
	plain.ServeHTTP(w, r)
	localCookies := w.Result().Cookies()
	if w.Code != 200 || len(localCookies) != 1 {
		t.Fatal("direct TLS login did not bootstrap a session")
	}
	r = httptest.NewRequest("GET", "http://localhost/", nil)
	r.Header.Set("X-Forwarded-Proto", "https")
	r.AddCookie(localCookies[0])
	w = httptest.NewRecorder()
	plain.ServeHTTP(w, r)
	if w.Code != 401 {
		t.Fatal("plain HTTP accepted an HTTPS session cookie")
	}
	r.SetBasicAuth("rexweb", "synthetic-test-password")
	w = httptest.NewRecorder()
	plain.ServeHTTP(w, r)
	if w.Code != 200 || len(w.Result().Cookies()) != 0 {
		t.Fatal("plain HTTP changed Basic behavior or issued a cookie")
	}
}
