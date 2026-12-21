package vt

import (
	"testing"
)

func TestTerminalColorReplies(t *testing.T) {
	state := testState(t)
	err := state.SetColors(TerminalColors{
		Foreground: "#e2e2e7",
		Background: "#28282c",
		Palette:    []string{"#2e3436", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf", "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec"},
	})
	if err != nil {
		t.Fatal(err)
	}
	response, err := state.Feed([]byte("\x1b]10;?\x07\x1b]11;?\x07\x1b]4;1;?\x07\x1b[c"))
	if err != nil {
		t.Fatal(err)
	}
	const expected = "\x1b]10;rgb:e2e2/e2e2/e7e7\a\x1b]11;rgb:2828/2828/2c2c\a\x1b]4;1;rgb:cccc/0000/0000\a\x1b[?62;22c"
	if string(response) != expected {
		t.Fatalf("unexpected terminal colour replies: %q", response)
	}
}

func TestDefaultTerminalColorReplies(t *testing.T) {
	state := testState(t)
	response, err := state.Feed([]byte("\x1b]10;?\x07\x1b]11;?\x07\x1b]4;1;?\x07\x1b[c"))
	if err != nil {
		t.Fatal(err)
	}
	const expected = "\x1b]10;rgb:8b8b/9494/9e9e\a\x1b]11;rgb:0d0d/1111/1717\a\x1b]4;1;rgb:f8f8/5151/4949\a\x1b[?62;22c"
	if string(response) != expected {
		t.Fatalf("unexpected default replies: %q", response)
	}
}

func TestTerminalColorValidation(t *testing.T) {
	state := testState(t)
	valid := make([]string, 16)
	for i := range valid {
		valid[i] = "#000000"
	}
	for _, colors := range []TerminalColors{
		{Foreground: "#fff", Background: "#000000", Palette: valid},
		{Foreground: "#ffffff", Background: "nope", Palette: valid},
		{Foreground: "#ffffff", Background: "#000000", Palette: valid[:15]},
	} {
		if state.SetColors(colors) == nil {
			t.Fatalf("accepted invalid terminal colours: %+v", colors)
		}
	}
}

func testState(t *testing.T) *State {
	t.Helper()
	engine := testEngine(t)
	state, err := engine.NewTerminal(t.Context(), 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { state.Close(); engine.Close() })
	return state
}
