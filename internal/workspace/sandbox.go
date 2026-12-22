package workspace

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"
)

// Sandbox holds the directory and environment shared by sandboxed shells.
type Sandbox struct {
	root   string
	stage  string
	runDir string
	host   bool
	// accountHome is set when host mode uses the account home itself as the
	// workspace. Shells then get the real HOME and the system TMPDIR.
	accountHome bool
}

func (s Sandbox) Root() string { return s.root }

// Host reports whether shells run with the service account's full access (-isolation host).
func (s Sandbox) Host() bool { return s.host }

// Home is the HOME given to shells: the workspace-local .home, or the account
// home when host mode uses it as the workspace.
func (s Sandbox) Home() string {
	if s.accountHome {
		return s.root
	}
	return filepath.Join(s.root, ".home")
}

func (s Sandbox) tmpDir() string {
	if s.accountHome {
		return os.TempDir()
	}
	return filepath.Join(s.root, ".tmp")
}

// PrepareEnvironment checks workspace permissions and verifies the shell boundary.
func PrepareEnvironment(root, socketDir string, host bool) (Sandbox, error) {
	if runtime.GOOS != "linux" {
		return Sandbox{}, errors.New("sessions require Linux")
	}
	if os.Geteuid() == 0 {
		return Sandbox{}, errors.New("run the service as an unprivileged user")
	}
	account, err := user.Current()
	if err != nil {
		return Sandbox{}, fmt.Errorf("find the account home: %w", err)
	}
	home, err := filepath.EvalSymlinks(account.HomeDir)
	if err != nil {
		return Sandbox{}, fmt.Errorf("resolve the account home: %w", err)
	}
	if root == "" {
		root, err = os.MkdirTemp("", "rexweb-workspace-")
		if err != nil {
			return Sandbox{}, err
		}
	} else if !filepath.IsAbs(root) {
		return Sandbox{}, errors.New("specify an absolute -workspace path")
	}
	root = filepath.Clean(root)
	// Resolve existing parents before creating anything. This also catches a missing
	// directory reached through a symlink into the account home.
	root, err = resolveWorkspace(root)
	if err != nil {
		return Sandbox{}, err
	}
	// The sandbox must not expose the account home. Host-mode shells already
	// have the account's access, so there the workspace may be the home itself
	// or a directory inside it.
	accountHome := false
	if host {
		accountHome = sameDirectory(root, home)
	} else if err := requireSeparate(root, home, "the workspace must be outside the account home (or use -isolation host)"); err != nil {
		return Sandbox{}, err
	}
	runDir, err := filepath.EvalSymlinks(socketDir)
	if err != nil {
		return Sandbox{}, err
	}
	if err := requireSeparate(root, runDir, "the workspace and session socket directory must be separate"); err != nil {
		return Sandbox{}, err
	}
	sandbox := Sandbox{root: root, runDir: runDir, host: host, accountHome: accountHome}
	// The account home keeps its own permissions and gets no .home or .tmp.
	if !accountHome {
		for _, dir := range []string{root, sandbox.Home(), sandbox.tmpDir()} {
			if err := privateDirectory(dir); err != nil {
				return Sandbox{}, err
			}
		}
	}
	if err := seedAgentSkills(sandbox.Home()); err != nil {
		return Sandbox{}, err
	}

	probe, err := os.CreateTemp(runDir, "sandbox-check-")
	if err != nil {
		return Sandbox{}, err
	}
	probe.Close()
	defer os.Remove(probe.Name())

	sandbox.stage = filepath.Join(runDir, "sandbox-root")
	if err := privateDirectory(sandbox.stage); err != nil {
		return Sandbox{}, err
	}
	if host {
		return sandbox, nil
	}
	cmd := sandbox.command("/dev/null", "/bin/sh", "-c",
		`test -w "$HOME" && ! /bin/cat "$1" >/dev/null 2>&1`, "sandbox-check", probe.Name())
	if output, err := cmd.CombinedOutput(); err != nil {
		return Sandbox{}, fmt.Errorf("verify shell sandbox: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return sandbox, nil
}

func resolveWorkspace(path string) (string, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err == nil || !errors.Is(err, os.ErrNotExist) || path == "/" {
		return resolved, err
	}
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("cannot resolve workspace path %s", path)
	}
	parent, err := resolveWorkspace(filepath.Dir(path))
	if err != nil {
		return "", err
	}
	return filepath.Join(parent, filepath.Base(path)), nil
}

func sameDirectory(first, second string) bool {
	a, errA := os.Stat(first)
	b, errB := os.Stat(second)
	return errA == nil && errB == nil && os.SameFile(a, b)
}

func requireSeparate(first, second, message string) error {
	for _, pair := range [][2]string{{first, second}, {second, first}} {
		parent, err := os.Stat(pair[0])
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		for path := pair[1]; ; path = filepath.Dir(path) {
			child, err := os.Stat(path)
			if err == nil && os.SameFile(parent, child) {
				return errors.New(message)
			}
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			if filepath.Dir(path) == path {
				break
			}
		}
	}
	return nil
}

func privateDirectory(dir string) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return fmt.Errorf("workspace directory must be private: %s", dir)
	}
	return nil
}

func (s Sandbox) command(tty, program string, args ...string) *exec.Cmd {
	return s.commandWithSession(tty, "", "", "", "", program, args...)
}

func (s Sandbox) commandWithSession(tty, sessionID, blockID, agentSock, rexSock, program string, args ...string) *exec.Cmd {
	var cmd *exec.Cmd
	if s.host {
		cmd = exec.Command(program, args...)
	} else {
		cmd = s.linuxCommand(tty, program, args...)
	}
	cmd.Dir = s.root
	home := s.Home()
	pathEnv := "/usr/bin:/bin:/usr/sbin:/sbin"
	if s.host {
		if exe, err := os.Executable(); err == nil && filepath.IsAbs(exe) {
			pathEnv = filepath.Dir(exe) + ":" + pathEnv
		}
	} else {
		pathEnv = "/run/rex:" + pathEnv
	}
	cmd.Env = []string{
		"PATH=" + pathEnv,
		"HOME=" + home,
		"ZDOTDIR=" + home,
		"TMPDIR=" + s.tmpDir(),
		"PWD=" + s.root,
		"SHELL=" + program,
		"TERM=xterm-256color",
		"COLORTERM=truecolor",
		"LANG=en_US.UTF-8",
	}
	if sessionID != "" && blockID != "" {
		// The panes run Ghostty's VT with Kitty graphics, but agents such as Pi
		// only enable inline images for terminals they recognise from the
		// environment. Keep TERM_PROGRAM=rex for Rex parity and advertise Ghostty
		// through an existing, empty resources directory.
		ghostty := filepath.Join(home, ".local", "share", "rexweb", "ghostty")
		_ = os.MkdirAll(ghostty, 0700)
		cmd.Env = append(cmd.Env,
			"TERM_PROGRAM=rex",
			"GHOSTTY_RESOURCES_DIR="+ghostty,
			"REX_SESSION="+sessionID,
			"REX_BLOCK="+blockID,
			"REXWEB_THREE_MODULE=./_vendor/three/three.module.js",
			"REXWEB_THREE_ADDONS=./_vendor/three/addons.js",
		)
		if s.host && rexSock != "" {
			cmd.Env = append(cmd.Env, "REX_SERVER=unix://"+rexSock)
		} else if !s.host && agentSock != "" {
			cmd.Env = append(cmd.Env,
				"REX_SERVER=unix:///run/rex/bus.sock",
				"REXWEB_STAGE_AGENT_SOCK="+agentSock,
			)
		}
	}
	// Default shells emit prompt boundaries without exposing the daemon socket.
	// Startup files may override PS1; unsupported shells can install their own OSC 133 hooks.
	switch filepath.Base(program) {
	case "sh", "dash":
		cmd.Env = append(cmd.Env, "PS1=\x1b]133;A\x07$ \x1b]133;B\x07")
	case "bash":
		cmd.Env = append(cmd.Env, "PS1=\\[\x1b]133;A\x07\\]$ \\[\x1b]133;B\x07\\]")
	case "zsh":
		cmd.Env = append(cmd.Env, "PS1=%{\x1b]133;A\x07%}$ %{\x1b]133;B\x07%}")
	}

	return cmd
}
