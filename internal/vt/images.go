package vt

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/draw"
	"image/png"
	"sort"
	"time"

	"github.com/tetratelabs/wazero/api"
)

const (
	kittySnapshotCacheBytes  = 48 << 20
	kittySnapshotMaxBytes    = 64 << 20
	eagerOffscreenKittyBytes = 256 << 10
)

type kittyCachedUpload struct {
	width, height, format, pixLen, crc uint32
	wire                               []byte
}

// Decode inside the bounded server VT host without exposing files or network.
func (s *State) decodePNG(ctx context.Context, _ api.Module, _ uint32, allocator, data, length, out uint32) uint32 {
	if length > 16<<20 {
		return 0
	}
	raw, ok := s.module.Memory().Read(data, length)
	if !ok {
		return 0
	}
	input := append([]byte(nil), raw...)
	config, err := png.DecodeConfig(bytes.NewReader(input))
	if err != nil || config.Width <= 0 || config.Height <= 0 || config.Width > 8192 || config.Height > 8192 || int64(config.Width)*int64(config.Height) > 16*1024*1024 {
		return 0
	}
	decoded, err := png.Decode(bytes.NewReader(input))
	if err != nil {
		return 0
	}
	var pix []byte
	if nrgba, ok := decoded.(*image.NRGBA); ok && nrgba.Rect.Min == (image.Point{}) && nrgba.Stride == config.Width*4 {
		pix = nrgba.Pix[:config.Width*config.Height*4]
	} else {
		rgba := image.NewNRGBA(image.Rect(0, 0, config.Width, config.Height))
		draw.Draw(rgba, rgba.Bounds(), decoded, decoded.Bounds().Min, draw.Src)
		pix = rgba.Pix
	}
	pointer, err := s.call(ctx, "ghostty_alloc", uint64(allocator), uint64(len(pix)))
	if err != nil || pointer == 0 {
		return 0
	}
	if !s.module.Memory().Write(uint32(pointer), pix) {
		s.call(ctx, "ghostty_free", uint64(allocator), pointer, uint64(len(pix)))
		return 0
	}
	s.put32(s.member(out, "GhosttySysImage", "width"), uint32(config.Width))
	s.put32(s.member(out, "GhosttySysImage", "height"), uint32(config.Height))
	s.put32(s.member(out, "GhosttySysImage", "data"), uint32(pointer))
	s.put32(s.member(out, "GhosttySysImage", "data_len"), uint32(len(pix)))
	return 1
}

func (s *State) scanKittyIDs(data []byte) {
	if s.kittyMode == 0 && bytes.IndexByte(data, 0x1b) < 0 {
		return
	}
	for _, b := range data {
		switch s.kittyMode {
		case 0:
			if b == 0x1b {
				s.kittyMode = 1
			}
		case 1:
			if b == '_' {
				s.kittyMode = 2
			} else if b != 0x1b {
				s.kittyMode = 0
			}
		case 2:
			if b == 'G' {
				s.kittyMode = 3
				s.kittyLen = 0
			} else if b == 0x1b {
				s.kittyMode = 1
			} else {
				s.kittyMode = 0
			}
		case 3:
			if b == ';' || b == 0x1b {
				s.recordKittyHeader(s.kittyHead[:s.kittyLen])
				if b == 0x1b {
					s.kittyMode = 1
				} else {
					s.kittyMode = 0
				}
			} else if b >= 0x20 && b <= 0x7e && s.kittyLen < len(s.kittyHead) {
				s.kittyHead[s.kittyLen] = b
				s.kittyLen++
			} else {
				s.kittyMode = 0
			}
		}
	}
}

func (s *State) recordKittyHeader(header []byte) {
	for len(header) > 0 {
		part := header
		if comma := bytes.IndexByte(header, ','); comma >= 0 {
			part, header = header[:comma], header[comma+1:]
		} else {
			header = nil
		}
		if len(part) <= 2 || part[0] != 'i' || part[1] != '=' {
			continue
		}
		var value uint64
		valid := true
		for _, ch := range part[2:] {
			if ch < '0' || ch > '9' {
				valid = false
				break
			}
			value = value*10 + uint64(ch-'0')
			if value > 0xffffffff {
				valid = false
				break
			}
		}
		if !valid || value == 0 {
			continue
		}
		id := uint32(value)
		found := -1
		for idx, existing := range s.kittyIDs {
			if existing == id {
				found = idx
				break
			}
		}
		if found >= 0 {
			copy(s.kittyIDs[found:], s.kittyIDs[found+1:])
			s.kittyIDs[len(s.kittyIDs)-1] = id
		} else if len(s.kittyIDs) >= 256 {
			copy(s.kittyIDs, s.kittyIDs[1:])
			s.kittyIDs[len(s.kittyIDs)-1] = id
		} else {
			s.kittyIDs = append(s.kittyIDs, id)
		}
	}
}

type kittyPlacement struct {
	imageID, placementID               uint32
	xOff, yOff, srcX, srcY, srcW, srcH uint32
	cols, rows, gridCols, gridRows     uint32
	rSrcX, rSrcY, rSrcW, rSrcH         uint32
	z, viewCol, viewRow                int32
	virtual, visible                   bool
}

// KittySnapshot serialises active Kitty graphics images and placements from the
// authoritative VT state as standard Kitty APC sequences so browser resets and
// handoffs recover inline images whose original uploads aged out of history.
func (s *State) KittySnapshot() ([]byte, error) {
	imm, def, err := s.KittySnapshotSplit()
	if err != nil || len(def) == 0 {
		return imm, err
	}
	combined := make([]byte, 0, len(imm)+len(def))
	combined = append(combined, imm...)
	combined = append(combined, def...)
	return combined, nil
}

// KittySnapshotSplit separates viewport-visible Kitty uploads and placements
// (sent before ready so visible images paint immediately) from large off-screen
// cached image uploads (streamed after ready so megabytes of scrolled-past
// renders never block initial viewport paint).
func (s *State) KittySnapshotSplit() ([]byte, []byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, nil, errors.New("VT terminal closed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	graphicsKey, err := s.abi.value("GhosttyTerminalData", "KITTY_GRAPHICS")
	if err != nil {
		return nil, nil, err
	}
	s.put32(s.scratch, 0)
	if s.result(ctx, "ghostty_terminal_get", uint64(s.terminal), graphicsKey, uint64(s.scratch)) != nil {
		return nil, nil, nil
	}
	graphics, err := s.read32(s.scratch)
	if err != nil || graphics == 0 {
		return nil, nil, nil
	}

	const infoType = "GhosttyKittyGraphicsPlacementRenderInfo"
	infoABI, ok := s.abi.Types[infoType]
	if !ok || infoABI.Size == 0 {
		return nil, nil, errors.New("missing Ghostty placement render info ABI")
	}
	workSize := 32 + infoABI.Size
	work, err := s.alloc(ctx, workSize)
	if err != nil {
		return nil, nil, err
	}
	defer s.free(ctx, work, workSize)
	iterSlot := work
	valSlot := work + 8
	infoPtr := work + 32

	s.put32(iterSlot, 0)
	if err := s.result(ctx, "ghostty_kitty_graphics_placement_iterator_new", 0, uint64(iterSlot)); err != nil {
		return nil, nil, err
	}
	iter, err := s.read32(iterSlot)
	if err != nil || iter == 0 {
		return nil, nil, errors.New("Ghostty did not create placement iterator")
	}
	defer s.call(ctx, "ghostty_kitty_graphics_placement_iterator_free", uint64(iter))

	iterKey, err := s.abi.value("GhosttyKittyGraphicsData", "PLACEMENT_ITERATOR")
	if err != nil {
		return nil, nil, err
	}
	s.put32(valSlot, iter)
	if err := s.result(ctx, "ghostty_kitty_graphics_get", uint64(graphics), iterKey, uint64(valSlot)); err != nil {
		return nil, nil, err
	}

	mem := s.module.Memory()
	pget := func(name string) (uint32, bool) {
		key, err := s.abi.value("GhosttyKittyGraphicsPlacementData", name)
		if err != nil {
			return 0, false
		}
		s.put32(valSlot, 0)
		if s.result(ctx, "ghostty_kitty_graphics_placement_get", uint64(iter), key, uint64(valSlot)) != nil {
			return 0, false
		}
		v, err := s.read32(valSlot)
		return v, err == nil
	}

	var placements []kittyPlacement
	for len(placements) < 4096 {
		next, err := s.call(ctx, "ghostty_kitty_graphics_placement_next", uint64(iter))
		if err != nil || next == 0 {
			break
		}
		imageID, ok := pget("IMAGE_ID")
		if !ok || imageID == 0 {
			continue
		}
		imgHandle, err := s.call(ctx, "ghostty_kitty_graphics_image", uint64(graphics), uint64(imageID))
		if err != nil || uint32(imgHandle) == 0 {
			continue
		}
		placementID, _ := pget("PLACEMENT_ID")
		virtRaw, _ := pget("IS_VIRTUAL")
		xOff, _ := pget("X_OFFSET")
		yOff, _ := pget("Y_OFFSET")
		srcX, _ := pget("SOURCE_X")
		srcY, _ := pget("SOURCE_Y")
		srcW, _ := pget("SOURCE_WIDTH")
		srcH, _ := pget("SOURCE_HEIGHT")
		cols, _ := pget("COLUMNS")
		rows, _ := pget("ROWS")
		zRaw, _ := pget("Z")
		item := kittyPlacement{
			imageID:     imageID,
			placementID: placementID,
			virtual:     (virtRaw & 0xff) != 0,
			xOff:        xOff,
			yOff:        yOff,
			srcX:        srcX,
			srcY:        srcY,
			srcW:        srcW,
			srcH:        srcH,
			cols:        cols,
			rows:        rows,
			z:           int32(zRaw),
		}
		if !item.virtual {
			if rawInfo, ok := mem.Read(infoPtr, infoABI.Size); ok {
				clear(rawInfo)
			}
			s.put32(s.member(infoPtr, infoType, "size"), infoABI.Size)
			if s.result(ctx, "ghostty_kitty_graphics_placement_render_info", uint64(iter), imgHandle, uint64(s.terminal), uint64(infoPtr)) == nil {
				visByte, _ := mem.ReadByte(s.member(infoPtr, infoType, "viewport_visible"))
				item.visible = visByte != 0
				vc, _ := s.read32(s.member(infoPtr, infoType, "viewport_col"))
				vr, _ := s.read32(s.member(infoPtr, infoType, "viewport_row"))
				item.viewCol, item.viewRow = int32(vc), int32(vr)
				item.gridCols, _ = s.read32(s.member(infoPtr, infoType, "grid_cols"))
				item.gridRows, _ = s.read32(s.member(infoPtr, infoType, "grid_rows"))
				item.rSrcX, _ = s.read32(s.member(infoPtr, infoType, "source_x"))
				item.rSrcY, _ = s.read32(s.member(infoPtr, infoType, "source_y"))
				item.rSrcW, _ = s.read32(s.member(infoPtr, infoType, "source_width"))
				item.rSrcH, _ = s.read32(s.member(infoPtr, infoType, "source_height"))
			}
		}
		placements = append(placements, item)
	}

	sort.Slice(placements, func(i, j int) bool {
		a, b := placements[i], placements[j]
		if a.virtual != b.virtual {
			return a.virtual
		}
		if a.z != b.z {
			return a.z < b.z
		}
		if a.viewRow != b.viewRow {
			return a.viewRow < b.viewRow
		}
		if a.viewCol != b.viewCol {
			return a.viewCol < b.viewCol
		}
		if a.imageID != b.imageID {
			return a.imageID < b.imageID
		}
		return a.placementID < b.placementID
	})

	seenIDs := make(map[uint32]uint32)
	pruned := s.kittyIDs[:0]
	for _, id := range s.kittyIDs {
		h, err := s.call(ctx, "ghostty_kitty_graphics_image", uint64(graphics), uint64(id))
		if err == nil && uint32(h) != 0 {
			pruned = append(pruned, id)
			seenIDs[id] = uint32(h)
		}
	}
	s.kittyIDs = pruned

	var liveIDs []uint32
	placedIDs := make(map[uint32]bool, len(placements))
	visibleIDs := make(map[uint32]bool, len(placements))
	addedIDs := make(map[uint32]bool, len(seenIDs)+len(placements))
	// Always prioritise viewport-visible / virtual placements before off-screen ones.
	for _, p := range placements {
		h, ok := seenIDs[p.imageID]
		if !ok {
			callH, err := s.call(ctx, "ghostty_kitty_graphics_image", uint64(graphics), uint64(p.imageID))
			if err != nil || uint32(callH) == 0 {
				continue
			}
			h = uint32(callH)
			seenIDs[p.imageID] = h
		}
		placedIDs[p.imageID] = true
		if p.visible || p.virtual {
			visibleIDs[p.imageID] = true
			if !addedIDs[p.imageID] {
				addedIDs[p.imageID] = true
				liveIDs = append(liveIDs, p.imageID)
			}
		}
	}
	for _, p := range placements {
		if placedIDs[p.imageID] && !addedIDs[p.imageID] {
			addedIDs[p.imageID] = true
			liveIDs = append(liveIDs, p.imageID)
		}
	}
	// Append unplaced cached images from most-recently-used to oldest.
	for i := len(s.kittyIDs) - 1; i >= 0; i-- {
		id := s.kittyIDs[i]
		if !addedIDs[id] {
			addedIDs[id] = true
			liveIDs = append(liveIDs, id)
		}
	}
	for id, cached := range s.kittyCache {
		if _, ok := seenIDs[id]; !ok {
			s.kittyCacheBytes -= len(cached.wire)
			delete(s.kittyCache, id)
		}
	}
	if len(liveIDs) == 0 {
		return nil, nil, nil
	}

	fmtRGB, err := s.abi.value("GhosttyKittyImageFormat", "RGB")
	if err != nil {
		return nil, nil, err
	}
	fmtRGBA, err := s.abi.value("GhosttyKittyImageFormat", "RGBA")
	if err != nil {
		return nil, nil, err
	}
	fmtGrayAlpha, err := s.abi.value("GhosttyKittyImageFormat", "GRAY_ALPHA")
	if err != nil {
		return nil, nil, err
	}
	fmtGray, err := s.abi.value("GhosttyKittyImageFormat", "GRAY")
	if err != nil {
		return nil, nil, err
	}
	strPtrField, err := s.abi.field("GhosttyString", "ptr")
	if err != nil {
		return nil, nil, err
	}
	strLenField, err := s.abi.field("GhosttyString", "len")
	if err != nil {
		return nil, nil, err
	}
	iget := func(handle, key uint32) (uint32, bool) {
		s.put32(valSlot, 0)
		if s.result(ctx, "ghostty_kitty_graphics_image_get", uint64(handle), uint64(key), uint64(valSlot)) != nil {
			return 0, false
		}
		v, err := s.read32(valSlot)
		return v, err == nil
	}
	wKey, err := s.abi.value("GhosttyKittyGraphicsImageData", "WIDTH")
	if err != nil {
		return nil, nil, err
	}
	hKey, err := s.abi.value("GhosttyKittyGraphicsImageData", "HEIGHT")
	if err != nil {
		return nil, nil, err
	}
	fKey, err := s.abi.value("GhosttyKittyGraphicsImageData", "FORMAT")
	if err != nil {
		return nil, nil, err
	}
	pKey, err := s.abi.value("GhosttyKittyGraphicsImageData", "PIXELS")
	if err != nil {
		return nil, nil, err
	}

	var out, deferredOut bytes.Buffer
	out.WriteString("\x1b_Ga=d,d=A,q=2\x1b\\")
	eagerOffscreenUsed := 0
	writeUpload := func(id uint32, wire []byte) {
		if visibleIDs[id] || eagerOffscreenUsed+len(wire) <= eagerOffscreenKittyBytes {
			if !visibleIDs[id] {
				eagerOffscreenUsed += len(wire)
			}
			out.Write(wire)
		} else {
			deferredOut.Write(wire)
		}
	}

	uploaded := make(map[uint32]bool, len(liveIDs))
	var zbuf, wireBuf bytes.Buffer
	var zw *zlib.Writer
	var rgbBuf []byte
	for _, id := range liveIDs {
		handle := seenIDs[id]
		width, okW := iget(handle, uint32(wKey))
		height, okH := iget(handle, uint32(hKey))
		format, okF := iget(handle, uint32(fKey))
		if !okW || !okH || !okF || width == 0 || height == 0 {
			continue
		}
		s.put32(valSlot+strPtrField.Offset, 0)
		s.put32(valSlot+strLenField.Offset, 0)
		if s.result(ctx, "ghostty_kitty_graphics_image_get", uint64(handle), pKey, uint64(valSlot)) != nil {
			continue
		}
		pixPtr, errP := s.read32(valSlot + strPtrField.Offset)
		pixLen, errL := s.read32(valSlot + strLenField.Offset)
		if errP != nil || errL != nil || pixLen == 0 {
			continue
		}
		raw, ok := mem.Read(pixPtr, pixLen)
		if !ok {
			continue
		}
		crc := crc32.ChecksumIEEE(raw)
		if cached, ok := s.kittyCache[id]; ok && cached.width == width && cached.height == height && cached.format == format && cached.pixLen == pixLen && cached.crc == crc {
			if !visibleIDs[id] && out.Len()+deferredOut.Len()+len(cached.wire) > kittySnapshotMaxBytes {
				continue
			}
			writeUpload(id, cached.wire)
			uploaded[id] = true
			continue
		}

		var kittyFmt int
		var payload []byte
		switch uint64(format) {
		case fmtRGB:
			kittyFmt = 24
			payload = raw
		case fmtRGBA:
			opaque := len(raw) == int(width)*int(height)*4
			for i := 3; opaque && i < len(raw); i += 4 {
				if raw[i] != 0xff {
					opaque = false
				}
			}
			if opaque {
				need := (len(raw) / 4) * 3
				if cap(rgbBuf) < need {
					rgbBuf = make([]byte, need)
				} else {
					rgbBuf = rgbBuf[:need]
				}
				for si, di := 0, 0; si+3 < len(raw); si, di = si+4, di+3 {
					rgbBuf[di], rgbBuf[di+1], rgbBuf[di+2] = raw[si], raw[si+1], raw[si+2]
				}
				kittyFmt = 24
				payload = rgbBuf
			} else {
				kittyFmt = 32
				payload = raw
			}
		case fmtGray:
			kittyFmt = 24
			payload = make([]byte, len(raw)*3)
			for i, v := range raw {
				payload[i*3], payload[i*3+1], payload[i*3+2] = v, v, v
			}
		case fmtGrayAlpha:
			kittyFmt = 32
			payload = make([]byte, (len(raw)/2)*4)
			for i := 0; i+1 < len(raw); i += 2 {
				o := (i / 2) * 4
				v := raw[i]
				payload[o], payload[o+1], payload[o+2], payload[o+3] = v, v, v, raw[i+1]
			}
		default:
			continue
		}

		zbuf.Reset()
		if zw == nil {
			zw, _ = zlib.NewWriterLevel(&zbuf, zlib.BestSpeed)
		} else {
			zw.Reset(&zbuf)
		}
		if _, err := zw.Write(payload); err != nil || zw.Close() != nil {
			continue
		}
		encoded := base64.StdEncoding.EncodeToString(zbuf.Bytes())
		wireBuf.Reset()
		const chunkSize = 4096
		if len(encoded) <= chunkSize {
			fmt.Fprintf(&wireBuf, "\x1b_Ga=t,q=2,i=%d,f=%d,s=%d,v=%d,o=z;%s\x1b\\", id, kittyFmt, width, height, encoded)
		} else {
			for start := 0; start < len(encoded); start += chunkSize {
				end := min(start+chunkSize, len(encoded))
				more := 1
				if end == len(encoded) {
					more = 0
				}
				if start == 0 {
					fmt.Fprintf(&wireBuf, "\x1b_Ga=t,q=2,i=%d,f=%d,s=%d,v=%d,o=z,m=%d;%s\x1b\\", id, kittyFmt, width, height, more, encoded[start:end])
				} else {
					fmt.Fprintf(&wireBuf, "\x1b_Gm=%d;%s\x1b\\", more, encoded[start:end])
				}
			}
		}
		wire := wireBuf.Bytes()
		if !visibleIDs[id] && out.Len()+deferredOut.Len()+len(wire) > kittySnapshotMaxBytes {
			continue
		}
		if len(wire) <= kittySnapshotCacheBytes {
			if prev, exists := s.kittyCache[id]; exists {
				s.kittyCacheBytes -= len(prev.wire)
				delete(s.kittyCache, id)
			}
			for s.kittyCacheBytes+len(wire) > kittySnapshotCacheBytes && len(s.kittyCache) > 0 {
				var victim uint32
				var hasVictim bool
				for cid := range s.kittyCache {
					victim = cid
					hasVictim = true
					if !visibleIDs[cid] {
						break
					}
				}
				if !hasVictim {
					break
				}
				s.kittyCacheBytes -= len(s.kittyCache[victim].wire)
				delete(s.kittyCache, victim)
			}
			if s.kittyCacheBytes+len(wire) <= kittySnapshotCacheBytes {
				if s.kittyCache == nil {
					s.kittyCache = make(map[uint32]kittyCachedUpload)
				}
				copied := append([]byte(nil), wire...)
				s.kittyCache[id] = kittyCachedUpload{
					width: width, height: height, format: format, pixLen: pixLen, crc: crc, wire: copied,
				}
				s.kittyCacheBytes += len(copied)
			}
		}
		writeUpload(id, wire)
		uploaded[id] = true
	}
	if len(uploaded) == 0 {
		return nil, nil, nil
	}

	hasDirect := false
	for _, p := range placements {
		if !uploaded[p.imageID] {
			continue
		}
		if p.virtual {
			fmt.Fprintf(&out, "\x1b_Ga=p,q=2,U=1,i=%d", p.imageID)
			if p.placementID != 0 {
				fmt.Fprintf(&out, ",p=%d", p.placementID)
			}
			if p.cols != 0 {
				fmt.Fprintf(&out, ",c=%d", p.cols)
			}
			if p.rows != 0 {
				fmt.Fprintf(&out, ",r=%d", p.rows)
			}
			out.WriteString("\x1b\\")
		} else if p.visible {
			hasDirect = true
		}
	}

	if hasDirect {
		get16 := func(key string) uint16 {
			sel, err := s.abi.value("GhosttyTerminalData", key)
			if err != nil {
				return 0
			}
			s.put32(s.scratch, 0)
			if s.result(ctx, "ghostty_terminal_get", uint64(s.terminal), sel, uint64(s.scratch)) != nil {
				return 0
			}
			v, _ := mem.ReadUint16Le(s.scratch)
			return v
		}
		curX := get16("CURSOR_X")
		curY := get16("CURSOR_Y")

		originOn := false
		if modeABI, ok := s.abi.Types["GhosttyTerminalModeConfig"]; ok && modeABI.Size <= 24 {
			if sel, err := s.abi.value("GhosttyTerminalData", "MODE"); err == nil {
				if mf, err1 := s.abi.field("GhosttyTerminalModeConfig", "mode"); err1 == nil {
					if vf, err2 := s.abi.field("GhosttyTerminalModeConfig", "value"); err2 == nil {
						if rawMode, ok := mem.Read(valSlot, modeABI.Size); ok {
							clear(rawMode)
						}
						mem.WriteUint16Le(valSlot+mf.Offset, 6)
						if s.result(ctx, "ghostty_terminal_get", uint64(s.terminal), sel, uint64(valSlot)) == nil {
							b, _ := mem.ReadByte(valSlot + vf.Offset)
							originOn = b != 0
						}
					}
				}
			}
		}
		if originOn {
			out.WriteString("\x1b[?6l")
		}

		for _, p := range placements {
			if p.virtual || !p.visible || !uploaded[p.imageID] {
				continue
			}
			col := uint32(max(0, p.viewCol)) + 1
			if p.viewRow >= 0 {
				row := uint32(p.viewRow) + 1
				fmt.Fprintf(&out, "\x1b[%d;%dH\x1b_Ga=p,q=2,C=1,i=%d", row, col, p.imageID)
				if p.placementID != 0 {
					fmt.Fprintf(&out, ",p=%d", p.placementID)
				}
				if p.xOff != 0 {
					fmt.Fprintf(&out, ",X=%d", p.xOff)
				}
				if p.yOff != 0 {
					fmt.Fprintf(&out, ",Y=%d", p.yOff)
				}
				if p.srcX != 0 {
					fmt.Fprintf(&out, ",x=%d", p.srcX)
				}
				if p.srcY != 0 {
					fmt.Fprintf(&out, ",y=%d", p.srcY)
				}
				if p.srcW != 0 {
					fmt.Fprintf(&out, ",w=%d", p.srcW)
				}
				if p.srcH != 0 {
					fmt.Fprintf(&out, ",h=%d", p.srcH)
				}
				if p.cols != 0 {
					fmt.Fprintf(&out, ",c=%d", p.cols)
				}
				if p.rows != 0 {
					fmt.Fprintf(&out, ",r=%d", p.rows)
				}
				if p.z != 0 {
					fmt.Fprintf(&out, ",z=%d", p.z)
				}
				out.WriteString("\x1b\\")
			} else if p.gridRows > uint32(-p.viewRow) && p.rSrcH > 0 {
				cutRows := uint32(-p.viewRow)
				visRows := p.gridRows - cutRows
				dy := uint32((uint64(p.rSrcH) * uint64(cutRows)) / uint64(p.gridRows))
				if dy >= p.rSrcH {
					continue
				}
				srcY := p.rSrcY + dy
				srcH := p.rSrcH - dy
				fmt.Fprintf(&out, "\x1b[1;%dH\x1b_Ga=p,q=2,C=1,i=%d", col, p.imageID)
				if p.placementID != 0 {
					fmt.Fprintf(&out, ",p=%d", p.placementID)
				}
				if p.xOff != 0 {
					fmt.Fprintf(&out, ",X=%d", p.xOff)
				}
				fmt.Fprintf(&out, ",x=%d,y=%d,w=%d,h=%d,c=%d,r=%d", p.rSrcX, srcY, p.rSrcW, srcH, p.gridCols, visRows)
				if p.z != 0 {
					fmt.Fprintf(&out, ",z=%d", p.z)
				}
				out.WriteString("\x1b\\")
			}
		}

		if originOn {
			out.WriteString("\x1b[?6h")
		}
		fmt.Fprintf(&out, "\x1b[%d;%dH", uint32(curY)+1, uint32(curX)+1)
	}

	return out.Bytes(), deferredOut.Bytes(), nil
}
