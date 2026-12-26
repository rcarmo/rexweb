package workspace

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"
	"golang.org/x/sys/unix"
	"rexweb/internal/vt"
)

const (
	historyBytes            = 512 << 10
	coldResetReplayBytes    = 128 << 10
	liveBrowserHighWater    = historyBytes - (64 << 10)
	liveBrowserStallTimeout = 2 * time.Second
)

type pane struct {
	id      string
	label   string // Protected by Store.mu.
	file    *os.File
	process *os.Process
	owner   string // Protected by Store.mu.
	inputMu sync.Mutex

	mu              sync.Mutex
	history         []byte
	end             int64
	updates         chan paneUpdate // Native viewers need ordered output and resize events.
	browser         chan struct{}   // Browser writers pull bytes from history on wakeup.
	browserDrain    chan struct{}   // Wakes PTY pacing when the live browser advances or detaches.
	browserOffset   int64
	browserProgress time.Time
	consumer        string
	vt              terminalModes
	state           *vt.State
	stateErr        error
	blobs           map[uint32]captureBlob
	nextBlob        uint32
	exitCode        int
	size            pty.Winsize
	lagging         bool
	finished        bool

	browserSocket *websocket.Conn

	lastRedraw time.Time

	// cached metadata for the periodic browser poll; recomputed only when the
	// authoritative VT revision, viewer, or exit state changes.
	cachedMeta     *browserPaneMetadata
	cachedMetaRev  uint64
	cachedFinished bool
	cachedErr      bool
}

type attachment struct {
	Offset        int64    `json:"offset"`
	Reset         bool     `json:"reset"`
	Cols          int      `json:"cols,omitempty"`
	Rows          int      `json:"rows,omitempty"`
	AltScreen     bool     `json:"alternate_screen,omitempty"`
	MouseModes    []uint16 `json:"mouse_modes,omitempty"`
	SetModes      []uint16 `json:"set_modes,omitempty"`
	ResetModes    []uint16 `json:"reset_modes,omitempty"`
	replay        []byte
	screen        []byte
	kitty         []byte
	kittyDeferred []byte
	live          chan paneUpdate
	wake          chan struct{}
	size          pty.Winsize
	truncated     bool
	exited        bool
}

type paneUpdate struct {
	output []byte
	size   *pty.Winsize
}

func (p *pane) blockLabel() string {
	if p.label != "" {
		return p.label
	}
	return "shell"
}

func startPane(sandbox Sandbox, shell string, engine *vt.Engine, sessionID, customLabel, agentSock, rexSock string) (*pane, error) {
	blockID := newID("block")
	var state *vt.State
	var err error
	if engine != nil {
		state, err = engine.NewTerminal(context.Background(), 80, 24)
		if err != nil {
			return nil, err
		}
	}
	success := false
	defer func() {
		if !success && state != nil {
			state.Close()
		}
	}()
	master, slave, err := pty.Open()
	if err != nil {
		return nil, err
	}
	defer slave.Close()
	if err := pty.Setsize(master, &pty.Winsize{Cols: 80, Rows: 24}); err != nil {
		master.Close()
		return nil, err
	}
	cmd := sandbox.commandWithSession(slave.Name(), sessionID, blockID, agentSock, rexSock, shell, "-i")
	cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setsid, cmd.SysProcAttr.Setctty = true, true
	var readyRead, readyWrite *os.File
	if runtime.GOOS == "linux" && !sandbox.host {
		readyRead, readyWrite, err = os.Pipe()
		if err != nil {
			master.Close()
			return nil, err
		}
		defer readyRead.Close()
		defer readyWrite.Close()
		cmd.ExtraFiles = []*os.File{readyWrite}
	}
	if err := cmd.Start(); err != nil {
		master.Close()
		return nil, err
	}
	if readyRead != nil {
		readyWrite.Close()
		readyRead.SetReadDeadline(time.Now().Add(5 * time.Second))
		// The helper marks fd 3 close-on-exec. EOF means successful exec; an
		// error message or deadline means no pane is admitted into the Store.
		message, setupErr := io.ReadAll(io.LimitReader(readyRead, 4096))
		if setupErr != nil || len(message) != 0 {
			cmd.Process.Kill()
			cmd.Wait()
			master.Close()
			return nil, fmt.Errorf("start sandboxed shell: %s (%v)", strings.TrimSpace(string(message)), setupErr)
		}
	}
	file, err := pollableMaster(master)
	master.Close()
	if err != nil {
		cmd.Process.Kill()
		cmd.Wait()
		return nil, err
	}

	p := &pane{id: blockID, label: strings.TrimSpace(customLabel), file: file, process: cmd.Process, history: make([]byte, historyBytes), browserDrain: make(chan struct{}, 1), state: state, size: pty.Winsize{Cols: 80, Rows: 24}}
	wait := make(chan int, 1)
	go func() {
		cmd.Wait()
		code := 1
		if cmd.ProcessState != nil {
			code = cmd.ProcessState.ExitCode()
		}
		wait <- code
	}()
	go func() {
		buf := make([]byte, 16<<10)
		for {
			p.paceLiveBrowser()
			n, err := p.file.Read(buf)
			if n > 0 {
				p.publish(buf[:n])
			}
			if err != nil {
				break
			}
		}
		p.mu.Lock()
		p.file.Close()
		p.mu.Unlock()
		code := <-wait
		p.mu.Lock()
		p.exitCode = code
		p.finished = true
		log.Printf("terminal pane %s exited with status %d", p.id, code)
		if p.updates != nil && !p.lagging {
			close(p.updates)
		}
		wakeViewer(p.browser)
		p.mu.Unlock()
	}()
	success = true
	return p, nil
}

// Reopen the descriptor with Go's poller so input deadlines and Close work on the PTY.
func pollableMaster(master *os.File) (*os.File, error) {
	raw, err := master.SyscallConn()
	if err != nil {
		return nil, err
	}
	var fd int
	var dupErr error
	if err := raw.Control(func(original uintptr) {
		syscall.ForkLock.RLock()
		defer syscall.ForkLock.RUnlock()
		fd, dupErr = syscall.Dup(int(original))
		if dupErr == nil {
			syscall.CloseOnExec(fd)
		}
	}); err != nil {
		return nil, err
	}
	if dupErr != nil {
		return nil, dupErr
	}
	if err := syscall.SetNonblock(fd, true); err != nil {
		syscall.Close(fd)
		return nil, err
	}
	file := os.NewFile(uintptr(fd), master.Name())
	if err := file.SetWriteDeadline(time.Time{}); err != nil {
		file.Close()
		return nil, fmt.Errorf("configure PTY polling: %w", err)
	}
	return file, nil
}

func (p *pane) publish(data []byte) {
	p.mu.Lock()
	var replies []byte
	if p.state != nil && p.stateErr == nil {
		replies, p.stateErr = p.state.Feed(data)
		if p.stateErr != nil {
			log.Printf("terminal pane %s: VT state failed; closing PTY process", p.id)
		}
	}
	index := int(p.end % historyBytes)
	n := copy(p.history[index:], data)
	copy(p.history, data[n:])
	p.end += int64(len(data))
	p.vt.update(data)
	wakeViewer(p.browser)
	if p.updates != nil && !p.lagging {
		p.sendUpdate(paneUpdate{output: append([]byte(nil), data...)})
	}
	// The server is authoritative for query replies. The embedded browser
	// renderer disables local replies to avoid duplicate terminal input.
	failed := p.stateErr != nil
	p.mu.Unlock()
	if failed && p.process != nil {
		p.process.Kill()
		return
	}
	if len(replies) > 0 {
		p.write(string(replies))
	}
}

func (p *pane) sendUpdate(update paneUpdate) {
	if p.updates == nil || p.lagging {
		return
	}
	select {
	case p.updates <- update:
	default:
		close(p.updates)
		p.lagging = true
		// Keep ownership until the old connection closes.
	}
}

var errPaneAttached = errors.New("pane already has an active terminal connection")

func (p *pane) attach(offset int64) (attachment, error) {
	return p.attachViewer(offset, "", true)
}

func (p *pane) attachFor(offset int64, consumer string) (attachment, error) {
	return p.attachViewer(offset, consumer, false)
}

func (p *pane) attachViewer(offset int64, consumer string, browser bool) (attachment, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.updates != nil || p.browser != nil {
		return attachment{}, errPaneAttached
	}
	return p.attachLocked(offset, consumer, browser), nil
}

func (p *pane) bindBrowserSocket(a attachment, ws *websocket.Conn) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.browser != a.wake {
		return false
	}
	p.browserSocket = ws
	return true
}

func (p *pane) replaceBrowser(offset int64, ws *websocket.Conn) (attachment, *websocket.Conn, error) {
	// Complete in-flight input before changing owners. Match writeBrowser's
	// lock order, and leave all socket I/O to the caller.
	p.inputMu.Lock()
	defer p.inputMu.Unlock()
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.updates != nil {
		return attachment{}, nil, errPaneAttached
	}
	old := p.browserSocket
	p.browser, p.browserSocket = nil, nil
	wakeViewer(p.browserDrain)
	a := p.attachLocked(offset, "", true)
	if a.wake != nil {
		p.browserSocket = ws
	}
	return a, old, nil
}

// trimDanglingAPC skips the remainder of an ST-terminated escape string when
// history truncation starts mid-chunk, plus any immediately following orphaned
// Kitty multi-chunk continuation frames (\x1b_Gm=1/0;...\x1b\\ without a=/i=/f=).
func trimDanglingAPC(replay []byte) int {
	pos := 0
	limit := min(len(replay), 8192)
	for i := range limit {
		b := replay[i]
		if b == 0x1b {
			if i > 0 && i+1 < len(replay) && replay[i+1] == '\\' {
				pos = i + 2
			}
			break
		}
		if b < 0x20 || b > 0x7e {
			break
		}
	}
	for pos+5 < len(replay) && replay[pos] == 0x1b && replay[pos+1] == '_' && replay[pos+2] == 'G' {
		hStart := pos + 3
		hEnd := -1
		hLimit := min(len(replay), hStart+64)
		for i := hStart; i < hLimit; i++ {
			if replay[i] == ';' || replay[i] == 0x1b {
				hEnd = i
				break
			}
			if replay[i] < 0x20 || replay[i] > 0x7e {
				break
			}
		}
		if hEnd < 0 || !isOrphanKittyContinuation(replay[hStart:hEnd]) {
			break
		}
		nextPos := -1
		cLimit := min(len(replay), pos+8192)
		for i := hEnd; i < cLimit; i++ {
			b := replay[i]
			if b == 0x1b {
				if i+1 < len(replay) && replay[i+1] == '\\' {
					nextPos = i + 2
				}
				break
			}
			if b < 0x20 || b > 0x7e {
				break
			}
		}
		if nextPos < 0 {
			break
		}
		pos = nextPos
	}
	return pos
}

func isOrphanKittyContinuation(header []byte) bool {
	hasMore := false
	for len(header) > 0 {
		part := header
		for i, b := range header {
			if b == ',' {
				part, header = header[:i], header[i+1:]
				goto check
			}
		}
		header = nil
	check:
		if len(part) < 2 || part[1] != '=' {
			continue
		}
		switch part[0] {
		case 'a', 'i', 'I', 'f', 't', 's', 'v':
			return false
		case 'm':
			if len(part) == 3 && (part[2] == '0' || part[2] == '1') {
				hasMore = true
			}
		}
	}
	return hasMore
}

func (p *pane) attachLocked(offset int64, consumer string, browser bool) attachment {
	oldest := max(0, p.end-historyBytes)
	reset := offset < oldest || offset > p.end
	if reset {
		offset = oldest
	}
	replay := make([]byte, p.end-offset)
	p.copyHistory(replay, offset)
	if browser && reset && oldest > 0 {
		if trim := trimDanglingAPC(replay); trim > 0 {
			offset += int64(trim)
			replay = replay[trim:]
		}
	}
	a := attachment{Offset: offset, Reset: reset, replay: replay, exited: p.finished, size: p.size}
	if browser && reset {
		a.Cols, a.Rows = int(p.size.Cols), int(p.size.Rows)
	}
	if browser && reset && p.state != nil && p.stateErr == nil {
		// The bytes that entered the alternate screen, hid the cursor, or
		// enabled mouse/paste modes may have aged out. Differential TUIs such
		// as Pi also skip unchanged rows on same-size redraws, so snapshot the
		// authoritative alternate screen at p.end without altering stream offsets.
		altScreen, altErr := p.state.AlternateScreen()
		if altErr == nil && (oldest > 0 || altScreen) {
			a.AltScreen = altScreen
			if !p.finished {
				a.MouseModes, a.SetModes, a.ResetModes, _ = p.state.TerminalModes()
			}
			if altScreen {
				a.screen, _ = p.state.ViewportSnapshot()
			}
		}
		if oldest > 0 {
			a.kitty, a.kittyDeferred, _ = p.state.KittySnapshotSplit()
			if !altScreen {
				if len(a.kitty) > 0 || len(a.kittyDeferred) > 0 || slices.Contains(a.ResetModes, 25) {
					if screen, err := p.state.ViewportSnapshot(); err == nil && len(screen) > 0 {
						a.screen = screen
						a.Offset = p.end
						a.replay = nil
					}
				} else if len(a.replay) > coldResetReplayBytes {
					skip := len(a.replay) - coldResetReplayBytes
					tail := a.replay[skip:]
					if trim := trimDanglingAPC(tail); trim > 0 {
						skip += trim
						tail = tail[trim:]
					}
					for len(tail) > 0 && (tail[0]&0xc0) == 0x80 {
						skip++
						tail = tail[1:]
					}
					a.Offset += int64(skip)
					a.replay = tail
				}
			}
		}
		a.truncated = oldest > 0
	}
	if !p.finished {
		if browser {
			a.wake = make(chan struct{}, 1)
			p.browser = a.wake
			p.browserOffset = a.Offset + int64(len(a.replay))
			p.browserProgress = time.Now()
		} else {
			a.live = make(chan paneUpdate, 32)
			p.updates, p.consumer = a.live, consumer
		}
	}
	return a
}

// redrawTruncatedBrowser runs only after a successful upgrade and replay of
// a truncated alternate screen. An ordinary shell or resume needs no signal.
func (p *pane) redrawTruncatedBrowser(a attachment) {
	if !a.truncated || !a.AltScreen || a.wake == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.browser != a.wake || p.finished || p.file == nil || p.state == nil || p.stateErr != nil || time.Since(p.lastRedraw) < 200*time.Millisecond {
		return
	}
	// The foreground app might have left its alternate screen during replay.
	if alternate, err := p.state.AlternateScreen(); err != nil || !alternate {
		return
	}
	if group, err := unix.IoctlGetInt(int(p.file.Fd()), unix.TIOCGPGRP); err == nil && group > 0 {
		if unix.Kill(-group, unix.SIGWINCH) == nil {
			p.lastRedraw = time.Now()
		}
	}
}

func wakeViewer(wake chan struct{}) {
	if wake == nil {
		return
	}
	select {
	case wake <- struct{}{}:
	default:
	}
}

// paceLiveBrowser keeps a multi-megabyte burst (such as inline Kitty PNGs) from
// wrapping the 512 KiB history ring ahead of an actively draining WebSocket.
// A stalled viewer that stops advancing is bounded by liveBrowserStallTimeout
// so a frozen peer cannot block the PTY indefinitely.
func (p *pane) paceLiveBrowser() {
	p.mu.Lock()
	if p.browser == nil || p.finished || p.end-p.browserOffset < liveBrowserHighWater || time.Since(p.browserProgress) >= liveBrowserStallTimeout {
		p.mu.Unlock()
		return
	}
	p.mu.Unlock()

	timer := time.NewTimer(25 * time.Millisecond)
	defer timer.Stop()
	for {
		select {
		case <-p.browserDrain:
		case <-timer.C:
		}
		p.mu.Lock()
		done := p.browser == nil || p.finished || p.end-p.browserOffset < liveBrowserHighWater || time.Since(p.browserProgress) >= liveBrowserStallTimeout
		p.mu.Unlock()
		if done {
			return
		}
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		timer.Reset(25 * time.Millisecond)
	}
}

func (p *pane) noteBrowserProgress(owner chan struct{}) {
	p.mu.Lock()
	if owner != nil && p.browser == owner {
		p.browserProgress = time.Now()
	}
	p.mu.Unlock()
}

// copyHistory is called under p.mu with a range that is still retained.
func (p *pane) copyHistory(dst []byte, offset int64) {
	n := copy(dst, p.history[int(offset%historyBytes):])
	copy(dst[n:], p.history)
}

// readOutput copies a bounded frame before releasing the lock. The writer
// must not hold p.mu during a socket write or a slow viewer could stall the PTY.
func (p *pane) readOutput(dst []byte, offset int64) (n int, more, exited, expired bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if offset < max(0, p.end-historyBytes) {
		return 0, false, false, true
	}
	n = int(min(int64(len(dst)), p.end-offset))
	p.copyHistory(dst[:n], offset)
	if n > 0 && offset+int64(n) > p.browserOffset {
		p.browserOffset = offset + int64(n)
		p.browserProgress = time.Now()
		wakeViewer(p.browserDrain)
	}
	return n, offset+int64(n) < p.end || p.finished, n == 0 && p.finished, false
}

func (p *pane) detach(a attachment) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if a.wake != nil && p.browser == a.wake {
		p.browser, p.browserSocket = nil, nil
		wakeViewer(p.browserDrain)
	}
	if a.live != nil && p.updates == a.live {
		p.updates, p.consumer = nil, ""
		p.lagging = false
	}
}

func (p *pane) ended() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.finished && !p.lagging
}

func (p *pane) write(input string) error {
	p.inputMu.Lock()
	defer p.inputMu.Unlock()
	return p.writeLocked(input)
}

func (p *pane) setBrowserColors(owner chan struct{}, colors vt.TerminalColors) error {
	p.inputMu.Lock()
	defer p.inputMu.Unlock()
	p.mu.Lock()
	active := owner != nil && p.browser == owner
	state := p.state
	p.mu.Unlock()
	if !active || state == nil {
		return errPaneAttached
	}
	return state.SetColors(colors)
}

func (p *pane) writeBrowser(owner chan struct{}, input string) error {
	p.inputMu.Lock()
	defer p.inputMu.Unlock()
	p.mu.Lock()
	active := owner != nil && p.browser == owner
	p.mu.Unlock()
	if !active {
		return errPaneAttached
	}
	return p.writeLocked(input)
}

func (p *pane) writeLocked(input string) error {
	if err := p.file.SetWriteDeadline(time.Now().Add(2 * time.Second)); err != nil {
		return err
	}
	_, err := p.file.WriteString(input)
	return err
}

func (p *pane) resize(cols, rows int) error {
	return p.resizeCells(cols, rows, 0, 0)
}

func (p *pane) resizeCells(cols, rows, width, height int) error {
	return p.resizeForBrowser(nil, cols, rows, width, height)
}

func (p *pane) resizeForBrowser(owner chan struct{}, cols, rows, width, height int) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if owner != nil && p.browser != owner {
		return errPaneAttached
	}
	if width == 0 && height == 0 {
		width, height = int(p.size.X)/int(p.size.Cols), int(p.size.Y)/int(p.size.Rows)
	}
	size := pty.Winsize{Cols: uint16(cols), Rows: uint16(rows), X: uint16(min(cols*width, 65535)), Y: uint16(min(rows*height, 65535))}
	if p.size == size {
		return nil
	}
	gridChanged := p.size.Cols != size.Cols || p.size.Rows != size.Rows
	pixelSeeded := p.size.X == 0 && p.size.Y == 0 && (size.X > 0 || size.Y > 0)
	if gridChanged || pixelSeeded {
		if err := pty.Setsize(p.file, &size); err != nil {
			return err
		}
	}
	if p.state != nil {
		if err := p.state.Resize(uint32(cols), uint32(rows), uint32(width), uint32(height)); err != nil {
			return err
		}
	}
	p.size = size
	if gridChanged || pixelSeeded {
		p.sendUpdate(paneUpdate{size: &size})
	}
	return nil
}

func (p *pane) currentSize() pty.Winsize {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.size
}

func (p *pane) canControl(id string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.browser == nil && (p.updates == nil || p.consumer == id)
}

func (p *pane) close() {
	p.mu.Lock()
	p.finished = true
	p.browser, p.browserSocket = nil, nil
	wakeViewer(p.browserDrain)
	p.file.Close()
	if p.state != nil {
		p.state.Close()
	}
	p.blobs = nil
	p.mu.Unlock()
	p.process.Kill()
}

func (p *pane) exitStatus() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.exitCode
}

func (p *pane) capture(format string, trim, unwrap bool) ([]byte, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.state == nil {
		return nil, &apiError{503, "terminal capture unavailable"}
	}
	if p.stateErr != nil {
		return nil, &apiError{503, "terminal state unavailable"}
	}
	return p.state.Capture(format, trim, unwrap)
}
func (p *pane) metadata() vt.Info {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.state == nil {
		return vt.Info{Records: []vt.Status{}, Prompts: []vt.Prompt{}}
	}
	return p.state.Info()
}

type browserPaneMetadata struct {
	Title         string `json:"title"`
	PWD           string `json:"pwd"`
	Revision      uint64 `json:"revision"`
	State         string `json:"state"`
	App           string `json:"app,omitempty"`
	Message       string `json:"message,omitempty"`
	StatusTitle   string `json:"status_title,omitempty"`
	Progress      *int   `json:"progress,omitempty"`
	BellCount     uint64 `json:"bell_count,omitempty"`
	ViewerBusy    bool   `json:"viewer_busy,omitempty"`
	BrowserViewer bool   `json:"browser_viewer,omitempty"`
}

func (p *pane) metadataSummary() *browserPaneMetadata {
	p.mu.Lock()
	defer p.mu.Unlock()
	stateErr := p.stateErr != nil
	browser := p.browser != nil
	busy := browser || p.updates != nil
	rev := uint64(0)
	if p.state != nil {
		rev = p.state.Revision()
	}
	if p.cachedMeta != nil && p.cachedMetaRev == rev && p.finished == p.cachedFinished && stateErr == p.cachedErr && busy == p.cachedMeta.ViewerBusy && browser == p.cachedMeta.BrowserViewer {
		// The authoritative VT state and exit status are unchanged since the
		// last poll; reuse the previously built fields instead of copying
		// and re-sorting every 1.5s.
		return p.cachedMeta
	}
	info := vt.Info{}
	if rev != 0 {
		info = p.state.Info()
	}
	result := &browserPaneMetadata{Title: info.Title, PWD: info.PWD, Revision: info.Revision, BellCount: info.BellCount, ViewerBusy: busy, BrowserViewer: browser}
	priority := map[string]int{"idle": 1, "done": 2, "working": 3, "blocked": 4, "error": 5}
	var selected vt.Status
	rank := 0
	for _, record := range info.Records {
		if priority[record.State] > rank {
			selected = record
			rank = priority[record.State]
		}
	}
	if rank > 0 {
		result.State, result.App, result.Message, result.StatusTitle = selected.State, selected.App, selected.Message, selected.Title
		if selected.Progress >= 0 {
			progress := selected.Progress
			result.Progress = &progress
		}
	}
	if p.finished {
		result.State = "done"
		result.Message = fmt.Sprintf("Exited with status %d", p.exitCode)
		if p.exitCode != 0 {
			result.State = "error"
		}
	}
	if p.stateErr != nil {
		result.State = "error"
		result.Message = "Terminal state unavailable"
	}
	p.cachedMeta = result
	p.cachedMetaRev = info.Revision
	p.cachedFinished = p.finished
	p.cachedErr = stateErr
	return result
}
