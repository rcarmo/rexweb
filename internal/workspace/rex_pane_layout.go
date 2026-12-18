package workspace

import (
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
)

// Layout method schemas from the Rex 1.0.1 reference server. The remaining
// native methods retain their existing revision-12 wire surface.
//
//go:embed rex_pane_help.json
var rexPaneHelp []byte

func serveRexPaneHelp(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(rexPaneHelp)
}

// Validate the prefixed ID syntax used by the reference wire API, without
// resolving labels or suffixes here (the official CLI calls target.resolve).
func rexPaneID(id, kind string) error {
	prefix := kind + ":"
	value, ok := strings.CutPrefix(id, prefix)
	if !ok {
		return fmt.Errorf("%s ID must start with %q: %q", kind, prefix, id)
	}
	switch len(value) {
	case 45:
		if !strings.EqualFold(value[:9], "urn:uuid:") {
			return fmt.Errorf("invalid %s ID UUID: invalid urn prefix: %q", kind, value[:9])
		}
		value = value[9:]
	case 38:
		value = value[1:37]
	}
	switch len(value) {
	case 36:
		if value[8] != '-' || value[13] != '-' || value[18] != '-' || value[23] != '-' {
			return fmt.Errorf("invalid %s ID UUID: invalid UUID format", kind)
		}
		value = value[:8] + value[9:13] + value[14:18] + value[19:23] + value[24:]
	case 32:
	default:
		return fmt.Errorf("invalid %s ID UUID: invalid UUID length: %d", kind, len(value))
	}
	if _, err := hex.DecodeString(value); err != nil {
		return fmt.Errorf("invalid %s ID UUID: invalid UUID format", kind)
	}
	return nil
}

func parseRexPaneAction(method string, payload json.RawMessage) (action, error) {
	var a action
	var raw map[string]json.RawMessage
	if json.Unmarshal(payload, &raw) != nil {
		return a, invalid("arguments")
	}
	required := []string{"session_id"}
	switch method {
	case "session.move_block":
		a.Op = "move-block"
		required = append(required, "block_id", "anchor_block_id")
	case "session.swap_blocks":
		a.Op = "swap-blocks"
		required = append(required, "block_id", "other_block_id")
	default:
		a.Op = "zoom-block"
	}
	var absent []string
	for _, key := range required {
		if raw[key] == nil {
			absent = append(absent, key)
		}
	}
	if len(absent) != 0 {
		return a, layoutError(400, fmt.Sprintf("validating input: validating root: required: missing properties: %q", absent))
	}
	input := struct {
		Session   *string `json:"session_id"`
		Block     *string `json:"block_id"`
		Anchor    *string `json:"anchor_block_id"`
		Other     *string `json:"other_block_id"`
		Window    *string `json:"window_id"`
		Direction *string `json:"direction"`
		Side      *string `json:"side"`
		Ratio     float64 `json:"ratio"`
		Zoom      *bool   `json:"zoom"`
	}{}
	if err := json.Unmarshal(payload, &input); err != nil {
		return a, layoutError(400, "decoding input: "+err.Error())
	}
	if input.Session == nil {
		return a, invalid("session_id")
	}
	if err := rexPaneID(*input.Session, "session"); err != nil {
		return a, layoutError(400, fmt.Sprintf("netapi: decoding args for %q: session_id: %s", method, err))
	}
	a.Session = *input.Session
	// The legacy protocol carries only the fields belonging to the method.
	switch a.Op {
	case "move-block":
		if input.Direction != nil {
			a.Direction = *input.Direction
			if !validDirection(a.Direction) {
				return a, layoutError(400, fmt.Sprintf("decoding input: unknown split direction %q", a.Direction))
			}
		}
		if input.Side != nil {
			a.Side = *input.Side
			if a.Side != "before" && a.Side != "after" {
				return a, layoutError(400, fmt.Sprintf("decoding input: unknown side %q", a.Side))
			}
		}
		if string(raw["ratio"]) == "null" {
			return a, layoutError(400, `validating input: validating root: validating /properties/ratio: type: <invalid reflect.Value> has type "null", want "number"`)
		}
		a.Ratio = input.Ratio
		if input.Anchor == nil {
			return a, layoutError(400, "input: validating: anchor_block_id is required")
		}
	case "swap-blocks":
		if input.Other == nil {
			return a, layoutError(400, "input: validating: other_block_id is required")
		}
	case "zoom-block":
		a.Zoom = input.Zoom
	}
	if input.Block == nil && a.Op != "zoom-block" {
		return a, layoutError(400, "input: validating: block_id is required")
	}
	ids := []struct {
		value *string
		dest  *string
		kind  string
	}{{input.Block, &a.Block, "block"}}
	switch a.Op {
	case "move-block":
		ids = append(ids, struct {
			value *string
			dest  *string
			kind  string
		}{input.Anchor, &a.Anchor, "block"})
	case "swap-blocks":
		ids = append(ids, struct {
			value *string
			dest  *string
			kind  string
		}{input.Other, &a.Other, "block"})
	case "zoom-block":
		ids = append(ids, struct {
			value *string
			dest  *string
			kind  string
		}{input.Window, &a.Window, "window"})
	}
	for _, id := range ids {
		if id.value == nil {
			continue
		}
		if err := rexPaneID(*id.value, id.kind); err != nil {
			return a, layoutError(400, "decoding input: "+err.Error())
		}
		*id.dest = *id.value
	}
	return a, nil
}
