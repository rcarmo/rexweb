package workspace

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"unicode"

	"golang.org/x/sys/unix"
)

const (
	rexViewerCreator = "io.github.rcarmo.rexweb.viewer"
	rexViewerFlavor  = "io.github.rcarmo.rexweb.viewer.view"
)

// ViewerPolicy controls which URL targets viewer blocks accept.
type ViewerPolicy string

const (
	ViewerPolicyWorkspace   ViewerPolicy = "workspace"
	ViewerPolicyTrustedURL  ViewerPolicy = "trusted-url"
	ViewerPolicyLoopbackURL ViewerPolicy = "loopback-url"
	ViewerPolicyAnyURL      ViewerPolicy = "any-url"
)

func ValidViewerPolicy(value string) bool {
	switch ViewerPolicy(value) {
	case ViewerPolicyWorkspace, ViewerPolicyTrustedURL, ViewerPolicyLoopbackURL, ViewerPolicyAnyURL:
		return true
	}
	return false
}

type viewerOptions struct {
	Path        string `json:"path"`
	URL         string `json:"url"`
	Title       string `json:"title"`
	Watch       *bool  `json:"watch"`
	Tree        *bool  `json:"tree"`
	TargetBlock string `json:"target_block"`
	Filter      string `json:"filter"`
	Depth       *int   `json:"depth"`
}

type browserViewerMetadata struct {
	Generation  uint64 `json:"generation"`
	Kind        string `json:"kind"`
	SourceKind  string `json:"source_kind"`
	Title       string `json:"title"`
	Path        string `json:"path,omitempty"`
	EntryPath   string `json:"entry_path,omitempty"`
	URL         string `json:"url,omitempty"`
	Src         string `json:"src"`
	Mime        string `json:"mime"`
	Size        int64  `json:"size,omitempty"`
	Status      string `json:"status"`
	Error       string `json:"error,omitempty"`
	TargetBlock string `json:"target_block,omitempty"`
	Filter      string `json:"filter,omitempty"`
	Depth       int    `json:"depth,omitempty"`
}

type viewerBlock struct {
	id        string
	sessionID string
	token     string
	store     *Store

	label string // Protected by Store.mu.
	owner string // Protected by Store.mu.
	// external roots a host-mode file outside the workspace at its own directory.
	// Written under Store.mu and v.mu; nil for workspace files and URLs.
	external *uploadRoot

	mu          sync.Mutex
	closed      bool
	generation  uint64
	sourceKind  string
	kind        string
	reqPath     string
	entryPath   string
	targetURL   string
	mime        string
	title       string
	size        int64
	modNano     int64
	watch       bool
	treeMode    bool
	targetBlock string
	filter      string
	depth       int
	status      string
	errMsg      string
}

func newViewerToken() string {
	var raw [16]byte
	_, _ = rand.Read(raw[:])
	return base64.RawURLEncoding.EncodeToString(raw[:])
}

func (s *Store) SetViewerPolicy(policy ViewerPolicy) error {
	if !ValidViewerPolicy(string(policy)) {
		return fmt.Errorf("invalid viewer policy %q", policy)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.viewerPolicy = policy
	return nil
}

func (s *Store) SetWebAssets(assets fs.FS) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.webAssets = assets
}

func (s *Store) ensureViewerRootLocked() (*uploadRoot, error) {
	if s.viewerRoot != nil {
		return s.viewerRoot, nil
	}
	if s.sandbox.Root() == "" {
		return nil, nil
	}
	root, err := openUploadRoot(s.sandbox.Root())
	if err != nil {
		return nil, err
	}
	s.viewerRoot = root
	return root, nil
}

func (s *Store) newViewerBlockLocked(sessionID, customLabel string, opts viewerOptions, sandboxCaller bool) (*viewerBlock, error) {
	if s.totalBlocksLocked() >= maxPanes {
		return nil, &apiError{http.StatusConflict, "pane limit reached"}
	}
	if _, err := s.ensureViewerRootLocked(); err != nil {
		return nil, err
	}
	watch := true
	if opts.Watch != nil {
		watch = *opts.Watch
	}
	if opts.Path == "" && opts.URL == "" {
		opts.Path = "."
	}
	v := &viewerBlock{
		id:        newID("block"),
		sessionID: sessionID,
		token:     newViewerToken(),
		store:     s,
		watch:     watch,
	}
	if err := v.configure(opts, sandboxCaller, s.viewerPolicyLocked(), s.viewerRoot); err != nil {
		return nil, err
	}
	if trimmed := strings.TrimSpace(customLabel); trimmed != "" {
		v.label = cleanBlockLabel(trimmed)
	} else {
		v.label = cleanBlockLabel(v.title)
	}
	if s.viewerByToken == nil {
		s.viewerByToken = make(map[string]*viewerBlock)
	}
	s.viewerByToken[v.token] = v
	return v, nil
}

func cleanBlockLabel(value string) string {
	cleaned := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, strings.TrimSpace(value))
	runes := []rune(cleaned)
	if len(runes) > 128 {
		runes = runes[:128]
	}
	if len(runes) == 0 {
		return "Viewer"
	}
	return string(runes)
}

func (s *Store) viewerPolicyLocked() ViewerPolicy {
	if s.viewerPolicy == "" {
		return ViewerPolicyTrustedURL
	}
	return s.viewerPolicy
}

func (v *viewerBlock) close() {
	v.mu.Lock()
	v.closed = true
	v.setExternalRootLocked(nil)
	v.mu.Unlock()
	if v.store != nil && v.token != "" {
		delete(v.store.viewerByToken, v.token)
	}
}

func (v *viewerBlock) setExternalRootLocked(root *uploadRoot) {
	if v.external != nil && v.external != root {
		v.external.close()
	}
	v.external = root
}

// openExternalViewerRoot resolves a host-mode absolute path outside the workspace.
// The viewer is rooted at the file's directory (or the directory itself), so
// relative assets beside or below it load and nothing above it is served.
func openExternalViewerRoot(abs string) (*uploadRoot, string, error) {
	resolved, err := filepath.EvalSymlinks(filepath.Clean(abs))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, "", missing("viewer path")
		}
		return nil, "", &apiError{http.StatusForbidden, "viewer path is not accessible"}
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return nil, "", &apiError{http.StatusForbidden, "viewer path is not accessible"}
	}
	dir, rel := resolved, "."
	if !info.IsDir() {
		dir, rel = filepath.Dir(resolved), filepath.Base(resolved)
	}
	root, err := openUploadRoot(dir)
	if err != nil {
		return nil, "", &apiError{http.StatusForbidden, "viewer path is not accessible"}
	}
	return root, rel, nil
}

func (v *viewerBlock) configure(opts viewerOptions, sandboxCaller bool, policy ViewerPolicy, root *uploadRoot) error {
	hasPath := strings.TrimSpace(opts.Path) != ""
	hasURL := strings.TrimSpace(opts.URL) != ""
	if hasPath && hasURL {
		return invalid("viewer target (specify path or url, not both)")
	}
	if !hasPath && !hasURL {
		return invalid("viewer target (path or url required)")
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if opts.Watch != nil {
		v.watch = *opts.Watch
	}
	if opts.Tree != nil {
		v.treeMode = *opts.Tree
	} else {
		v.treeMode = false
	}
	v.targetBlock = clampControlString(opts.TargetBlock, 128)
	v.filter = clampControlString(opts.Filter, 256)
	if opts.Depth != nil {
		v.depth = max(0, min(6, *opts.Depth))
	} else {
		v.depth = 0
	}
	if hasURL {
		parsed, err := validateViewerURL(strings.TrimSpace(opts.URL), sandboxCaller, policy)
		if err != nil {
			return err
		}
		v.setExternalRootLocked(nil)
		v.sourceKind = "url"
		v.kind = "url"
		v.reqPath = ""
		v.entryPath = ""
		v.targetURL = parsed.String()
		v.mime = "text/html"
		v.size = 0
		v.modNano = 0
		v.status = "ready"
		v.errMsg = ""
		if strings.TrimSpace(opts.Title) != "" {
			v.title = cleanBlockLabel(opts.Title)
		} else {
			v.title = cleanBlockLabel(parsed.Host + parsed.Path)
		}
		v.generation++
		return nil
	}

	workspaceRoot := v.store.sandbox.Root()
	relPath, err := cleanWorkspaceRelPath(opts.Path, workspaceRoot)
	var external *uploadRoot
	if err != nil {
		target := strings.TrimSpace(opts.Path)
		if !v.store.sandbox.Host() || !filepath.IsAbs(target) {
			if workspaceRoot != "" {
				return &apiError{http.StatusForbidden, "path must stay inside the workspace " + workspaceRoot + " (copy the file there, or run rexweb with -isolation host)"}
			}
			return err
		}
		// Host-mode shells can already read any file the account can, so the
		// viewer may open it too, confined to the file's own directory.
		if external, relPath, err = openExternalViewerRoot(target); err != nil {
			return err
		}
	}
	v.setExternalRootLocked(external)
	if external != nil {
		root = external
	}
	v.sourceKind = "file"
	v.targetURL = ""
	v.reqPath = relPath
	if strings.TrimSpace(opts.Title) != "" {
		v.title = cleanBlockLabel(opts.Title)
	} else if relPath == "." && external == nil {
		v.title = "Workspace"
	} else if relPath == "." {
		v.title = cleanBlockLabel(filepath.Base(external.path))
	} else {
		v.title = cleanBlockLabel(path.Base(relPath))
	}
	v.inspectFileLocked(root)
	v.generation++
	return nil
}

func validateViewerURL(raw string, sandboxCaller bool, policy ViewerPolicy) (*url.URL, error) {
	if strings.ContainsFunc(raw, unicode.IsControl) || len(raw) > 4096 {
		return nil, invalid("viewer URL")
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return nil, invalid("viewer URL (http or https origin required without credentials)")
	}
	switch policy {
	case ViewerPolicyWorkspace:
		return nil, &apiError{http.StatusForbidden, "URL targets are disabled by -viewer-policy=workspace"}
	case ViewerPolicyTrustedURL:
		if sandboxCaller {
			return nil, &apiError{http.StatusForbidden, "sandboxed shells cannot open external URLs under -viewer-policy=trusted-url"}
		}
	case ViewerPolicyLoopbackURL:
		if sandboxCaller && !isLoopbackURLHost(u.Host) {
			return nil, &apiError{http.StatusForbidden, "sandboxed shells may only open loopback URLs under -viewer-policy=loopback-url"}
		}
	case ViewerPolicyAnyURL:
	default:
		return nil, &apiError{http.StatusForbidden, "viewer URL rejected by policy"}
	}
	return u, nil
}

func isLoopbackURLHost(hostport string) bool {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

func cleanWorkspaceRelPath(raw, workspaceRoot string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) || strings.ContainsFunc(trimmed, unicode.IsControl) {
		return "", invalid("workspace path")
	}
	if filepath.IsAbs(trimmed) {
		if workspaceRoot == "" {
			return "", invalid("workspace path")
		}
		cleanAbs := filepath.Clean(trimmed)
		cleanRoot := filepath.Clean(workspaceRoot)
		if cleanAbs == cleanRoot {
			return ".", nil
		}
		prefix := cleanRoot + string(filepath.Separator)
		if !strings.HasPrefix(cleanAbs, prefix) {
			return "", &apiError{http.StatusForbidden, "path must stay inside the workspace"}
		}
		trimmed = strings.TrimPrefix(cleanAbs, prefix)
	}
	cleaned := path.Clean(filepath.ToSlash(trimmed))
	if cleaned == "." {
		return ".", nil
	}
	cleaned = strings.TrimPrefix(cleaned, "./")
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", &apiError{http.StatusForbidden, "path must stay inside the workspace"}
	}
	return cleaned, nil
}

func (v *viewerBlock) inspectFileLocked(root *uploadRoot) (changed bool) {
	if v.external != nil {
		root = v.external
	}
	if root == nil {
		v.entryPath = v.reqPath
		v.kind = "error"
		v.mime = "text/plain; charset=utf-8"
		v.status = "error"
		v.errMsg = "workspace root unavailable"
		return false
	}
	f, info, err := openWorkspacePath(root, v.reqPath)
	if err != nil {
		prevStatus := v.status
		v.entryPath = v.reqPath
		v.size = 0
		v.modNano = 0
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT) {
			v.status = "missing"
			v.errMsg = fmt.Sprintf("%s does not exist yet", v.reqPath)
		} else {
			v.status = "error"
			v.errMsg = "path cannot be opened inside workspace"
		}
		v.mime, v.kind = classifyViewerExtension(v.reqPath, nil)
		return prevStatus != v.status
	}
	defer f.Close()

	if info.IsDir() {
		if !v.treeMode {
			indexRel := "index.html"
			if v.reqPath != "." {
				indexRel = v.reqPath + "/index.html"
			}
			if idxFile, idxInfo, idxErr := openWorkspacePath(root, indexRel); idxErr == nil {
				idxFile.Close()
				if idxInfo.Mode().IsRegular() {
					nano := idxInfo.ModTime().UnixNano()
					size := idxInfo.Size()
					wasChanged := v.status != "ready" || v.entryPath != indexRel || v.size != size || v.modNano != nano
					v.entryPath = indexRel
					v.kind = "html"
					v.mime = "text/html; charset=utf-8"
					v.size = size
					v.modNano = nano
					v.status = "ready"
					v.errMsg = ""
					return wasChanged
				}
			}
		}
		nano := info.ModTime().UnixNano()
		wasChanged := v.status != "ready" || v.kind != "directory" || v.entryPath != v.reqPath || v.modNano != nano
		v.entryPath = v.reqPath
		v.kind = "directory"
		v.mime = "text/html; charset=utf-8"
		v.size = 0
		v.modNano = nano
		v.status = "ready"
		v.errMsg = ""
		return wasChanged
	}

	if !info.Mode().IsRegular() {
		v.entryPath = v.reqPath
		v.kind = "error"
		v.mime = "text/plain; charset=utf-8"
		v.status = "error"
		v.errMsg = "only regular files and directories can be viewed"
		return false
	}

	var sniff [512]byte
	n, _ := io.ReadFull(f, sniff[:])
	mimeType, kind := classifyViewerExtension(v.reqPath, sniff[:n])
	nano := info.ModTime().UnixNano()
	size := info.Size()
	wasChanged := v.status != "ready" || v.entryPath != v.reqPath || v.size != size || v.modNano != nano || v.mime != mimeType
	v.entryPath = v.reqPath
	v.mime = mimeType
	v.kind = kind
	v.size = size
	v.modNano = nano
	v.status = "ready"
	v.errMsg = ""
	return wasChanged
}

func (v *viewerBlock) metadataSummary(root *uploadRoot) *browserViewerMetadata {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.watch && v.sourceKind == "file" && !v.closed {
		if v.inspectFileLocked(root) {
			v.generation++
		}
	}
	src := v.targetURL
	if v.sourceKind == "file" {
		if v.kind == "directory" {
			if v.entryPath == "." {
				src = "viewer/" + v.token + "/"
			} else {
				src = "viewer/" + v.token + "/" + escapeRelURLPath(v.entryPath) + "/"
			}
		} else {
			src = "viewer/" + v.token + "/" + escapeRelURLPath(v.entryPath)
		}
	}
	reportPath := v.reqPath
	if v.sourceKind == "file" && v.external != nil {
		if v.reqPath == "." || v.reqPath == "" {
			reportPath = v.external.path
		} else {
			reportPath = filepath.Join(v.external.path, filepath.FromSlash(v.reqPath))
		}
	}
	return &browserViewerMetadata{
		Generation:  v.generation,
		Kind:        v.kind,
		SourceKind:  v.sourceKind,
		Title:       v.title,
		Path:        reportPath,
		EntryPath:   v.entryPath,
		URL:         v.targetURL,
		Src:         src,
		Mime:        v.mime,
		Size:        v.size,
		Status:      v.status,
		Error:       v.errMsg,
		TargetBlock: v.targetBlock,
		Filter:      v.filter,
		Depth:       v.depth,
	}
}

func escapeRelURLPath(rel string) string {
	if rel == "" || rel == "." {
		return ""
	}
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		parts[i] = url.PathEscape(part)
	}
	return strings.Join(parts, "/")
}

func classifyViewerExtension(relPath string, sniff []byte) (mimeType, kind string) {
	ext := strings.ToLower(path.Ext(relPath))
	switch ext {
	case ".html", ".htm":
		return "text/html; charset=utf-8", "html"
	case ".xhtml":
		return "application/xhtml+xml; charset=utf-8", "html"
	case ".svg":
		return "image/svg+xml", "image"
	case ".png":
		return "image/png", "image"
	case ".jpg", ".jpeg":
		return "image/jpeg", "image"
	case ".gif":
		return "image/gif", "image"
	case ".webp":
		return "image/webp", "image"
	case ".avif":
		return "image/avif", "image"
	case ".bmp":
		return "image/bmp", "image"
	case ".ico":
		return "image/x-icon", "image"
	case ".pdf":
		return "application/pdf", "pdf"
	case ".stl":
		return "model/stl", "stl"
	case ".step", ".stp", ".p21":
		return "model/step", "step"
	case ".iges", ".igs":
		return "model/iges", "step"
	case ".obj":
		return "model/obj", "binary"
	case ".ply":
		return "application/octet-stream", "binary"
	case ".glb":
		return "model/gltf-binary", "binary"
	case ".gltf":
		return "model/gltf+json", "text"
	case ".mp4", ".m4v":
		return "video/mp4", "video"
	case ".webm":
		return "video/webm", "video"
	case ".ogv":
		return "video/ogg", "video"
	case ".mov":
		return "video/quicktime", "video"
	case ".mp3":
		return "audio/mpeg", "audio"
	case ".wav":
		return "audio/wav", "audio"
	case ".ogg", ".oga":
		return "audio/ogg", "audio"
	case ".flac":
		return "audio/flac", "audio"
	case ".m4a", ".aac":
		return "audio/mp4", "audio"
	case ".css":
		return "text/css; charset=utf-8", "text"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8", "text"
	case ".json", ".map":
		return "application/json; charset=utf-8", "text"
	case ".wasm":
		return "application/wasm", "binary"
	case ".woff2":
		return "font/woff2", "binary"
	case ".woff":
		return "font/woff", "binary"
	case ".ttf":
		return "font/ttf", "binary"
	case ".otf":
		return "font/otf", "binary"
	case ".xml":
		return "application/xml; charset=utf-8", "text"
	case ".md", ".markdown", ".mdown", ".mkd":
		return "text/markdown; charset=utf-8", "markdown"
	case ".txt", ".log", ".csv", ".tsv", ".yaml", ".yml", ".toml", ".sh", ".bash", ".zsh", ".py", ".go", ".ts", ".tsx", ".jsx", ".rs", ".c", ".h", ".cc", ".cpp", ".hpp", ".java", ".kt", ".swift", ".rb", ".php", ".lua", ".zig", ".sql", ".graphql", ".proto", ".mk", ".dockerfile":
		return "text/plain; charset=utf-8", "text"
	}
	baseLower := strings.ToLower(path.Base(relPath))
	switch baseLower {
	case "makefile", "dockerfile", "containerfile", "justfile":
		return "text/plain; charset=utf-8", "text"
	}
	if len(sniff) > 0 {
		if bytes.HasPrefix(bytes.TrimLeft(sniff, " \t\r\n"), []byte("ISO-10303-21;")) {
			return "model/step", "step"
		}
		detected := http.DetectContentType(sniff)
		switch {
		case strings.HasPrefix(detected, "text/html"):
			return detected, "html"
		case strings.HasPrefix(detected, "application/pdf"):
			return "application/pdf", "pdf"
		case strings.HasPrefix(detected, "image/"):
			return detected, "image"
		case strings.HasPrefix(detected, "video/"):
			return detected, "video"
		case strings.HasPrefix(detected, "audio/"):
			return detected, "audio"
		case strings.HasPrefix(detected, "text/"):
			return detected, "text"
		default:
			return detected, "binary"
		}
	}
	return "application/octet-stream", "binary"
}

// openWorkspacePath opens relPath beneath root without following any symlink.
func openWorkspacePath(root *uploadRoot, relPath string) (*os.File, os.FileInfo, error) {
	dirFD, err := root.duplicate()
	if err != nil {
		return nil, nil, err
	}
	defer unix.Close(dirFD)

	if relPath == "" || relPath == "." {
		freshFD, err := unix.Openat(dirFD, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
		if err != nil {
			return nil, nil, err
		}
		f := os.NewFile(uintptr(freshFD), ".")
		info, statErr := f.Stat()
		if statErr != nil {
			f.Close()
			return nil, nil, statErr
		}
		return f, info, nil
	}

	fd, err := unix.Openat2(dirFD, relPath, &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_CLOEXEC,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS,
	})
	if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EINVAL) {
		fd, err = openBeneathFallback(dirFD, relPath)
	}
	if err != nil {
		return nil, nil, err
	}
	f := os.NewFile(uintptr(fd), relPath)
	info, statErr := f.Stat()
	if statErr != nil {
		f.Close()
		return nil, nil, statErr
	}
	return f, info, nil
}

func openBeneathFallback(rootFD int, relPath string) (int, error) {
	parts := strings.Split(relPath, "/")
	curFD, err := unix.FcntlInt(uintptr(rootFD), unix.F_DUPFD_CLOEXEC, 3)
	if err != nil {
		return -1, err
	}
	for i, part := range parts {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			unix.Close(curFD)
			return -1, unix.EXDEV
		}
		flags := unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_CLOEXEC
		if i < len(parts)-1 {
			flags |= unix.O_DIRECTORY
		}
		nextFD, openErr := unix.Openat(curFD, part, flags, 0)
		unix.Close(curFD)
		if openErr != nil {
			return -1, openErr
		}
		curFD = nextFD
	}
	return curFD, nil
}

func (s *Store) lookupViewerByToken(token string) (*viewerBlock, *uploadRoot) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.viewerByToken[token]
	if v == nil {
		return nil, nil
	}
	if v.external != nil {
		return v, v.external
	}
	return v, s.viewerRoot
}

var directoryIndexTemplate = template.Must(template.New("dir").Parse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{.Title}}</title>
<style>
  :root { color-scheme: light dark; font: 13px/1.5 system-ui, -apple-system, sans-serif; }
  body { margin: 0; padding: 16px 20px; background: Canvas; color: CanvasText; }
  h1 { font-size: 14px; font-weight: 600; margin: 0 0 12px; opacity: 0.85; }
  ul { list-style: none; margin: 0; padding: 0; border-top: 1px solid color-mix(in srgb, CanvasText 14%, transparent); }
  li { border-bottom: 1px solid color-mix(in srgb, CanvasText 10%, transparent); }
  a { display: flex; justify-content: space-between; gap: 16px; padding: 7px 6px; color: LinkText; text-decoration: none; }
  a:hover { background: color-mix(in srgb, CanvasText 6%, transparent); }
  .meta { color: GrayText; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
<h1>{{.Heading}}</h1>
<ul>
{{if .HasParent}}<li><a href="../"><span>..</span><span class="meta">parent</span></a></li>{{end}}
{{range .Entries}}<li><a href="{{.Href}}"><span>{{.Name}}</span><span class="meta">{{.Meta}}</span></a></li>
{{else}}<li><span class="meta" style="display:block;padding:8px 6px">Empty directory</span></li>{{end}}
</ul>
</body>
</html>`))

// ServeViewerContent serves confined workspace files for a live viewer capability token.
func (s *Store) ServeViewerContent(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Range, If-None-Match, If-Modified-Since")
	w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, Content-Type")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	trimmed, ok := strings.CutPrefix(r.URL.Path, "/viewer/")
	if !ok || trimmed == "" {
		http.NotFound(w, r)
		return
	}
	token, rawRel, hasSlash := strings.Cut(trimmed, "/")
	if token == "" {
		http.NotFound(w, r)
		return
	}
	v, root := s.lookupViewerByToken(token)
	if v == nil || root == nil {
		http.NotFound(w, r)
		return
	}
	if !hasSlash {
		http.Redirect(w, r, r.URL.Path+"/", http.StatusFound)
		return
	}
	trailingSlash := strings.HasSuffix(rawRel, "/") || rawRel == ""
	relPath := "."
	if rawRel != "" && rawRel != "/" {
		for _, seg := range strings.Split(strings.TrimSuffix(rawRel, "/"), "/") {
			if seg == ".." || strings.ContainsRune(seg, 0) {
				http.Error(w, "invalid viewer path", http.StatusForbidden)
				return
			}
		}
		var err error
		relPath, err = cleanWorkspaceRelPath(rawRel, "")
		if err != nil {
			http.Error(w, "invalid viewer path", http.StatusForbidden)
			return
		}
	}

	if vendorAsset, ok := matchVendoredViewerAsset(relPath); ok {
		s.mu.Lock()
		assets := s.webAssets
		s.mu.Unlock()
		if assets == nil {
			http.NotFound(w, r)
			return
		}
		data, readErr := fs.ReadFile(assets, vendorAsset)
		if readErr != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'self'")
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
			return
		}
		_, _ = w.Write(data)
		return
	}

	f, info, err := openWorkspacePath(root, relPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT) {
			http.NotFound(w, r)
			return
		}
		http.Error(w, "forbidden workspace path", http.StatusForbidden)
		return
	}
	defer f.Close()

	if info.IsDir() {
		if r.URL.Query().Get("tree") == "1" {
			v.mu.Lock()
			isExternal := v.external != nil
			v.mu.Unlock()
			serveDirectoryTreeJSON(w, r, !isExternal && !s.sandbox.Host(), root, relPath)
			return
		}
		if !trailingSlash {
			http.Redirect(w, r, r.URL.Path+"/", http.StatusFound)
			return
		}
		indexRel := "index.html"
		if relPath != "." {
			indexRel = relPath + "/index.html"
		}
		if idxFile, idxInfo, idxErr := openWorkspacePath(root, indexRel); idxErr == nil {
			if idxInfo.Mode().IsRegular() {
				defer idxFile.Close()
				w.Header().Set("Cache-Control", "no-cache")
				w.Header().Set("Content-Security-Policy", "frame-ancestors 'self'")
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				http.ServeContent(w, r, "index.html", idxInfo.ModTime(), idxFile)
				return
			}
			idxFile.Close()
		}
		entries, readErr := f.ReadDir(2000)
		if readErr != nil && readErr != io.EOF {
			http.Error(w, "cannot read directory", http.StatusInternalServerError)
			return
		}
		slices.SortFunc(entries, func(a, b os.DirEntry) int {
			if a.IsDir() != b.IsDir() {
				if a.IsDir() {
					return -1
				}
				return 1
			}
			return strings.Compare(strings.ToLower(a.Name()), strings.ToLower(b.Name()))
		})
		type item struct{ Name, Href, Meta string }
		items := make([]item, 0, len(entries))
		for _, entry := range entries {
			if entry.Type()&os.ModeSymlink != 0 {
				continue
			}
			name := entry.Name()
			href := url.PathEscape(name)
			meta := "file"
			if entry.IsDir() {
				name += "/"
				href += "/"
				meta = "dir"
			} else if st, stErr := entry.Info(); stErr == nil {
				meta = fmt.Sprintf("%d B", st.Size())
			}
			items = append(items, item{Name: name, Href: href, Meta: meta})
		}
		heading := "/"
		if relPath != "." {
			heading = "/" + relPath + "/"
		}
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'self'")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if r.Method == http.MethodHead {
			return
		}
		_ = directoryIndexTemplate.Execute(w, map[string]any{
			"Title":     heading,
			"Heading":   heading,
			"HasParent": relPath != ".",
			"Entries":   items,
		})
		return
	}

	if !info.Mode().IsRegular() {
		http.Error(w, "unsupported file mode", http.StatusForbidden)
		return
	}
	var sniff [512]byte
	n, _ := io.ReadFull(f, sniff[:])
	_, _ = f.Seek(0, io.SeekStart)
	mimeType, kind := classifyViewerExtension(relPath, sniff[:n])
	w.Header().Set("Cache-Control", "no-cache")
	if kind == "pdf" {
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'self'; object-src 'self'")
		w.Header().Set("Content-Disposition", "inline")
	} else {
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'self'")
	}
	w.Header().Set("Content-Type", mimeType)
	http.ServeContent(w, r, path.Base(relPath), info.ModTime(), f)
}

func clampControlString(value string, maxRunes int) string {
	cleaned := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, strings.TrimSpace(value))
	runes := []rune(cleaned)
	if len(runes) > maxRunes {
		runes = runes[:maxRunes]
	}
	return string(runes)
}

func serveDirectoryTreeJSON(w http.ResponseWriter, r *http.Request, hideSandboxDotDirs bool, root *uploadRoot, baseRel string) {
	rawSub := strings.TrimSpace(r.URL.Query().Get("sub"))
	rawSub = strings.TrimSuffix(strings.TrimPrefix(rawSub, "/"), "/")
	cleanSub := ""
	if rawSub != "" && rawSub != "." {
		for _, seg := range strings.Split(rawSub, "/") {
			if seg == ".." || strings.ContainsRune(seg, 0) {
				http.Error(w, "invalid tree subdirectory", http.StatusForbidden)
				return
			}
		}
		var err error
		cleanSub, err = cleanWorkspaceRelPath(rawSub, "")
		if err != nil {
			http.Error(w, "invalid tree subdirectory", http.StatusForbidden)
			return
		}
	}

	targetRel := baseRel
	if cleanSub != "" && cleanSub != "." {
		if baseRel == "." || baseRel == "" {
			targetRel = cleanSub
		} else {
			targetRel = baseRel + "/" + cleanSub
		}
	}

	dirFile, dirInfo, err := openWorkspacePath(root, targetRel)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT) {
			http.NotFound(w, r)
			return
		}
		http.Error(w, "forbidden directory path", http.StatusForbidden)
		return
	}
	defer dirFile.Close()
	if !dirInfo.IsDir() {
		http.Error(w, "not a directory", http.StatusBadRequest)
		return
	}

	entries, readErr := dirFile.ReadDir(4000)
	if readErr != nil && readErr != io.EOF {
		http.Error(w, "cannot read directory", http.StatusInternalServerError)
		return
	}
	slices.SortFunc(entries, func(a, b os.DirEntry) int {
		if a.IsDir() != b.IsDir() {
			if a.IsDir() {
				return -1
			}
			return 1
		}
		return strings.Compare(strings.ToLower(a.Name()), strings.ToLower(b.Name()))
	})

	prefix := ""
	if cleanSub != "" && cleanSub != "." {
		prefix = cleanSub + "/"
	}
	paths := make([]string, 0, len(entries))
	unloaded := make([]string, 0)
	for _, entry := range entries {
		mode := entry.Type()
		if mode&os.ModeSymlink != 0 {
			continue
		}
		name := entry.Name()
		if name == "" || strings.ContainsRune(name, '\n') || strings.ContainsRune(name, 0) {
			continue
		}
		if hideSandboxDotDirs && targetRel == "." && (name == ".home" || name == ".tmp") {
			continue
		}
		if entry.IsDir() {
			dirPath := prefix + name + "/"
			paths = append(paths, dirPath)
			unloaded = append(unloaded, dirPath)
		} else if mode.IsRegular() {
			paths = append(paths, prefix+name)
		}
	}

	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", "frame-ancestors 'self'")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if r.Method == http.MethodHead {
		return
	}
	_ = json.NewEncoder(w).Encode(fields{
		"paths":                paths,
		"unloaded_directories": unloaded,
	})
}

func matchVendoredViewerAsset(relPath string) (string, bool) {
	const prefix = "_vendor/three/"
	idx := strings.Index(relPath, prefix)
	if idx < 0 || (idx > 0 && relPath[idx-1] != '/') {
		return "", false
	}
	name := relPath[idx+len(prefix):]
	switch name {
	case "three.module.js", "addons.js":
		return "static/vendor/three/" + name, true
	}
	return "", false
}

func viewerCreatorDescriptor(hostID string) fields {
	return fields{
		"name":        rexViewerCreator,
		"title":       "Viewer",
		"description": "Display workspace HTML (with vendored three.js at ./_vendor/three/), Markdown with Mermaid diagrams, interactive file trees, STL and STEP/IGES 3D models, images, SVG, video, audio, PDFs, or URLs.",
		"host_id":     hostID,
		"flavors": []fields{{
			"name":        "view",
			"flavor":      rexViewerFlavor,
			"title":       "Viewer",
			"description": "A generic browser media and document viewer pane.",
			"options_schema": fields{
				"type": "object",
				"properties": fields{
					"path":         fields{"type": "string", "description": "Workspace-relative or workspace-confined path to a file or directory."},
					"url":          fields{"type": "string", "description": "HTTP or HTTPS URL to frame when permitted by the server's viewer policy."},
					"title":        fields{"type": "string", "description": "Optional display title for the viewer pane."},
					"watch":        fields{"type": "boolean", "description": "Reload automatically when the underlying workspace file changes. Defaults to true."},
					"tree":         fields{"type": "boolean", "description": "Open a directory as an interactive file tree even when index.html is present."},
					"target_block": fields{"type": "string", "description": "Optional target viewer block ID (or 'auto', 'split', 'tab') opened when a file is clicked in a file tree."},
					"filter":       fields{"type": "string", "description": "Optional initial filter query for a directory file tree."},
					"depth":        fields{"type": "integer", "minimum": 0, "maximum": 6, "description": "Optional initial folder expansion depth for a directory file tree."},
				},
				"additionalProperties": false,
			},
		}},
		"api": viewerAPI(),
	}
}

func viewerAPI() fields {
	return fields{
		"events": fields{
			"state_changed": fields{
				"type": "object",
				"properties": fields{
					"generation":  fields{"type": "integer", "minimum": 1},
					"kind":        fields{"type": "string"},
					"source_kind": fields{"type": "string"},
					"mime":        fields{"type": "string"},
					"title":       fields{"type": "string"},
				},
				"required": []string{"generation"},
			},
		},
		"methods": fields{
			"open": fields{
				"description": "Load a workspace file, directory, or URL in this viewer pane.",
				"input_schema": fields{
					"type": "object",
					"properties": fields{
						"path":         fields{"type": "string"},
						"url":          fields{"type": "string"},
						"title":        fields{"type": "string"},
						"watch":        fields{"type": "boolean"},
						"tree":         fields{"type": "boolean"},
						"target_block": fields{"type": "string"},
						"filter":       fields{"type": "string"},
						"depth":        fields{"type": "integer", "minimum": 0, "maximum": 6},
					},
					"additionalProperties": false,
				},
				"output_schema": fields{
					"type": "object",
					"properties": fields{
						"generation":  fields{"type": "integer"},
						"kind":        fields{"type": "string"},
						"source_kind": fields{"type": "string"},
						"mime":        fields{"type": "string"},
						"title":       fields{"type": "string"},
						"path":        fields{"type": "string"},
						"url":         fields{"type": "string"},
					},
					"required": []string{"generation", "kind", "source_kind", "mime", "title"},
				},
			},
			"reload": fields{
				"description":   "Reload the current viewer target.",
				"input_schema":  fields{"type": "object", "additionalProperties": false},
				"output_schema": fields{"type": "object", "properties": fields{"generation": fields{"type": "integer"}}, "required": []string{"generation"}},
				"actions": []fields{{
					"name":        "reload",
					"title":       "Reload Viewer",
					"description": "Reload the document or media in the focused viewer pane.",
					"category":    "Pane",
					"keywords":    "viewer reload refresh html image pdf video",
				}},
			},
			"state": fields{
				"description":  "Return the viewer's current resource metadata and generation.",
				"input_schema": fields{"type": "object", "additionalProperties": false},
				"output_schema": fields{
					"type": "object",
					"properties": fields{
						"generation":   fields{"type": "integer"},
						"kind":         fields{"type": "string"},
						"source_kind":  fields{"type": "string"},
						"path":         fields{"type": "string"},
						"entry_path":   fields{"type": "string"},
						"url":          fields{"type": "string"},
						"mime":         fields{"type": "string"},
						"size":         fields{"type": "integer"},
						"title":        fields{"type": "string"},
						"status":       fields{"type": "string"},
						"error":        fields{"type": "string"},
						"target_block": fields{"type": "string"},
						"filter":       fields{"type": "string"},
						"depth":        fields{"type": "integer"},
					},
					"required": []string{"generation", "kind", "source_kind", "mime", "title", "status"},
				},
			},
			"format": fields{
				"description": "Return a text description of the viewed resource.",
				"input_schema": fields{
					"type":       "object",
					"properties": fields{"format": fields{"type": "string"}},
				},
				"output_schema": fields{
					"type":       "object",
					"properties": fields{"content": fields{"type": "string"}, "total": fields{"type": "integer"}, "eof": fields{"type": "boolean"}},
					"required":   []string{"content"},
				},
			},
		},
	}
}

func (s *Store) viewerMethodCall(sessionID, blockID, method string, rawArgs json.RawMessage, sandboxCaller bool) (fields, error) {
	s.mu.Lock()
	item := s.find(sessionID)
	if item == nil {
		s.mu.Unlock()
		return nil, missing("session")
	}
	if blockID == "" {
		for _, w := range item.tabs {
			if w.id == item.active {
				blockID = w.focused
				break
			}
		}
	}
	v := item.viewers[blockID]
	if v == nil {
		if item.panes[blockID] != nil {
			s.mu.Unlock()
			return nil, &rexError{"conflict", "block is not a viewer", 409}
		}
		s.mu.Unlock()
		return nil, missing("pane")
	}
	policy := s.viewerPolicyLocked()
	root, err := s.ensureViewerRootLocked()
	if err != nil {
		s.mu.Unlock()
		return nil, err
	}

	switch method {
	case "open":
		var opts viewerOptions
		if len(rawArgs) == 0 || json.Unmarshal(rawArgs, &opts) != nil {
			s.mu.Unlock()
			return nil, invalid("viewer open arguments")
		}
		if err := v.configure(opts, sandboxCaller, policy, root); err != nil {
			s.mu.Unlock()
			return nil, err
		}
		v.mu.Lock()
		newTitle := v.title
		gen, kind, sourceKind, mimeType, reqPath, targetURL := v.generation, v.kind, v.sourceKind, v.mime, v.reqPath, v.targetURL
		v.mu.Unlock()
		if v.label != newTitle {
			v.label = cleanBlockLabel(newTitle)
			item.rev++
			s.sessionEvent(item.ID, "session_view_changed", fields{"revision": item.rev})
		}
		s.blockEventNotify(item.ID, v.id, rexViewerCreator, "state_changed", fields{
			"generation": gen, "kind": kind, "source_kind": sourceKind, "mime": mimeType, "title": newTitle,
		})
		s.mu.Unlock()
		res := fields{"generation": gen, "kind": kind, "source_kind": sourceKind, "mime": mimeType, "title": newTitle}
		if reqPath != "" {
			res["path"] = reqPath
		}
		if targetURL != "" {
			res["url"] = targetURL
		}
		return res, nil

	case "reload":
		s.mu.Unlock()
		v.mu.Lock()
		if v.sourceKind == "file" {
			v.inspectFileLocked(root)
		}
		v.generation++
		gen, kind, sourceKind, mimeType, title := v.generation, v.kind, v.sourceKind, v.mime, v.title
		v.mu.Unlock()
		s.mu.Lock()
		if s.find(sessionID) == item && item.viewers[v.id] == v {
			s.blockEventNotify(item.ID, v.id, rexViewerCreator, "state_changed", fields{
				"generation": gen, "kind": kind, "source_kind": sourceKind, "mime": mimeType, "title": title,
			})
		}
		s.mu.Unlock()
		return fields{"generation": gen}, nil

	case "state":
		s.mu.Unlock()
		meta := v.metadataSummary(root)
		res := fields{
			"generation":  meta.Generation,
			"kind":        meta.Kind,
			"source_kind": meta.SourceKind,
			"mime":        meta.Mime,
			"title":       meta.Title,
			"status":      meta.Status,
		}
		if meta.Path != "" {
			res["path"] = meta.Path
			res["entry_path"] = meta.EntryPath
		}
		if meta.URL != "" {
			res["url"] = meta.URL
		}
		if meta.Size > 0 {
			res["size"] = meta.Size
		}
		if meta.Error != "" {
			res["error"] = meta.Error
		}
		if meta.TargetBlock != "" {
			res["target_block"] = meta.TargetBlock
		}
		if meta.Filter != "" {
			res["filter"] = meta.Filter
		}
		if meta.Depth > 0 {
			res["depth"] = meta.Depth
		}
		return res, nil

	case "format":
		s.mu.Unlock()
		meta := v.metadataSummary(root)
		target := meta.URL
		if meta.SourceKind == "file" {
			target = meta.Path
		}
		content := fmt.Sprintf("viewer %s (%s, %s, status=%s)\n", target, meta.Kind, meta.Mime, meta.Status)
		return fields{"content": content, "total": len(content), "eof": true}, nil

	default:
		s.mu.Unlock()
		return nil, &rexError{"method_not_found", "unknown viewer method: " + method, 404}
	}
}

func (s *Store) blockEventNotify(sessionID, blockID, creator, name string, payload fields) {
	s.sessionEvent(sessionID, "block_event", fields{
		"block_id":     blockID,
		"creator_name": creator,
		"name":         name,
		"payload":      payload,
	})
}
