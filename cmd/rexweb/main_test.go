package main

import (
	"bytes"
	"flag"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"rexweb/internal/workspace"
	"strings"
	"testing"
	"testing/fstest"
)

func validOptions() options {
	return options{mode: "both", listen: "127.0.0.1:8080", rexListen: "127.0.0.1:7297", socket: "/tmp/private/session.sock", shell: "/bin/sh", isolation: "sandbox"}
}
func TestListenerPolicy(t *testing.T) {
	for _, test := range []struct {
		name   string
		change func(*options)
		valid  bool
	}{
		{"local", func(*options) {}, true},
		{"invalid mode", func(o *options) { o.mode = "wrong" }, false},
		{"invalid isolation", func(o *options) { o.isolation = "none" }, false},
		{"URL prefix", func(o *options) { o.basePath = "/terminal/" }, true},
		{"unsafe URL prefix", func(o *options) { o.basePath = "/../" }, false},
		{"unterminated URL prefix", func(o *options) { o.basePath = "/terminal" }, false},
		{"relative socket", func(o *options) { o.socket = "sock" }, false},
		{"remote web unguarded", func(o *options) { o.listen = ":8080" }, false},
		{"remote web HTTP", func(o *options) { o.listen = ":8080"; o.passwordFile = "/secret"; o.publicURL = "http://host:8080" }, false},
		{"remote web TLS", func(o *options) {
			o.listen = ":8080"
			o.passwordFile = "/secret"
			o.publicURL = "https://host:8080"
			o.cert = "cert"
			o.key = "key"
		}, true},
		{"remote web multi-host TLS", func(o *options) {
			o.listen = ":8080"
			o.passwordFile = "/secret"
			o.publicURL = "https://host:8080,https://host.tailnet.ts.net:8080,https://100.64.0.1:8080,https://[fd7a:115c:a1e0::1]:8080"
			o.cert = "cert1,cert2"
			o.key = "key1,key2"
		}, true},
		{"remote web multi-host mixed HTTP under TLS", func(o *options) {
			o.listen = ":8080"
			o.passwordFile = "/secret"
			o.publicURL = "https://host:8080,http://100.64.0.1:8080"
			o.cert = "cert"
			o.key = "key"
		}, false},
		{"empty public URL entry", func(o *options) { o.publicURL = "https://host:8080," }, false},
		{"conflicting public URL scheme", func(o *options) { o.publicURL = "https://host:8080,http://host:8080" }, false},
		{"mismatched TLS pair count", func(o *options) { o.cert = "c1,c2"; o.key = "k1" }, false},
		{"remote native denied", func(o *options) { o.rexListen = ":7297" }, false},
		{"remote native explicit", func(o *options) { o.rexListen = ":7297"; o.anonymous = true }, true},
		{"invalid public URL", func(o *options) { o.publicURL = "https://host/path" }, false},
		{"TLS pair", func(o *options) { o.key = "key" }, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			o := validOptions()
			test.change(&o)
			err := o.validate()
			if (err == nil) != test.valid {
				t.Fatalf("valid=%v err=%v", test.valid, err)
			}
		})
	}
}

func TestWebPrefix(t *testing.T) {
	store := workspace.New("/bin/sh", workspace.Sandbox{})
	defer store.Close()
	o := validOptions()
	o.basePath = "/terminal/"
	o.publicURL = "https://terminal.example"
	assets := fstest.MapFS{
		"index.html":             {Data: []byte(`<base href="__REXWEB_BASE_PATH__"><script src="static/js/workspace.js"></script>`)},
		"static/js/workspace.js": {Data: []byte("asset")},
	}
	h := webHandler(o, store, assets, "")
	for _, test := range []struct {
		path    string
		status  int
		content string
	}{
		{"/terminal/", 200, `<base href="/terminal/">`},
		{"/terminal/index.html", 200, `<base href="/terminal/">`},
		{"/terminal/static/js/workspace.js", 200, "asset"},
		{"/terminal/api/sessions", 200, `"sessions"`},
		{"/api/sessions", 404, ""},
		{"/terminal-extra/api/sessions", 404, ""},
	} {
		r := httptest.NewRequest("GET", test.path, nil)
		r.Host = "terminal.example"
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != test.status || !strings.Contains(w.Body.String(), test.content) {
			t.Errorf("%s: status=%d body=%s", test.path, w.Code, w.Body.String())
		}
	}
	r := httptest.NewRequest("POST", "/terminal/api/action", strings.NewReader(`{"op":"new-session"}`))
	r.Host = "terminal.example"
	r.Header.Set("Origin", "https://evil.example")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatal("prefix bypassed Origin check")
	}
	protected := webHandler(o, store, assets, "synthetic-test-password")
	for _, test := range []struct {
		path, host, origin, password string
		status                       int
	}{
		{"/terminal/", "terminal.example", "", "", 401},
		{"/terminal/static/js/workspace.js", "terminal.example", "", "", 401},
		{"/terminal/api/terminal", "terminal.example", "https://terminal.example", "", 401},
		{"/terminal/api/sessions", "evil.example", "", "synthetic-test-password", 403},
		{"/terminal/api/terminal", "terminal.example", "https://evil.example", "synthetic-test-password", 403},
		{"/terminal/api/sessions", "terminal.example", "https://terminal.example", "synthetic-test-password", 200},
	} {
		r := httptest.NewRequest("GET", test.path, nil)
		r.Host = test.host
		r.Header.Set("Origin", test.origin)
		r.SetBasicAuth("rexweb", test.password)
		w := httptest.NewRecorder()
		protected.ServeHTTP(w, r)
		if w.Code != test.status {
			t.Errorf("prefixed boundary %s: got %d, want %d", test.path, w.Code, test.status)
		}
	}
	root := webHandler(validOptions(), store, assets, "")
	r = httptest.NewRequest("GET", "/", nil)
	r.Host = "localhost"
	w = httptest.NewRecorder()
	root.ServeHTTP(w, r)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `<base href="/">`) {
		t.Fatal("default root prefix did not replace the HTML placeholder")
	}
}
func TestUploadRequiresWebAuthentication(t *testing.T) {
	o := validOptions()
	o.uploads = true
	if err := o.validate(); err == nil {
		t.Fatal("anonymous upload configuration accepted")
	}
	o.passwordFile = "/private/password"
	if err := o.validate(); err != nil {
		t.Fatal(err)
	}
	o.mode = "rex"
	if err := o.validate(); err == nil {
		t.Fatal("native-only uploads accepted")
	}
}

func TestWebBoundary(t *testing.T) {
	store := workspace.New("/bin/sh", workspace.Sandbox{})
	defer store.Close()
	o := validOptions()
	o.publicURL = "https://terminal.example"
	h := webHandler(o, store, fstest.MapFS{"index.html": {Data: []byte("embedded")}}, "a-long-private-password")
	for _, test := range []struct {
		path, host, origin, password string
		status                       int
	}{
		{"/", "evil.example", "", "a-long-private-password", 403},
		{"/", "terminal.example", "", "", 401},
		{"/", "terminal.example", "", "wrong", 401},
		{"/", "terminal.example", "", "a-long-private-password", 200},
		{"/api/sessions", "terminal.example", "", "a-long-private-password", 200},
		{"/api/terminal", "terminal.example", "http://terminal.example", "a-long-private-password", 403},
		{"/api/terminal", "terminal.example", "https://evil.example", "a-long-private-password", 403},
		{"/api/terminal", "terminal.example", "", "a-long-private-password", 403},
		{"/api/control", "terminal.example", "", "a-long-private-password", 404},
	} {
		r := httptest.NewRequest("GET", test.path, nil)
		r.Host = test.host
		if test.origin != "" {
			r.Header.Set("Origin", test.origin)
		}
		if test.password != "" {
			r.SetBasicAuth("rexweb", test.password)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != test.status {
			t.Errorf("%+v: status=%d body=%s", test, w.Code, w.Body.String())
		}
	}
}
func TestNativeRejectsBrowser(t *testing.T) {
	h := nativeHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	for _, origin := range []string{"", "http://localhost"} {
		r := httptest.NewRequest("GET", "/api/control", nil)
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		want := 204
		if origin != "" {
			want = 403
		}
		if w.Code != want {
			t.Fatal(w.Code)
		}
	}
}
func TestPasswordFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "password")
	os.WriteFile(path, []byte("0123456789abcdef\n"), 0600)
	if password, err := readPassword(path); err != nil || password != "0123456789abcdef" {
		t.Fatal(password, err)
	}
	os.Chmod(path, 0644)
	if _, err := readPassword(path); err == nil {
		t.Fatal("public password accepted")
	}
	os.Chmod(path, 0600)
	os.WriteFile(path, []byte("short"), 0600)
	if _, err := readPassword(path); err == nil {
		t.Fatal("short password accepted")
	}
}

func TestMultiHostWebBoundary(t *testing.T) {
	store := workspace.New("/bin/sh", workspace.Sandbox{})
	defer store.Close()
	o := validOptions()
	o.publicURL = "https://cix-acpi:8080, https://cix-acpi.tailnet.ts.net:8080, https://100.76.49.71:8080, https://[fd7a:115c:a1e0::7e3b:3148]:8080"
	h := webHandler(o, store, fstest.MapFS{"index.html": {Data: []byte("embedded")}}, "a-long-private-password")
	for _, tc := range []struct {
		path, host, origin string
		status             int
	}{
		{"/api/sessions", "cix-acpi:8080", "https://cix-acpi:8080", 200},
		{"/api/sessions", "cix-acpi.tailnet.ts.net:8080", "https://cix-acpi.tailnet.ts.net:8080", 200},
		{"/api/sessions", "100.76.49.71:8080", "https://100.76.49.71:8080", 200},
		{"/api/sessions", "[fd7a:115c:a1e0::7e3b:3148]:8080", "https://[fd7a:115c:a1e0::7e3b:3148]:8080", 200},
		// Cross-host Origin between two allowlisted hosts is still rejected.
		{"/api/sessions", "cix-acpi:8080", "https://100.76.49.71:8080", 403},
		{"/api/sessions", "unlisted.example:8080", "https://unlisted.example:8080", 403},
	} {
		r := httptest.NewRequest("GET", tc.path, nil)
		r.Host = tc.host
		if tc.origin != "" {
			r.Header.Set("Origin", tc.origin)
		}
		r.SetBasicAuth("rexweb", "a-long-private-password")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Errorf("%+v: got %d, want %d (%s)", tc, w.Code, tc.status, w.Body.String())
		}
	}
}

func TestCLIDiscoveryAndSubcommandHelp(t *testing.T) {
	var o options
	fs := flag.NewFlagSet("rexweb", flag.ContinueOnError)
	registerServiceFlags(fs, &o, "/run/user/1000")
	var mainBuf bytes.Buffer
	printMainHelp(&mainBuf, fs)
	mainOut := mainBuf.String()
	for _, want := range []string{
		"Commands (connect via $REX_SERVER or -S):",
		"view <path-or-url>",
		"files [dir]",
		"reload [block]",
		"blocks",
		"vendor",
		"skill [show]",
		"Service options:",
		"-public-url",
		"-isolation",
	} {
		if !strings.Contains(mainOut, want) {
			t.Fatalf("main help missing %q:\n%s", want, mainOut)
		}
	}

	for _, tc := range []struct {
		args  []string
		wants []string
	}{
		{
			[]string{"view", "-h"},
			[]string{"rexweb view <path-or-url>", "--split", "--ratio", "--tab", "--reuse", "--tree", "--target", "--filter", "--depth", "Examples:"},
		},
		{
			[]string{"files", "--help"},
			[]string{"rexweb files [dir]", "--target", "--filter", "--depth", "default: 28", "Examples:"},
		},
		{
			[]string{"tree", "-h"},
			[]string{"rexweb files [dir]"},
		},
		{
			[]string{"reload", "-h"},
			[]string{"rexweb reload [block-id]", "-b <block-id>"},
		},
		{
			[]string{"blocks", "--help"},
			[]string{"rexweb blocks [options]", "--json"},
		},
		{
			[]string{"vendor", "-h"},
			[]string{"rexweb vendor [--json]", "./_vendor/three/"},
		},
		{
			[]string{"skill", "-h"},
			[]string{"rexweb skill [show]"},
		},
	} {
		var buf bytes.Buffer
		if err := runClientCommandTo(&buf, tc.args); err != nil {
			t.Fatalf("%v returned error: %v", tc.args, err)
		}
		got := buf.String()
		for _, want := range tc.wants {
			if !strings.Contains(got, want) {
				t.Fatalf("%v help missing %q:\n%s", tc.args, want, got)
			}
		}
	}
}
