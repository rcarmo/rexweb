// rexweb is a foreground, single-account Linux terminal service.
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"rexweb/internal/workspace"
	"rexweb/web"
)

var version = "dev"
var commit = "unknown"

type options struct {
	mode, listen, rexListen, socket, shell, workdir, webdir, publicURL, passwordFile, cert, key, isolation string
	viewerPolicy                                                                                           string
	anonymous, insecure, uploads                                                                           bool
	basePath                                                                                               string
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "__sandbox" {
		if err := workspace.RunSandbox(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, "sandbox:", err)
			if len(os.Args) > 3 && os.Args[3] != "/dev/null" {
				if f := os.NewFile(3, "sandbox-status"); f != nil {
					fmt.Fprintln(f, err)
					f.Close()
				}
			}
			os.Exit(1)
		}
		return
	}
	var o options
	cache, _ := os.UserCacheDir()
	run := os.Getenv("XDG_RUNTIME_DIR")
	if run == "" {
		run = cache
	}
	showVersion := registerServiceFlags(flag.CommandLine, &o, run)
	flag.Usage = func() {
		printMainHelp(flag.CommandLine.Output(), flag.CommandLine)
	}
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "-h", "-help", "--help":
			if len(os.Args) == 2 {
				printMainHelp(os.Stdout, flag.CommandLine)
				return
			}
		case "help":
			if len(os.Args) == 2 {
				printMainHelp(os.Stdout, flag.CommandLine)
				return
			}
			if len(os.Args) == 3 && isClientSubcommand(os.Args[2]) {
				if err := runClientCommandTo(os.Stdout, []string{os.Args[2], "--help"}); err != nil {
					fmt.Fprintln(os.Stderr, "rexweb:", err)
					os.Exit(1)
				}
				return
			}
			fmt.Fprintf(os.Stderr, "rexweb: unknown help topic %q (run 'rexweb -h' for usage)\n", strings.Join(os.Args[2:], " "))
			os.Exit(1)
		default:
			if isClientSubcommand(os.Args[1]) {
				if err := runClientCommandTo(os.Stdout, os.Args[1:]); err != nil {
					fmt.Fprintln(os.Stderr, "rexweb:", err)
					os.Exit(1)
				}
				return
			}
		}
	}
	flag.Parse()
	if *showVersion {
		fmt.Printf("rexweb %s (%s; %s/%s)\n", version, commit, runtime.GOOS, runtime.GOARCH)
		return
	}
	if flag.NArg() != 0 {
		fmt.Fprintf(os.Stderr, "rexweb: unknown command %q (run 'rexweb -h' for usage)\n", flag.Arg(0))
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := runService(ctx, o); err != nil {
		log.Fatal(err)
	}
}

func registerServiceFlags(fs *flag.FlagSet, o *options, run string) *bool {
	fs.StringVar(&o.mode, "mode", "web", "listeners: web, rex, or both (local Rex socket always enabled)")
	fs.StringVar(&o.listen, "listen", "127.0.0.1:8080", "web IP:port")
	fs.StringVar(&o.rexListen, "rex-listen", "127.0.0.1:7297", "native Rex IP:port, enabled in rex/both mode")
	fs.StringVar(&o.socket, "session-socket", filepath.Join(run, "rexweb", "session.sock"), "absolute private local Rex Unix socket")
	fs.StringVar(&o.shell, "shell", "/bin/sh", "absolute shell executable")
	fs.StringVar(&o.workdir, "workspace", "", "private workspace; outside the account home unless -isolation host, which also accepts the home itself (default: temporary directory)")
	fs.StringVar(&o.isolation, "isolation", "sandbox", "sandbox (Linux namespaces) or host (explicit full account access)")
	fs.StringVar(&o.viewerPolicy, "viewer-policy", "trusted-url", "viewer URL policy: workspace, trusted-url, loopback-url, or any-url")
	fs.StringVar(&o.webdir, "web-dir", "", "optional development asset directory (default: embedded frontend)")
	fs.StringVar(&o.publicURL, "public-url", "", "comma-separated external web origins, required for non-loopback web listeners")
	fs.StringVar(&o.basePath, "base-path", "/", "web URL prefix, with leading and trailing slashes")
	fs.StringVar(&o.passwordFile, "password-file", "", "private file containing web HTTP Basic password (username: rexweb)")
	fs.StringVar(&o.cert, "tls-cert", "", "PEM TLS certificate(s) for TCP listeners, comma-separated for SNI")
	fs.StringVar(&o.key, "tls-key", "", "PEM TLS key(s) for TCP listeners, comma-separated matching -tls-cert")
	fs.BoolVar(&o.uploads, "uploads", false, "enable bounded file uploads (requires web password authentication)")
	fs.BoolVar(&o.anonymous, "allow-anonymous", false, "allow unauthenticated non-loopback native Rex access: FULL ACCOUNT ACCESS")
	fs.BoolVar(&o.insecure, "allow-insecure-http", false, "allow remote web password over HTTP (only behind a trusted TLS tunnel)")
	return fs.Bool("version", false, "print version and exit")
}

func printMainHelp(w io.Writer, serviceFlags *flag.FlagSet) {
	fmt.Fprint(w, `rexweb — browser and native Rex terminal workspace service and pane CLI

Usage:
  rexweb [service flags]              Start the rexweb workspace service
  rexweb <command> [command options]  Control viewer and file-browser panes
  rexweb help [command]               Show help for rexweb or a command

Commands (connect via $REX_SERVER or -S):
  view <path-or-url>   Open or update a file, directory, CAD model or URL in a viewer pane
  files [dir]          Open an interactive directory file browser (alias: tree)
  reload [block]       Reload an open viewer pane
  blocks               List panes in the active session
  vendor               Show offline vendored browser libraries (Three.js importmap)
  skill [show]         Print the agent skill reference Markdown

Run 'rexweb <command> -h' (for example, 'rexweb view -h') for command options and examples.

Service options:
`)
	prev := serviceFlags.Output()
	serviceFlags.SetOutput(w)
	serviceFlags.PrintDefaults()
	serviceFlags.SetOutput(prev)
}

func (o options) validate() error {
	if o.basePath != "" && !regexp.MustCompile(`^/(?:[A-Za-z0-9_-]+/)*$`).MatchString(o.basePath) {
		return errors.New("-base-path must be a URL prefix with leading and trailing slashes")
	}
	if runtime.GOOS != "linux" {
		return errors.New("this service requires Linux")
	}
	if o.mode != "web" && o.mode != "rex" && o.mode != "both" {
		return errors.New("-mode must be web, rex, or both")
	}
	if o.isolation != "sandbox" && o.isolation != "host" {
		return errors.New("-isolation must be sandbox or host")
	}
	if o.viewerPolicy != "" && !workspace.ValidViewerPolicy(o.viewerPolicy) {
		return errors.New("-viewer-policy must be workspace, trusted-url, loopback-url, or any-url")
	}
	if !filepath.IsAbs(o.shell) || !filepath.IsAbs(o.socket) {
		return errors.New("absolute -shell and -session-socket paths required")
	}
	if o.uploads && (o.passwordFile == "" || o.mode == "rex") {
		return errors.New("-uploads requires a web listener and -password-file")
	}
	tlsPairs, err := parseTLSPairs(o.cert, o.key)
	if err != nil {
		return err
	}
	if o.mode != "rex" {
		host, _, err := net.SplitHostPort(o.listen)
		if err != nil {
			return err
		}
		origins, err := parsePublicURLs(o.publicURL)
		if err != nil {
			return err
		}
		if !net.ParseIP(host).IsLoopback() {
			if o.passwordFile == "" || len(origins) == 0 {
				return errors.New("remote web requires -password-file and -public-url")
			}
			if len(tlsPairs) == 0 && !o.insecure {
				return errors.New("remote web requires TLS or explicit -allow-insecure-http behind a trusted TLS tunnel")
			}
		}
		if o.passwordFile != "" && len(tlsPairs) > 0 {
			for _, origin := range origins {
				if strings.HasPrefix(origin, "http://") {
					return errors.New("TLS listener requires HTTPS public URL")
				}
			}
		}
	}
	if o.mode != "web" {
		host, _, err := net.SplitHostPort(o.rexListen)
		if err != nil {
			return err
		}
		if !net.ParseIP(host).IsLoopback() && !o.anonymous {
			return errors.New("non-loopback Rex requires explicit -allow-anonymous; prefer SSH forwarding of the private Unix socket")
		}
	}
	return nil
}

func parsePublicURLs(raw string) (map[string]string, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	parts := strings.Split(raw, ",")
	origins := make(map[string]string, len(parts))
	for _, part := range parts {
		item := strings.TrimSpace(part)
		if item == "" {
			return nil, errors.New("-public-url must not contain empty comma-separated entries")
		}
		u, err := url.Parse(item)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
			return nil, errors.New("-public-url must be an HTTP(S) origin without path, credentials or query")
		}
		hostKey := strings.ToLower(u.Host)
		origin := strings.ToLower(u.Scheme) + "://" + hostKey
		if prev, exists := origins[hostKey]; exists && prev != origin {
			return nil, errors.New("-public-url cannot specify conflicting schemes for the same host")
		}
		origins[hostKey] = origin
	}
	return origins, nil
}

func parseTLSPairs(certSpec, keySpec string) ([][2]string, error) {
	hasCert := strings.TrimSpace(certSpec) != ""
	hasKey := strings.TrimSpace(keySpec) != ""
	if !hasCert && !hasKey {
		return nil, nil
	}
	if hasCert != hasKey {
		return nil, errors.New("-tls-cert and -tls-key must be supplied together")
	}
	certs := strings.Split(certSpec, ",")
	keys := strings.Split(keySpec, ",")
	if len(certs) != len(keys) {
		return nil, errors.New("-tls-cert and -tls-key must list the same number of files")
	}
	pairs := make([][2]string, 0, len(certs))
	for i := range certs {
		c := strings.TrimSpace(certs[i])
		k := strings.TrimSpace(keys[i])
		if c == "" || k == "" {
			return nil, errors.New("-tls-cert and -tls-key must not contain empty entries")
		}
		pairs = append(pairs, [2]string{c, k})
	}
	return pairs, nil
}

func loadTLSConfig(pairs [][2]string) (*tls.Config, error) {
	if len(pairs) == 0 {
		return nil, nil
	}
	certs := make([]tls.Certificate, 0, len(pairs))
	for _, pair := range pairs {
		cert, err := tls.LoadX509KeyPair(pair[0], pair[1])
		if err != nil {
			return nil, err
		}
		certs = append(certs, cert)
	}
	return &tls.Config{Certificates: certs}, nil
}

func readPassword(path string) (string, error) {
	if path == "" {
		return "", nil
	}
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 4096 {
		return "", errors.New("password file must be a private regular file (0600), at most 4096 bytes")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	password := strings.TrimRight(string(data), "\r\n")
	if len(password) < 16 {
		return "", errors.New("web password must have at least 16 characters")
	}
	return password, nil
}

func webHandler(o options, store *workspace.Store, assets fs.FS, password string) http.Handler {
	store.SetWebAssets(assets)
	basePath := o.basePath
	if basePath == "" {
		basePath = "/"
	}
	mux := http.NewServeMux()
	api := store.Handler()
	mux.Handle("GET /api/sessions", api)
	mux.Handle("GET /api/session", api)
	mux.Handle("GET /api/capabilities", api)
	mux.Handle("GET /api/directories", api)
	mux.Handle("POST /api/upload", requireOrigin(api))
	mux.Handle("GET /api/capture", api)
	mux.Handle("GET /api/metadata", api)
	mux.Handle("POST /api/action", requireOrigin(api))
	mux.Handle("GET /api/terminal", requireOrigin(api))
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		index, err := fs.ReadFile(assets, "index.html")
		if err != nil {
			http.Error(w, "frontend unavailable", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write(bytes.ReplaceAll(index, []byte("__REXWEB_BASE_PATH__"), []byte(basePath)))
	})
	mux.Handle("GET /", http.FileServer(http.FS(assets)))
	var handler http.Handler = mux
	if basePath != "/" {
		handler = http.StripPrefix(strings.TrimSuffix(basePath, "/"), mux)
	}
	origins, _ := parsePublicURLs(o.publicURL)
	auth := newWebAuth(password)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		expectedOrigin := "http://" + r.Host
		if r.TLS != nil {
			expectedOrigin = "https://" + r.Host
		}
		validHost := loopbackHost(r.Host)
		if len(origins) > 0 {
			expectedOrigin, validHost = origins[strings.ToLower(r.Host)]
		}
		if !validHost {
			http.Error(w, "unexpected Host", 403)
			return
		}
		if basePath != "/" && !strings.HasPrefix(r.URL.Path, basePath) {
			http.NotFound(w, r)
			return
		}
		subPath := r.URL.Path
		if basePath != "/" {
			subPath = strings.TrimPrefix(r.URL.Path, strings.TrimSuffix(basePath, "/"))
		}
		if strings.HasPrefix(subPath, "/viewer/") {
			r2 := r.Clone(r.Context())
			r2.URL.Path = subPath
			store.ServeViewerContent(w, r2)
			return
		}

		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		if origin := r.Header.Get("Origin"); origin != "" && !strings.EqualFold(origin, expectedOrigin) {
			http.Error(w, "same-origin request required", 403)
			return
		}
		// Use the configured external scheme behind a trusted TLS proxy.
		// Forwarded headers don't enable HTTPS cookie authentication.
		if password != "" && !auth.authorize(w, r, basePath, strings.HasPrefix(expectedOrigin, "https://")) {
			return
		}
		// The file server can also serve index.html directly.
		if r.URL.Path == basePath+"index.html" {
			r.URL.Path = basePath
		}
		handler.ServeHTTP(w, r)
	})
}

func nativeHandler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != "" {
			http.Error(w, "native Rex client required", 403)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func runService(ctx context.Context, o options) error {
	if err := o.validate(); err != nil {
		return err
	}
	password, err := readPassword(o.passwordFile)
	if err != nil {
		return err
	}
	tlsPairs, err := parseTLSPairs(o.cert, o.key)
	if err != nil {
		return err
	}
	tlsCfg, err := loadTLSConfig(tlsPairs)
	if err != nil {
		return err
	}
	dir, err := prepareSocketDir(o.socket)
	if err != nil {
		return err
	}
	lock, err := lockInstance(dir)
	if err != nil {
		return err
	}
	defer lock.Close()
	env, err := workspace.PrepareEnvironment(o.workdir, dir, o.isolation == "host")
	if err != nil {
		return err
	}
	if o.isolation == "host" {
		log.Print("WARNING: host isolation disabled; shells have full service-account file and network access")
	}
	store := workspace.New(o.shell, env)
	defer store.Close()
	store.SetNativeSocket(o.socket)
	if o.viewerPolicy != "" {
		if err := store.SetViewerPolicy(workspace.ViewerPolicy(o.viewerPolicy)); err != nil {
			return err
		}
	}
	wasm, err := fs.ReadFile(web.Assets(), "static/js/ghostty-vt.wasm")
	if err != nil {
		return err
	}
	if err := store.EnableVT(ctx, wasm); err != nil {
		return err
	}
	if o.uploads {
		if err := store.EnableUploads(); err != nil {
			return err
		}
	}
	if err := store.EnsureDefault(); err != nil {
		return fmt.Errorf("default shell: %w", err)
	}
	if err := removeStaleSocket(o.socket); err != nil {
		return err
	}
	native := nativeHandler(store.RexHandler())
	local, err := net.Listen("unix", o.socket)
	if err != nil {
		return err
	}
	defer local.Close()
	if err := os.Chmod(o.socket, 0600); err != nil {
		return err
	}
	type endpoint struct {
		listener net.Listener
		handler  http.Handler
		tls      bool
	}
	endpoints := []endpoint{{local, native, false}}
	defer func() {
		for _, e := range endpoints {
			e.listener.Close()
		}
	}()
	if o.mode != "rex" {
		assets := web.Assets()
		if o.webdir != "" {
			assets = os.DirFS(o.webdir)
		}
		if _, err := fs.Stat(assets, "index.html"); err != nil {
			return fmt.Errorf("frontend: %w", err)
		}
		l, err := net.Listen("tcp", o.listen)
		if err != nil {
			return err
		}
		endpoints = append(endpoints, endpoint{l, webHandler(o, store, assets, password), tlsCfg != nil})
		log.Printf("Web listener at %s", l.Addr())
	}
	if o.mode != "web" {
		l, err := net.Listen("tcp", o.rexListen)
		if err != nil {
			return err
		}
		endpoints = append(endpoints, endpoint{l, native, tlsCfg != nil})
		log.Printf("Rex listener at %s", l.Addr())
	}
	// net/http does not close hijacked WebSockets. Track them explicitly.
	var mu sync.Mutex
	connections := map[net.Conn]bool{}
	servers := make([]*http.Server, 0, len(endpoints))
	result := make(chan error, len(endpoints))
	for _, e := range endpoints {
		server := newHTTPServer(e.handler)
		if e.tls {
			server.TLSConfig = tlsCfg.Clone()
		}
		tracked := &trackedListener{Listener: e.listener, mu: &mu, connections: connections}
		servers = append(servers, server)
		go func() {
			var err error
			if e.tls {
				err = server.ServeTLS(tracked, "", "")
			} else {
				err = server.Serve(tracked)
			}
			result <- err
		}()
	}
	log.Printf("Ready: local Rex socket %s; workspace %s; isolation %s; instance %s", o.socket, env.Root(), o.isolation, store.InstanceID())
	select {
	case <-ctx.Done():
		err = nil
	case err = <-result:
		if errors.Is(err, http.ErrServerClosed) {
			err = nil
		}
	}
	log.Printf("Stopping rexweb instance %s; closing in-memory sessions", store.InstanceID())
	for _, s := range servers {
		s.Close()
	}
	mu.Lock()
	active := make([]net.Conn, 0, len(connections))
	for c := range connections {
		active = append(active, c)
	}
	mu.Unlock()
	for _, c := range active {
		c.Close()
	}
	return err
}

func newHTTPServer(handler http.Handler) *http.Server {
	return &http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second}
}
func loopbackHost(host string) bool {
	if name, _, err := net.SplitHostPort(host); err == nil {
		host = name
	}
	return host == "localhost" || net.ParseIP(strings.Trim(host, "[]")).IsLoopback()
}
func requireOrigin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin, err := url.Parse(r.Header.Get("Origin"))
		if err != nil || (origin.Scheme != "http" && origin.Scheme != "https") || origin.User != nil || origin.Path != "" || origin.RawQuery != "" || origin.Fragment != "" || !strings.EqualFold(origin.Host, r.Host) {
			http.Error(w, "same-origin request required", 403)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Close runs for both normal HTTP connections and hijacked WebSockets.
type trackedListener struct {
	net.Listener
	mu          *sync.Mutex
	connections map[net.Conn]bool
}
type trackedConn struct {
	net.Conn
	owner *trackedListener
}

func (l *trackedListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	t := &trackedConn{c, l}
	l.mu.Lock()
	l.connections[t] = true
	l.mu.Unlock()
	return t, nil
}
func (c *trackedConn) Close() error {
	err := c.Conn.Close()
	c.owner.mu.Lock()
	delete(c.owner.connections, c)
	c.owner.mu.Unlock()
	return err
}
