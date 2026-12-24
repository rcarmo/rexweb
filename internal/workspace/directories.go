package workspace

import (
	"context"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const (
	defaultDirectoryTypeaheadLimit = 32
	maxDirectoryTypeaheadLimit     = 100
	directoryWalkDeadline          = 400 * time.Millisecond
)

func (s *Store) directories(w http.ResponseWriter, r *http.Request) {
	rawQuery := r.URL.Query().Get("q")
	if len(rawQuery) > 1024 || strings.ContainsRune(rawQuery, 0) || strings.ContainsFunc(rawQuery, unicode.IsControl) {
		respond(w, nil, invalid("directory query"))
		return
	}
	limit := defaultDirectoryTypeaheadLimit
	if rawLimit := r.URL.Query().Get("limit"); rawLimit != "" {
		parsed, err := strconv.Atoi(rawLimit)
		if err != nil || parsed < 1 {
			respond(w, nil, invalid("limit"))
			return
		}
		limit = min(parsed, maxDirectoryTypeaheadLimit)
	}

	s.mu.Lock()
	root, err := s.ensureViewerRootLocked()
	hostMode := s.sandbox.Host()
	workspaceRoot := s.sandbox.Root()
	s.mu.Unlock()
	if err != nil {
		respond(w, nil, err)
		return
	}

	deadline := time.Now().Add(directoryWalkDeadline)
	trimmed := strings.TrimSpace(rawQuery)
	if hasDotDotSegment(trimmed) {
		respond(w, fields{"directories": []string{}}, nil)
		return
	}

	if strings.HasPrefix(trimmed, "~") {
		if !hostMode || (trimmed != "~" && !strings.HasPrefix(trimmed, "~/")) {
			respond(w, fields{"directories": []string{}}, nil)
			return
		}
		homeDir, homeErr := os.UserHomeDir()
		if homeErr != nil || homeDir == "" {
			homeDir = workspaceRoot
		}
		if homeDir == "" {
			respond(w, fields{"directories": []string{}}, nil)
			return
		}
		trimmed = strings.TrimSuffix(homeDir, "/") + strings.TrimPrefix(trimmed, "~")
	}

	if strings.HasPrefix(trimmed, "/") {
		dirs := findAbsoluteDirectories(r.Context(), deadline, root, workspaceRoot, hostMode, trimmed, limit)
		respond(w, fields{"directories": dirs}, nil)
		return
	}

	trailingSlash := strings.HasSuffix(trimmed, "/")
	for strings.HasPrefix(trimmed, "./") {
		trimmed = strings.TrimPrefix(trimmed, "./")
	}
	q := strings.Trim(trimmed, "/")
	if q != "" && q != "." {
		q = path.Clean(q)
	}
	if q == "." {
		q = ""
	}
	dirs := findWorkspaceDirectories(r.Context(), deadline, root, q, trailingSlash, !hostMode, limit)
	respond(w, fields{"directories": dirs}, nil)
}

func hasDotDotSegment(raw string) bool {
	for _, seg := range strings.Split(filepath.ToSlash(raw), "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func joinAbsRoot(baseAbs, rel string) string {
	if rel == "" || rel == "." {
		return baseAbs
	}
	if baseAbs == "/" {
		return "/" + rel
	}
	return baseAbs + "/" + rel
}

func findAbsoluteDirectories(
	ctx context.Context,
	deadline time.Time,
	workspaceUploadRoot *uploadRoot,
	workspaceRoot string,
	hostMode bool,
	rawAbs string,
	limit int,
) []string {
	trailingSlash := rawAbs == "/" || strings.HasSuffix(rawAbs, "/")
	cleanAbs := filepath.Clean(rawAbs)
	cleanRoot := ""
	if workspaceRoot != "" {
		cleanRoot = filepath.Clean(workspaceRoot)
	}

	if cleanRoot != "" && (cleanAbs == cleanRoot || strings.HasPrefix(cleanAbs, cleanRoot+string(filepath.Separator))) {
		if cleanAbs == cleanRoot {
			rels := findWorkspaceDirectories(ctx, deadline, workspaceUploadRoot, "", true, !hostMode, limit)
			out := make([]string, 0, len(rels))
			for _, rel := range rels {
				out = append(out, joinAbsRoot(cleanRoot, rel))
			}
			return out
		}
		rel := filepath.ToSlash(strings.TrimPrefix(cleanAbs, cleanRoot+string(filepath.Separator)))
		if trailingSlash {
			if !isWorkspaceDir(workspaceUploadRoot, rel) {
				return []string{}
			}
			rels := findWorkspaceDirectories(ctx, deadline, workspaceUploadRoot, rel, true, !hostMode, limit)
			out := make([]string, 0, len(rels))
			for _, item := range rels {
				out = append(out, joinAbsRoot(cleanRoot, item))
			}
			return out
		}
		parentRel := path.Dir(rel)
		rem := path.Base(rel)
		if parentRel != "." && !isWorkspaceDir(workspaceUploadRoot, parentRel) {
			return []string{}
		}
		subMatches := findAnchoredSubdirectories(ctx, deadline, workspaceUploadRoot, parentRel, rem, !hostMode, false, limit)
		out := make([]string, 0, len(subMatches))
		basePrefix := cleanRoot
		if parentRel != "." {
			basePrefix = joinAbsRoot(cleanRoot, parentRel)
		}
		for _, sub := range subMatches {
			out = append(out, joinAbsRoot(basePrefix, sub))
		}
		return out
	}

	if !hostMode {
		return []string{}
	}

	searchBaseAbs := cleanAbs
	rem := ""
	if cleanAbs != "/" && !trailingSlash {
		searchBaseAbs = filepath.Dir(cleanAbs)
		rem = filepath.Base(cleanAbs)
	}
	extRoot, _, err := openExternalViewerRoot(searchBaseAbs)
	if err != nil {
		return []string{}
	}
	defer extRoot.close()

	isRootFS := searchBaseAbs == "/"
	if rem == "" {
		maxDepth := 2
		if isRootFS {
			maxDepth = 1
		}
		subs := bfsDirectories(ctx, deadline, extRoot, ".", maxDepth, 160, false, false, false, isRootFS)
		out := make([]string, 0, min(limit, len(subs)+1))
		out = append(out, searchBaseAbs)
		for _, sub := range subs {
			if len(out) >= limit {
				break
			}
			out = append(out, joinAbsRoot(searchBaseAbs, sub))
		}
		return out
	}

	subMatches := findAnchoredSubdirectories(ctx, deadline, extRoot, ".", rem, false, isRootFS, limit)
	out := make([]string, 0, len(subMatches))
	for _, sub := range subMatches {
		out = append(out, joinAbsRoot(searchBaseAbs, sub))
	}
	return out
}

func findAnchoredSubdirectories(
	ctx context.Context,
	deadline time.Time,
	root *uploadRoot,
	baseRel string,
	rem string,
	hideSandboxDotDirs bool,
	skipPseudoFS bool,
	limit int,
) []string {
	showHidden := strings.HasPrefix(rem, ".")
	allowNodeModules := strings.Contains(strings.ToLower(rem), "node_modules")
	maxDepth := 2
	if skipPseudoFS {
		maxDepth = 1
	}
	raw := bfsDirectories(ctx, deadline, root, baseRel, maxDepth, 160, showHidden, allowNodeModules, hideSandboxDotDirs, skipPseudoFS)
	prefix := ""
	if baseRel != "" && baseRel != "." {
		prefix = baseRel + "/"
	}
	type scored struct {
		rel   string
		tier  int
		depth int
	}
	remLower := strings.ToLower(rem)
	matches := make([]scored, 0, len(raw))
	for _, full := range raw {
		sub := strings.TrimPrefix(full, prefix)
		sLower := strings.ToLower(sub)
		depth := strings.Count(sub, "/")
		tier := -1
		switch {
		case sLower == remLower:
			tier = 0
		case strings.HasPrefix(sLower, remLower+"/"):
			tier = 1
		case strings.HasPrefix(sLower, remLower):
			tier = 2
		case depth == 0 && hasWordBoundaryPrefix(sLower, remLower):
			tier = 3
		case depth == 0 && strings.Contains(sLower, remLower):
			tier = 4
		}
		if tier >= 0 {
			matches = append(matches, scored{rel: sub, tier: tier, depth: depth})
		}
	}
	slices.SortFunc(matches, func(a, b scored) int {
		if a.tier != b.tier {
			return a.tier - b.tier
		}
		if a.depth != b.depth {
			return a.depth - b.depth
		}
		if len(a.rel) != len(b.rel) {
			return len(a.rel) - len(b.rel)
		}
		if cmp := strings.Compare(strings.ToLower(a.rel), strings.ToLower(b.rel)); cmp != 0 {
			return cmp
		}
		return strings.Compare(a.rel, b.rel)
	})
	out := make([]string, 0, min(limit, len(matches)))
	for _, m := range matches {
		if len(out) >= limit {
			break
		}
		out = append(out, m.rel)
	}
	return out
}

func findWorkspaceDirectories(
	ctx context.Context,
	deadline time.Time,
	root *uploadRoot,
	query string,
	trailingSlash bool,
	hideSandboxDotDirs bool,
	limit int,
) []string {
	if query == "" {
		subs := bfsDirectories(ctx, deadline, root, ".", 3, 200, false, false, hideSandboxDotDirs, false)
		out := make([]string, 0, min(limit, len(subs)+1))
		out = append(out, ".")
		for _, sub := range subs {
			if len(out) >= limit {
				break
			}
			out = append(out, sub)
		}
		return out
	}

	showHidden := hasHiddenSegment(query)
	allowNodeModules := strings.Contains(strings.ToLower(query), "node_modules")

	if trailingSlash && isWorkspaceDir(root, query) {
		subs := bfsDirectories(ctx, deadline, root, query, 3, 200, showHidden, allowNodeModules, hideSandboxDotDirs, false)
		out := make([]string, 0, min(limit, len(subs)+1))
		out = append(out, query)
		for _, sub := range subs {
			if len(out) >= limit {
				break
			}
			out = append(out, sub)
		}
		return out
	}

	candidates := bfsDirectories(ctx, deadline, root, ".", 6, 400, showHidden, allowNodeModules, hideSandboxDotDirs, false)
	seen := make(map[string]struct{}, len(candidates)+8)
	for _, c := range candidates {
		seen[c] = struct{}{}
	}

	if strings.Contains(query, "/") {
		for probe := query; probe != "." && probe != "/" && probe != ""; probe = path.Dir(probe) {
			if isWorkspaceDir(root, probe) {
				if _, exists := seen[probe]; !exists {
					seen[probe] = struct{}{}
					candidates = append(candidates, probe)
				}
				if strings.Count(probe, "/") >= 2 {
					extra := bfsDirectories(ctx, deadline, root, probe, 3, 150, showHidden, allowNodeModules, hideSandboxDotDirs, false)
					for _, c := range extra {
						if _, exists := seen[c]; !exists {
							seen[c] = struct{}{}
							candidates = append(candidates, c)
						}
					}
				}
				break
			}
		}
	}

	type scored struct {
		path  string
		tier  int
		depth int
	}
	matches := make([]scored, 0, 32)
	for _, cand := range candidates {
		if tier, ok := scoreDirectoryMatch(cand, query); ok {
			matches = append(matches, scored{
				path:  cand,
				tier:  tier,
				depth: strings.Count(cand, "/"),
			})
		}
	}
	slices.SortFunc(matches, func(a, b scored) int {
		if a.tier != b.tier {
			return a.tier - b.tier
		}
		if a.depth != b.depth {
			return a.depth - b.depth
		}
		if len(a.path) != len(b.path) {
			return len(a.path) - len(b.path)
		}
		if cmp := strings.Compare(strings.ToLower(a.path), strings.ToLower(b.path)); cmp != 0 {
			return cmp
		}
		return strings.Compare(a.path, b.path)
	})

	out := make([]string, 0, min(limit, len(matches)))
	for _, m := range matches {
		if len(out) >= limit {
			break
		}
		out = append(out, m.path)
	}
	return out
}

func hasHiddenSegment(rel string) bool {
	for _, seg := range strings.Split(rel, "/") {
		if strings.HasPrefix(seg, ".") && seg != "." {
			return true
		}
	}
	return false
}

func isWorkspaceDir(root *uploadRoot, rel string) bool {
	if rel == "" || rel == "." {
		return true
	}
	if hasDotDotSegment(rel) {
		return false
	}
	f, info, err := openWorkspacePath(root, rel)
	if err != nil {
		return false
	}
	f.Close()
	return info.IsDir()
}

func bfsDirectories(
	ctx context.Context,
	deadline time.Time,
	root *uploadRoot,
	startRel string,
	maxDepth int,
	maxVisited int,
	showHidden bool,
	allowNodeModules bool,
	hideSandboxDotDirs bool,
	skipRootPseudoFS bool,
) []string {
	type queueItem struct {
		rel   string
		depth int
	}
	if startRel == "" {
		startRel = "."
	}
	queue := []queueItem{{rel: startRel, depth: 0}}
	results := make([]string, 0, 64)
	visited := 0

	for len(queue) > 0 && visited < maxVisited {
		if ctx.Err() != nil || time.Now().After(deadline) {
			break
		}
		cur := queue[0]
		queue = queue[1:]
		if cur.depth >= maxDepth {
			continue
		}

		dirFile, dirInfo, err := openWorkspacePath(root, cur.rel)
		if err != nil {
			continue
		}
		if !dirInfo.IsDir() {
			dirFile.Close()
			continue
		}
		visited++
		entries, readErr := dirFile.ReadDir(1024)
		dirFile.Close()
		if readErr != nil && readErr != io.EOF {
			continue
		}

		children := make([]string, 0, 16)
		for _, entry := range entries {
			name := entry.Name()
			if name == "" || strings.ContainsRune(name, 0) || strings.ContainsFunc(name, unicode.IsControl) {
				continue
			}
			if hideSandboxDotDirs && cur.rel == "." && (name == ".home" || name == ".tmp") {
				continue
			}
			if skipRootPseudoFS && cur.rel == "." && (name == "proc" || name == "sys" || name == "dev") {
				continue
			}
			if strings.HasPrefix(name, ".") && (!showHidden || name == ".git") {
				if !(showHidden && strings.HasPrefix(name, ".git") && name != ".git") {
					continue
				}
			}
			if !allowNodeModules && (name == "node_modules" || name == "__pycache__") {
				continue
			}

			mode := entry.Type()
			if mode&os.ModeSymlink != 0 {
				continue
			}
			isDir := entry.IsDir()
			if mode == 0 {
				info, infoErr := entry.Info()
				if infoErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
					continue
				}
				isDir = true
			}
			if !isDir {
				continue
			}

			childRel := name
			if cur.rel != "." {
				childRel = cur.rel + "/" + name
			}
			children = append(children, childRel)
		}

		slices.SortFunc(children, func(a, b string) int {
			if cmp := strings.Compare(strings.ToLower(a), strings.ToLower(b)); cmp != 0 {
				return cmp
			}
			return strings.Compare(a, b)
		})

		for _, childRel := range children {
			results = append(results, childRel)
			if cur.depth+1 < maxDepth {
				queue = append(queue, queueItem{rel: childRel, depth: cur.depth + 1})
			}
		}
	}
	return results
}

func scoreDirectoryMatch(cand, query string) (int, bool) {
	cLower := strings.ToLower(cand)
	bLower := strings.ToLower(path.Base(cand))
	qLower := strings.ToLower(query)

	switch {
	case cLower == qLower:
		return 0, true
	case bLower == qLower:
		return 1, true
	case strings.HasPrefix(cLower, qLower+"/"):
		return 2, true
	case strings.HasPrefix(bLower, qLower):
		return 3, true
	case strings.HasPrefix(cLower, qLower):
		return 4, true
	case hasWordBoundaryPrefix(bLower, qLower):
		return 5, true
	case strings.Contains(bLower, qLower):
		return 6, true
	case strings.Contains(cLower, qLower):
		return 7, true
	case strings.Contains(qLower, "/") && matchPathSegmentPrefixes(cLower, qLower):
		return 8, true
	case strings.Contains(qLower, " ") && matchAllTokens(cLower, qLower):
		return 9, true
	default:
		return 0, false
	}
}

func hasWordBoundaryPrefix(s, prefix string) bool {
	for i := 1; i < len(s); i++ {
		prev := s[i-1]
		if (prev == '-' || prev == '_' || prev == '.' || prev == ' ') && strings.HasPrefix(s[i:], prefix) {
			return true
		}
	}
	return false
}

func matchPathSegmentPrefixes(candLower, queryLower string) bool {
	rawQueryParts := strings.Split(queryLower, "/")
	qParts := make([]string, 0, len(rawQueryParts))
	for _, p := range rawQueryParts {
		if p != "" {
			qParts = append(qParts, p)
		}
	}
	if len(qParts) == 0 {
		return false
	}
	cParts := strings.Split(candLower, "/")
	if len(qParts) > len(cParts) {
		return false
	}
	ci := 0
	for _, qp := range qParts {
		matched := false
		for ci < len(cParts) {
			seg := cParts[ci]
			ci++
			if strings.HasPrefix(seg, qp) || hasWordBoundaryPrefix(seg, qp) {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

func matchAllTokens(candLower, queryLower string) bool {
	tokens := strings.Fields(queryLower)
	if len(tokens) == 0 {
		return false
	}
	for _, tok := range tokens {
		if !strings.Contains(candLower, tok) {
			return false
		}
	}
	return true
}
