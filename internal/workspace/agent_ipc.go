package workspace

import (
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type sessionAgentIPC struct {
	path     string
	listener net.Listener
	server   *http.Server
	mu       sync.Mutex
	conns    map[net.Conn]bool
}

func startSessionAgentIPC(store *Store, sessionID string) (*sessionAgentIPC, error) {
	runDir := store.sandbox.runDir
	if runDir == "" || store.sandbox.host {
		return nil, nil
	}
	sockPath := filepath.Join(runDir, "a-"+strings.ReplaceAll(uuid(), "-", "")[:16]+".sock")
	listener, err := net.Listen("unix", sockPath)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(sockPath, 0600); err != nil {
		listener.Close()
		os.Remove(sockPath)
		return nil, err
	}
	ipc := &sessionAgentIPC{
		path:     sockPath,
		listener: listener,
		conns:    make(map[net.Conn]bool),
	}
	handler := store.scopedRexHandler(sessionID)
	server := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Origin") != "" {
				http.Error(w, "native Rex client required", http.StatusForbidden)
				return
			}
			handler.ServeHTTP(w, r)
		}),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    8 << 10,
		ConnState: func(c net.Conn, st http.ConnState) {
			ipc.mu.Lock()
			defer ipc.mu.Unlock()
			switch st {
			case http.StateNew, http.StateActive, http.StateIdle, http.StateHijacked:
				ipc.conns[c] = true
			case http.StateClosed:
				delete(ipc.conns, c)
			}
		},
	}
	ipc.server = server
	go func() {
		_ = server.Serve(listener)
	}()
	return ipc, nil
}

func (ipc *sessionAgentIPC) close() {
	if ipc == nil {
		return
	}
	_ = ipc.listener.Close()
	_ = ipc.server.Close()
	ipc.mu.Lock()
	for c := range ipc.conns {
		_ = c.Close()
	}
	ipc.conns = nil
	ipc.mu.Unlock()
	_ = os.Remove(ipc.path)
}
