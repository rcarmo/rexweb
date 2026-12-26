// Package vt owns isolated, bounded Ghostty WebAssembly terminals in the Go service.
package vt

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

const (
	MaxCapture             = 4 << 20
	KittyImageStorageLimit = 96 << 20
	defaultCellWidth       = 9
	defaultCellHeight      = 18
)

var ErrCaptureLimit = errors.New("capture exceeds 4 MiB")

//go:embed callbacks.wasm
var callbacks []byte

type Engine struct {
	cache  wazero.CompilationCache
	wasm   []byte
	config wazero.RuntimeConfig
	warm   wazero.Runtime
}

func NewEngine(ctx context.Context, wasm []byte) (*Engine, error) {
	cache := wazero.NewCompilationCache()
	// Deliberately no WithCloseOnContextDone: Feed passes a per-call cancelable
	// timeout context, and close-on-done tore the module down and re-instantiated
	// it on every PTY read (recompiling/allocating per feed). Lifecycle is owned
	// explicitly by State.Close/Engine.Close instead.
	config := wazero.NewRuntimeConfig().WithCompilationCache(cache).WithMemoryLimitPages(3072)
	warm := wazero.NewRuntimeWithConfig(ctx, config)
	if _, err := warm.CompileModule(ctx, wasm); err != nil {
		warm.Close(ctx)
		cache.Close(ctx)
		return nil, fmt.Errorf("compile Ghostty VT: %w", err)
	}
	if _, err := warm.CompileModule(ctx, callbacks); err != nil {
		warm.Close(ctx)
		cache.Close(ctx)
		return nil, err
	}
	return &Engine{cache: cache, wasm: append([]byte(nil), wasm...), config: config, warm: warm}, nil
}
func (e *Engine) Close() { e.warm.Close(context.Background()); e.cache.Close(context.Background()) }

type abiField struct{ Offset, Size uint32 }
type abiType struct {
	Size   uint32
	Fields map[string]abiField
	Values map[string]int64
}
type manifest struct {
	ABI struct {
		PointerSize uint32 `json:"pointer_size"`
		UsizeSize   uint32 `json:"usize_size"`
		Endian      string
	}
	Types map[string]abiType
}

func (a manifest) value(name, key string) (uint64, error) {
	t, ok := a.Types[name]
	if !ok {
		return 0, fmt.Errorf("missing VT ABI type %s", name)
	}
	v, ok := t.Values[key]
	if !ok {
		return 0, fmt.Errorf("missing VT ABI selector %s.%s", name, key)
	}
	return uint64(uint32(v)), nil
}
func (a manifest) field(name, key string) (abiField, error) {
	t, ok := a.Types[name]
	if !ok {
		return abiField{}, fmt.Errorf("missing VT ABI type %s", name)
	}
	f, ok := t.Fields[key]
	if !ok || f.Size == 0 || uint64(f.Offset)+uint64(f.Size) > uint64(t.Size) {
		return abiField{}, fmt.Errorf("invalid VT ABI field %s.%s", name, key)
	}
	return f, nil
}

type Status struct {
	ID        string `json:"id"`
	App       string `json:"app"`
	Title     string `json:"title"`
	Message   string `json:"message"`
	State     string `json:"state"`
	Kind      string `json:"kind"`
	Progress  int    `json:"progress"`
	UpdatedAt string `json:"updated_at,omitempty"`
}
type Prompt struct {
	Line     uint32 `json:"line"`
	Kind     string `json:"kind"`
	Command  string `json:"command,omitempty"`
	ExitCode *int32 `json:"exit_code,omitempty"`
}
type Info struct {
	Title     string   `json:"title"`
	PWD       string   `json:"pwd"`
	Revision  uint64   `json:"revision"`
	BellCount uint64   `json:"bell_count,omitempty"`
	Records   []Status `json:"records"`
	Prompts   []Prompt `json:"prompts"`
}

type State struct {
	mu                                sync.Mutex
	runtime                           wazero.Runtime
	module                            api.Module
	shim                              api.Module
	abi                               manifest
	terminal                          uint32
	scratch                           uint32
	cols, rows, cellWidth, cellHeight uint32
	replies                           []byte
	callbackErr                       error
	dirtyTitle, dirtyPWD              bool
	info                              Info
	records                           map[string]Status
	functions                         map[string]api.Function
	kittyIDs                          []uint32
	kittyCache                        map[uint32]kittyCachedUpload
	kittyCacheBytes                   int
	kittyHead                         [256]byte
	kittyLen                          int
	kittyMode                         uint8
	closed                            bool
}

func (e *Engine) NewTerminal(ctx context.Context, cols, rows uint32) (_ *State, err error) {
	s := &State{runtime: wazero.NewRuntimeWithConfig(ctx, e.config), cols: cols, rows: rows, records: make(map[string]Status), functions: make(map[string]api.Function)}
	defer func() {
		if err != nil {
			s.runtime.Close(context.Background())
		}
	}()
	_, err = s.runtime.NewHostModuleBuilder("env").NewFunctionBuilder().WithFunc(func(uint32, uint32) {}).Export("log").Instantiate(ctx)
	if err != nil {
		return nil, err
	}
	host := s.runtime.NewHostModuleBuilder("rexweb_host")
	host.NewFunctionBuilder().WithFunc(func(context.Context, api.Module, uint32, uint32) {
		s.records = make(map[string]Status)
		s.info.Prompts = nil
		s.info.Title = ""
		s.kittyIDs = nil
		clear(s.kittyCache)
		s.kittyCacheBytes = 0
		s.kittyLen = 0
		s.kittyMode = 0
		s.dirtyTitle = true
		s.dirtyPWD = true
		s.info.Revision++
	}).Export("reset")
	host.NewFunctionBuilder().WithFunc(s.decodePNG).Export("decode_png")
	host.NewFunctionBuilder().WithFunc(s.writePTY).Export("write_pty")
	host.NewFunctionBuilder().WithFunc(func(context.Context, api.Module, uint32, uint32) {
		s.info.BellCount++
		s.info.Revision++
	}).Export("bell")
	host.NewFunctionBuilder().WithFunc(s.programStatus).Export("program_status")
	host.NewFunctionBuilder().WithFunc(s.semanticPrompt).Export("semantic_prompt")
	host.NewFunctionBuilder().WithFunc(func(context.Context, api.Module, uint32, uint32) { s.dirtyTitle = true }).Export("title_changed")
	host.NewFunctionBuilder().WithFunc(func(context.Context, api.Module, uint32, uint32) { s.dirtyPWD = true }).Export("pwd_changed")
	host.NewFunctionBuilder().WithFunc(s.size).Export("size")
	if _, err = host.Instantiate(ctx); err != nil {
		return nil, err
	}
	compiled, err := s.runtime.CompileModule(ctx, e.wasm)
	if err != nil {
		return nil, err
	}
	s.module, err = s.runtime.InstantiateModule(ctx, compiled, wazero.NewModuleConfig().WithName("vt").WithStartFunctions())
	if err != nil {
		return nil, err
	}
	for _, name := range []string{"ghostty_type_json", "ghostty_wasm_alloc", "ghostty_wasm_free", "ghostty_wasm_alloc_opaque", "ghostty_wasm_free_opaque", "ghostty_terminal_new", "ghostty_terminal_free", "ghostty_terminal_set", "ghostty_terminal_get", "ghostty_terminal_grid_ref", "ghostty_terminal_vt_write", "ghostty_terminal_resize", "ghostty_alloc", "ghostty_free", "ghostty_sys_set", "ghostty_formatter_terminal_new", "ghostty_formatter_set", "ghostty_formatter_format_buf", "ghostty_formatter_free", "ghostty_kitty_graphics_get", "ghostty_kitty_graphics_image", "ghostty_kitty_graphics_image_get", "ghostty_kitty_graphics_placement_iterator_new", "ghostty_kitty_graphics_placement_iterator_free", "ghostty_kitty_graphics_placement_next", "ghostty_kitty_graphics_placement_get", "ghostty_kitty_graphics_placement_render_info"} {
		fn := s.module.ExportedFunction(name)
		if fn == nil {
			return nil, fmt.Errorf("missing Ghostty export %s", name)
		}
		s.functions[name] = fn
	}
	pointer, err := s.call(ctx, "ghostty_type_json")
	if err != nil {
		return nil, err
	}
	raw, err := s.cstring(uint32(pointer), 4<<20)
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal([]byte(raw), &s.abi); err != nil {
		return nil, err
	}
	if s.abi.ABI.PointerSize != 4 || s.abi.ABI.UsizeSize != 4 || s.abi.ABI.Endian != "little" {
		return nil, errors.New("unsupported Ghostty VT ABI")
	}
	s.scratch, err = s.alloc(ctx, 8)
	if err != nil {
		return nil, err
	}
	if err = s.result(ctx, "ghostty_terminal_new", 0, uint64(s.scratch), uint64(cols), uint64(rows)); err != nil {
		return nil, err
	}
	s.terminal, err = s.read32(s.scratch)
	if err != nil || s.terminal == 0 {
		return nil, errors.New("Ghostty did not create a terminal")
	}
	for name, value := range map[string]uint64{"SCROLLBACK_MAX_BYTES": 16 << 20, "SCROLLBACK_MAX_LINES": 2000, "KITTY_IMAGE_STORAGE_LIMIT": KittyImageStorageLimit} {
		key, err := s.abi.value("GhosttyTerminalOption", name)
		if err != nil {
			return nil, err
		}
		s.put32(s.scratch, uint32(value))
		s.put32(s.scratch+4, 0)
		if err = s.result(ctx, "ghostty_terminal_set", uint64(s.terminal), key, uint64(s.scratch)); err != nil {
			return nil, err
		}
	}
	// Seed default cell pixel geometry in Ghostty so Kitty placement render
	// info resolves before a browser reports measured font metrics, while
	// leaving s.cellWidth/s.cellHeight zero until explicitly reported.
	if err = s.result(ctx, "ghostty_terminal_resize", uint64(s.terminal), uint64(cols), uint64(rows), defaultCellWidth, defaultCellHeight); err != nil {
		return nil, err
	}
	compiledShim, err := s.runtime.CompileModule(ctx, callbacks)
	if err != nil {
		return nil, err
	}
	s.shim, err = s.runtime.InstantiateModule(ctx, compiledShim, wazero.NewModuleConfig().WithName("callbacks").WithStartFunctions())
	if err != nil {
		return nil, err
	}
	for export, option := range map[string]string{"install_write": "WRITE_PTY", "install_bell": "BELL", "install_reset": "RESET", "install_status": "PROGRAM_STATUS", "install_prompt": "SEMANTIC_PROMPT", "install_title": "TITLE_CHANGED", "install_pwd": "PWD_CHANGED", "install_size": "SIZE"} {
		values, err := s.shim.ExportedFunction(export).Call(ctx)
		if err != nil || len(values) != 1 || uint32(values[0]) == ^uint32(0) {
			return nil, fmt.Errorf("install VT callback %s: %v", export, err)
		}
		key, err := s.abi.value("GhosttyTerminalOption", option)
		if err != nil {
			return nil, err
		}
		if err = s.result(ctx, "ghostty_terminal_set", uint64(s.terminal), key, values[0]); err != nil {
			return nil, err
		}
	}
	png, err := s.shim.ExportedFunction("install_png").Call(ctx)
	if err != nil || len(png) != 1 || uint32(png[0]) == ^uint32(0) {
		return nil, errors.New("install server PNG decoder")
	}
	key, err := s.abi.value("GhosttySysOption", "DECODE_PNG")
	if err != nil {
		return nil, err
	}
	if err = s.result(ctx, "ghostty_sys_set", key, png[0]); err != nil {
		return nil, err
	}
	if err = s.SetColors(DefaultTerminalColors()); err != nil {
		return nil, err
	}

	return s, nil
}

func (s *State) call(ctx context.Context, name string, args ...uint64) (uint64, error) {
	result, err := s.functions[name].Call(ctx, args...)
	if err != nil {
		return 0, err
	}
	if len(result) == 0 {
		return 0, nil
	}
	return result[0], nil
}
func (s *State) result(ctx context.Context, name string, args ...uint64) error {
	value, err := s.call(ctx, name, args...)
	if err != nil {
		return err
	}
	if int32(value) != 0 {
		return fmt.Errorf("%s: Ghostty status %d", name, int32(value))
	}
	return nil
}
func (s *State) alloc(ctx context.Context, size uint32) (uint32, error) {
	value, err := s.call(ctx, "ghostty_wasm_alloc", uint64(size))
	if err != nil {
		return 0, err
	}
	if value == 0 {
		return 0, errors.New("Ghostty allocation failed")
	}
	return uint32(value), nil
}
func (s *State) free(ctx context.Context, ptr, size uint32) {
	s.call(ctx, "ghostty_wasm_free", uint64(ptr), uint64(size))
}
func (s *State) read32(ptr uint32) (uint32, error) {
	v, ok := s.module.Memory().ReadUint32Le(ptr)
	if !ok {
		return 0, errors.New("Ghostty memory read out of bounds")
	}
	return v, nil
}
func (s *State) put32(ptr, value uint32) {
	if !s.module.Memory().WriteUint32Le(ptr, value) {
		s.callbackErr = errors.New("Ghostty memory write out of bounds")
	}
}
func (s *State) cstring(ptr, max uint32) (string, error) {
	limit := s.module.Memory().Size()
	if ptr == 0 || ptr >= limit {
		return "", errors.New("invalid Ghostty string pointer")
	}
	end := ptr
	for end-ptr < max && end < limit {
		value, ok := s.module.Memory().ReadByte(end)
		if !ok {
			return "", errors.New("Ghostty string read failed")
		}
		if value == 0 {
			raw, _ := s.module.Memory().Read(ptr, end-ptr)
			return string(raw), nil
		}
		end++
	}
	return "", errors.New("unterminated Ghostty string")
}
func (s *State) stringAt(ptr uint32, max uint32) string {
	pf, err := s.abi.field("GhosttyString", "ptr")
	if err != nil {
		s.callbackErr = err
		return ""
	}
	lf, err := s.abi.field("GhosttyString", "len")
	if err != nil {
		s.callbackErr = err
		return ""
	}
	p, err := s.read32(ptr + pf.Offset)
	if err != nil {
		s.callbackErr = err
		return ""
	}
	length, err := s.read32(ptr + lf.Offset)
	if err != nil {
		s.callbackErr = err
		return ""
	}
	if length > max {
		length = max
	}
	raw, ok := s.module.Memory().Read(p, length)
	if !ok {
		s.callbackErr = errors.New("invalid Ghostty metadata string")
		return ""
	}
	return string(raw)
}
func (s *State) member(ptr uint32, name, key string) uint32 {
	f, err := s.abi.field(name, key)
	if err != nil {
		s.callbackErr = err
		return ptr
	}
	return ptr + f.Offset
}
func (s *State) enumName(name string, value uint32) string {
	for key, v := range s.abi.Types[name].Values {
		if uint32(v) == value && key != "MAX_VALUE" {
			return strings.ToLower(key)
		}
	}
	return "unknown"
}
func (s *State) writePTY(_ context.Context, _ api.Module, _ uint32, _ uint32, ptr, length uint32) {
	if length == 0 {
		return
	}
	if uint64(len(s.replies))+uint64(length) > 64<<10 {
		s.callbackErr = errors.New("Ghostty response limit exceeded")
		return
	}
	raw, ok := s.module.Memory().Read(ptr, length)
	if !ok {
		s.callbackErr = errors.New("invalid Ghostty response")
		return
	}
	s.replies = append(s.replies, raw...)
}
func (s *State) programStatus(_ context.Context, _ api.Module, _ uint32, _ uint32, ptr uint32) {
	t := "GhosttyTerminalProgramStatus"
	state, _ := s.read32(s.member(ptr, t, "state"))
	kind, _ := s.read32(s.member(ptr, t, "kind"))
	p, ok := s.module.Memory().ReadByte(s.member(ptr, t, "progress"))
	if !ok {
		s.callbackErr = errors.New("invalid program status")
		return
	}
	record := Status{
		State:     s.enumName("GhosttyProgramStatusState", state),
		Kind:      s.enumName("GhosttyProgramStatusKind", kind),
		Progress:  int(int8(p)),
		ID:        s.stringAt(s.member(ptr, t, "id"), 128),
		App:       s.stringAt(s.member(ptr, t, "app"), 128),
		Title:     s.stringAt(s.member(ptr, t, "title"), 256),
		Message:   s.stringAt(s.member(ptr, t, "message"), 1024),
		UpdatedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
	if record.State == "clear" {
		delete(s.records, record.ID)
	} else if _, exists := s.records[record.ID]; exists || len(s.records) < 32 {
		s.records[record.ID] = record
	}
	s.info.Revision++
}
func (s *State) get32(ctx context.Context, key string) (uint32, error) {
	value, err := s.abi.value("GhosttyTerminalData", key)
	if err != nil {
		return 0, err
	}
	if err = s.result(ctx, "ghostty_terminal_get", uint64(s.terminal), value, uint64(s.scratch)); err != nil {
		return 0, err
	}
	return s.read32(s.scratch)
}
func (s *State) semanticPrompt(ctx context.Context, _ api.Module, _ uint32, _ uint32, ptr uint32) {
	t := "GhosttyTerminalSemanticPrompt"
	kind, _ := s.read32(s.member(ptr, t, "kind"))
	mark := Prompt{Kind: s.enumName("GhosttySemanticPromptKind", kind), Command: s.stringAt(s.member(ptr, t, "command"), 512)}
	total, err := s.get32(ctx, "TOTAL_ROWS")
	if err != nil {
		s.callbackErr = err
		return
	}
	row, err := s.get32(ctx, "CURSOR_Y")
	if err != nil {
		s.callbackErr = err
		return
	}
	mark.Line = uint32(max(0, int64(total)-int64(s.rows))) + row
	has, _ := s.module.Memory().ReadByte(s.member(ptr, t, "has_exit_code"))
	if has != 0 {
		code, _ := s.read32(s.member(ptr, t, "exit_code"))
		value := int32(code)
		mark.ExitCode = &value
	}
	s.info.Prompts = append(s.info.Prompts, mark)
	if len(s.info.Prompts) > 256 {
		s.info.Prompts = append([]Prompt(nil), s.info.Prompts[len(s.info.Prompts)-256:]...)
	}
	s.info.Revision++
}
func (s *State) size(_ context.Context, _ api.Module, _ uint32, _ uint32, ptr uint32) uint32 {
	t := "GhosttySizeReportSize"
	s.module.Memory().WriteUint16Le(s.member(ptr, t, "rows"), uint16(s.rows))
	s.module.Memory().WriteUint16Le(s.member(ptr, t, "columns"), uint16(s.cols))
	s.put32(s.member(ptr, t, "cell_width"), s.cellWidth)
	s.put32(s.member(ptr, t, "cell_height"), s.cellHeight)
	return 1
}
func (s *State) pullString(ctx context.Context, key string) (string, error) {
	value, err := s.abi.value("GhosttyTerminalData", key)
	if err != nil {
		return "", err
	}
	if err = s.result(ctx, "ghostty_terminal_get", uint64(s.terminal), value, uint64(s.scratch)); err != nil {
		return "", err
	}
	return s.stringAt(s.scratch, 4096), s.callbackErr
}

func (s *State) Feed(data []byte) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errors.New("VT terminal closed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if len(data) == 0 {
		return nil, nil
	}
	if len(data) > 64<<10 {
		return nil, errors.New("VT feed exceeds 64 KiB")
	}
	ptr, err := s.alloc(ctx, uint32(len(data)))
	if err != nil {
		return nil, err
	}
	defer s.free(ctx, ptr, uint32(len(data)))
	if !s.module.Memory().Write(ptr, data) {
		return nil, errors.New("VT feed memory overflow")
	}
	s.replies = nil
	s.callbackErr = nil
	s.scanKittyIDs(data)
	if _, err = s.call(ctx, "ghostty_terminal_vt_write", uint64(s.terminal), uint64(ptr), uint64(len(data))); err != nil {
		return nil, err
	}
	if s.dirtyTitle {
		s.info.Title, _ = s.pullString(ctx, "TITLE")
		s.dirtyTitle = false
		s.info.Revision++
	}
	if s.dirtyPWD {
		s.info.PWD, _ = s.pullString(ctx, "PWD")
		s.dirtyPWD = false
		s.info.Revision++
	}
	if len(s.replies) == 0 {
		return nil, s.callbackErr
	}
	return append([]byte(nil), s.replies...), s.callbackErr
}

// AlternateScreen reports whether the pane is using Ghostty's alternate buffer.
func (s *State) AlternateScreen() (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false, errors.New("VT terminal closed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	alternate, err := s.abi.value("GhosttyTerminalScreen", "ALTERNATE")
	if err != nil {
		return false, err
	}
	active, err := s.get32(ctx, "ACTIVE_SCREEN")
	return uint64(active) == alternate, err
}

// MouseModes returns the enabled DEC modes used by the browser mouse encoder.
// It is queried only when a browser must rebuild from truncated history.
func (s *State) MouseModes() ([]uint16, error) {
	mouse, _, _, err := s.TerminalModes()
	return mouse, err
}

// TerminalModes returns DEC private modes needed to seed a browser terminal on
// reset: active mouse modes, other enabled non-default modes (application
// cursor keys, focus reporting, bracketed paste), and disabled default-on modes
// (autowrap, cursor visibility).
func (s *State) TerminalModes() (mouse []uint16, set []uint16, reset []uint16, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, nil, nil, errors.New("VT terminal closed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	const config = "GhosttyTerminalModeConfig"
	selector, err := s.abi.value("GhosttyTerminalData", "MODE")
	if err != nil {
		return nil, nil, nil, err
	}
	mode, err := s.abi.field(config, "mode")
	if err != nil {
		return nil, nil, nil, err
	}
	value, err := s.abi.field(config, "value")
	if err != nil {
		return nil, nil, nil, err
	}
	ptr, err := s.alloc(ctx, s.abi.Types[config].Size)
	if err != nil {
		return nil, nil, nil, err
	}
	defer s.free(ctx, ptr, s.abi.Types[config].Size)
	mem := s.module.Memory()
	query := func(number uint16) (bool, error) {
		mem.WriteUint16Le(ptr+mode.Offset, number) // Bit 15 is clear for DEC modes.
		if err := s.result(ctx, "ghostty_terminal_get", uint64(s.terminal), selector, uint64(ptr)); err != nil {
			return false, err
		}
		on, _ := mem.ReadByte(ptr + value.Offset)
		return on != 0, nil
	}
	for _, number := range [...]uint16{9, 1000, 1002, 1003, 1006} {
		on, err := query(number)
		if err != nil {
			return nil, nil, nil, err
		}
		if on {
			mouse = append(mouse, number)
		}
	}
	for _, number := range [...]uint16{1, 1004, 2004} {
		on, err := query(number)
		if err != nil {
			return nil, nil, nil, err
		}
		if on {
			set = append(set, number)
		}
	}
	for _, number := range [...]uint16{7, 25} {
		on, err := query(number)
		if err != nil {
			return nil, nil, nil, err
		}
		if !on {
			reset = append(reset, number)
		}
	}
	return mouse, set, reset, nil
}

func (s *State) Resize(cols, rows, cellWidth, cellHeight uint32) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("VT terminal closed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cw, ch := cellWidth, cellHeight
	if cw == 0 || ch == 0 {
		if s.cellWidth != 0 && s.cellHeight != 0 {
			cw, ch = s.cellWidth, s.cellHeight
		} else {
			cw, ch = defaultCellWidth, defaultCellHeight
		}
	}
	if err := s.result(ctx, "ghostty_terminal_resize", uint64(s.terminal), uint64(cols), uint64(rows), uint64(cw), uint64(ch)); err != nil {
		return err
	}
	s.cols, s.rows = cols, rows
	if cellWidth != 0 && cellHeight != 0 {
		s.cellWidth, s.cellHeight = cellWidth, cellHeight
	}
	return nil
}

// Revision reports only the metadata revision without copying or sorting the
// full Info (which is heavier). It lets the workspace poll skip re-deriving
// unchanged metadata every 1.5s.
func (s *State) Revision() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.info.Revision
}

func (s *State) Info() Info {
	s.mu.Lock()
	defer s.mu.Unlock()
	result := s.info
	result.Prompts = append([]Prompt(nil), s.info.Prompts...)
	result.Records = make([]Status, 0, len(s.records))
	for _, record := range s.records {
		result.Records = append(result.Records, record)
	}
	sort.Slice(result.Records, func(i, j int) bool { return result.Records[i].ID < result.Records[j].ID })
	return result
}
func (s *State) Capture(format string, trim, unwrap bool) ([]byte, error) {
	return s.capture(format, trim, unwrap, 4095, false)
}

// ScreenSnapshot serialises the terminal buffer, modes, tabstops and cursor
// state without overriding the client's 256-colour palette.
func (s *State) ScreenSnapshot() ([]byte, error) {
	return s.capture("vt", false, false, 4094, false)
}

// ViewportSnapshot serialises only the active visible terminal viewport (0,0 to
// cols-1,rows-1), modes, tabstops and cursor state without formatting
// off-screen scrollback or overriding the client's 256-colour palette.
func (s *State) ViewportSnapshot() ([]byte, error) {
	return s.capture("vt", false, false, 4094, true)
}

func (s *State) setActiveScreenSelection(ctx context.Context, formatter uint32) (func(), error) {
	noop := func() {}
	if s.cols == 0 || s.rows == 0 {
		return noop, nil
	}
	pointABI, okP := s.abi.Types["GhosttyPoint"]
	selABI, okS := s.abi.Types["GhosttySelection"]
	if !okP || !okS || pointABI.Size == 0 || selABI.Size == 0 {
		return noop, errors.New("missing Ghostty selection ABI")
	}
	activeTag, err := s.abi.value("GhosttyPointTag", "ACTIVE")
	if err != nil {
		return noop, err
	}
	tagField, err := s.abi.field("GhosttyPoint", "tag")
	if err != nil {
		return noop, err
	}
	valField, err := s.abi.field("GhosttyPoint", "value")
	if err != nil {
		return noop, err
	}
	coordField, err := s.abi.field("GhosttyPointValue", "coordinate")
	if err != nil {
		return noop, err
	}
	xField, err := s.abi.field("GhosttyPointCoordinate", "x")
	if err != nil {
		return noop, err
	}
	yField, err := s.abi.field("GhosttyPointCoordinate", "y")
	if err != nil {
		return noop, err
	}
	startField, err := s.abi.field("GhosttySelection", "start")
	if err != nil {
		return noop, err
	}
	endField, err := s.abi.field("GhosttySelection", "end")
	if err != nil {
		return noop, err
	}
	selOpt, err := s.abi.value("GhosttyFormatterOption", "SELECTION")
	if err != nil {
		return noop, err
	}

	ptPtr, err := s.alloc(ctx, pointABI.Size)
	if err != nil {
		return noop, err
	}
	defer s.free(ctx, ptPtr, pointABI.Size)

	selPtr, err := s.alloc(ctx, selABI.Size)
	if err != nil {
		return noop, err
	}
	cleanup := func() { s.free(ctx, selPtr, selABI.Size) }

	mem := s.module.Memory()
	if rawSel, ok := mem.Read(selPtr, selABI.Size); ok {
		clear(rawSel)
	}
	coordBase := ptPtr + valField.Offset + coordField.Offset
	writePoint := func(col uint16, row uint32, outRef uint32) error {
		if rawPt, ok := mem.Read(ptPtr, pointABI.Size); ok {
			clear(rawPt)
		}
		s.put32(ptPtr+tagField.Offset, uint32(activeTag))
		mem.WriteUint16Le(coordBase+xField.Offset, col)
		s.put32(coordBase+yField.Offset, row)
		return s.result(ctx, "ghostty_terminal_grid_ref", uint64(s.terminal), uint64(ptPtr), uint64(outRef))
	}
	if err := writePoint(0, 0, selPtr+startField.Offset); err != nil {
		cleanup()
		return noop, err
	}
	if err := writePoint(uint16(s.cols-1), s.rows-1, selPtr+endField.Offset); err != nil {
		cleanup()
		return noop, err
	}
	if err := s.result(ctx, "ghostty_formatter_set", uint64(formatter), selOpt, uint64(selPtr)); err != nil {
		cleanup()
		return noop, err
	}
	return cleanup, nil
}

func (s *State) capture(format string, trim, unwrap bool, vtExtras uint32, activeOnly bool) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errors.New("VT terminal closed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	formats := map[string]string{"text": "PLAIN", "vt": "VT", "html": "HTML"}
	kind, ok := formats[format]
	if !ok {
		return nil, errors.New("unsupported capture format")
	}
	emit, err := s.abi.value("GhosttyFormatterFormat", kind)
	if err != nil {
		return nil, err
	}
	if err = s.result(ctx, "ghostty_formatter_terminal_new", 0, uint64(s.scratch), uint64(s.terminal)); err != nil {
		return nil, err
	}
	formatter, err := s.read32(s.scratch)
	if err != nil {
		return nil, err
	}
	defer s.call(ctx, "ghostty_formatter_free", uint64(formatter))
	for key, value := range map[string]uint32{"EMIT": uint32(emit), "TRIM": boolInt(trim), "UNWRAP": boolInt(unwrap)} {
		option, err := s.abi.value("GhosttyFormatterOption", key)
		if err != nil {
			return nil, err
		}
		s.put32(s.scratch, value)
		if err = s.result(ctx, "ghostty_formatter_set", uint64(formatter), option, uint64(s.scratch)); err != nil {
			return nil, err
		}
	}
	if format == "vt" {
		key, _ := s.abi.value("GhosttyFormatterOption", "EXTRAS")
		s.put32(s.scratch, vtExtras)
		if err = s.result(ctx, "ghostty_formatter_set", uint64(formatter), key, uint64(s.scratch)); err != nil {
			return nil, err
		}
	}
	if activeOnly {
		freeSel, selErr := s.setActiveScreenSelection(ctx, formatter)
		if selErr != nil {
			return nil, selErr
		}
		defer freeSel()
	}
	status, err := s.call(ctx, "ghostty_formatter_format_buf", uint64(formatter), 0, 0, uint64(s.scratch))
	if err != nil {
		return nil, err
	}
	if int32(status) != 0 && int32(status) != -3 {
		return nil, fmt.Errorf("measure capture: Ghostty status %d", int32(status))
	}
	required, err := s.read32(s.scratch)
	if err != nil {
		return nil, err
	}
	if required > MaxCapture {
		return nil, ErrCaptureLimit
	}
	if required == 0 {
		return []byte{}, nil
	}
	ptr, err := s.alloc(ctx, required)
	if err != nil {
		return nil, err
	}
	defer s.free(ctx, ptr, required)
	if err = s.result(ctx, "ghostty_formatter_format_buf", uint64(formatter), uint64(ptr), uint64(required), uint64(s.scratch)); err != nil {
		return nil, err
	}
	length, err := s.read32(s.scratch)
	if err != nil || length > required {
		return nil, errors.New("invalid capture length")
	}
	raw, ok := s.module.Memory().Read(ptr, length)
	if !ok {
		return nil, errors.New("invalid capture memory")
	}
	result := append([]byte(nil), raw...)
	if format == "html" {
		sanitized, err := sanitizeHTML(result)
		if err != nil {
			return nil, err
		}
		if len(sanitized) > MaxCapture {
			return nil, ErrCaptureLimit
		}
		return sanitized, nil
	}
	return result, nil
}
func boolInt(value bool) uint32 {
	if value {
		return 1
	}
	return 0
}
func (s *State) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	s.runtime.Close(context.Background())
}

// TerminalColors matches the active browser terminal's palette. rexweb uses it
// only to answer PTY terminal-colour queries; rendered colours remain client-side.
type TerminalColors struct {
	Foreground string   `json:"foreground"`
	Background string   `json:"background"`
	Palette    []string `json:"palette"`
}

func DefaultTerminalColors() TerminalColors {
	return TerminalColors{
		Foreground: "#8b949e",
		Background: "#0d1117",
		Palette:    []string{"#12171e", "#f85149", "#3fb950", "#d29922", "#58a6ff", "#bc8cff", "#58a6ff", "#8b949e", "#6e7681", "#f85149", "#3fb950", "#d29922", "#58a6ff", "#bc8cff", "#58a6ff", "#e6edf3"},
	}
}

func (s *State) SetColors(colors TerminalColors) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("VT terminal closed")
	}
	if len(colors.Palette) != 16 {
		return errors.New("terminal palette must contain 16 colours")
	}
	var parsed [18][3]byte
	var err error
	parsed[0], err = rgb(colors.Foreground)
	if err != nil {
		return err
	}
	parsed[1], err = rgb(colors.Background)
	if err != nil {
		return err
	}
	for index, value := range colors.Palette {
		parsed[index+2], err = rgb(value)
		if err != nil {
			return err
		}
	}
	typeInfo, ok := s.abi.Types["GhosttyColorRgb"]
	if !ok || typeInfo.Size == 0 {
		return errors.New("invalid Ghostty colour ABI")
	}
	rField, err := s.abi.field("GhosttyColorRgb", "r")
	if err != nil {
		return err
	}
	gField, err := s.abi.field("GhosttyColorRgb", "g")
	if err != nil {
		return err
	}
	bField, err := s.abi.field("GhosttyColorRgb", "b")
	if err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	setRGB := func(option string, colour [3]byte) error {
		key, err := s.abi.value("GhosttyTerminalOption", option)
		if err != nil {
			return err
		}
		ptr, err := s.alloc(ctx, typeInfo.Size)
		if err != nil {
			return err
		}
		defer s.free(ctx, ptr, typeInfo.Size)
		memory, ok := s.module.Memory().Read(ptr, typeInfo.Size)
		if !ok {
			return errors.New("colour option memory out of bounds")
		}
		clear(memory)
		memory[rField.Offset], memory[gField.Offset], memory[bField.Offset] = colour[0], colour[1], colour[2]
		return s.result(ctx, "ghostty_terminal_set", uint64(s.terminal), key, uint64(ptr))
	}
	if err := setRGB("COLOR_FOREGROUND", parsed[0]); err != nil {
		return err
	}
	if err := setRGB("COLOR_BACKGROUND", parsed[1]); err != nil {
		return err
	}

	size := uint32(256) * typeInfo.Size
	ptr, err := s.alloc(ctx, size)
	if err != nil {
		return err
	}
	defer s.free(ctx, ptr, size)
	get, err := s.abi.value("GhosttyTerminalData", "COLOR_PALETTE_DEFAULT")
	if err != nil {
		return err
	}
	if err = s.result(ctx, "ghostty_terminal_get", uint64(s.terminal), get, uint64(ptr)); err != nil {
		return err
	}
	memory, ok := s.module.Memory().Read(ptr, size)
	if !ok {
		return errors.New("palette memory out of bounds")
	}
	for index, colour := range parsed[2:] {
		offset := uint32(index) * typeInfo.Size
		memory[offset+rField.Offset], memory[offset+gField.Offset], memory[offset+bField.Offset] = colour[0], colour[1], colour[2]
	}
	key, err := s.abi.value("GhosttyTerminalOption", "COLOR_PALETTE")
	if err != nil {
		return err
	}
	return s.result(ctx, "ghostty_terminal_set", uint64(s.terminal), key, uint64(ptr))
}

func rgb(value string) ([3]byte, error) {
	var result [3]byte
	if len(value) != 7 || value[0] != '#' {
		return result, fmt.Errorf("invalid terminal colour %q", value)
	}
	for i := range 3 {
		var b byte
		for _, digit := range []byte(value[1+i*2 : 3+i*2]) {
			b <<= 4
			switch {
			case digit >= '0' && digit <= '9':
				b += digit - '0'
			case digit >= 'a' && digit <= 'f':
				b += digit - 'a' + 10
			case digit >= 'A' && digit <= 'F':
				b += digit - 'A' + 10
			default:
				return result, fmt.Errorf("invalid terminal colour %q", value)
			}
		}
		result[i] = b
	}
	return result, nil
}
