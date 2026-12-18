#!/bin/sh
# Record the README pane-layout walkthrough against a disposable local server.
# Usage: scripts/demo-video.sh [WIDTHxHEIGHT ...]   (default: 1280x720)
# Needs bin/rexweb (make build), Playwright Chromium and ffmpeg with libx264.
# Writes dist/demo/rexweb-pane-layout-demo-<height>p.mp4 and an 8 fps GIF preview.
set -eu
cd "$(dirname "$0")/.."
[ -x bin/rexweb ] || { echo 'Run make build first.' >&2; exit 1; }
command -v ffmpeg >/dev/null || { echo 'ffmpeg is required.' >&2; exit 1; }
[ $# -gt 0 ] || set -- 1280x720
port=${DEMO_PORT:-8331}
scratch=$(mktemp -d /tmp/rexweb-demo.XXXXXX)
bin/rexweb -mode web -listen "127.0.0.1:$port" -session-socket "$scratch/run/session.sock" -workspace "$scratch/work" 2>"$scratch/server.log" &
pid=$!
trap 'kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; rm -rf "$scratch"' EXIT INT TERM
for _ in $(seq 1 100); do grep -q 'Ready:' "$scratch/server.log" && break; sleep .1; done
grep -q 'Ready:' "$scratch/server.log" || { cat "$scratch/server.log" >&2; exit 1; }
mkdir -p dist/demo
for size in "$@"; do
  case $size in *[!0-9x]*|x*|*x) echo "Invalid size: $size" >&2; exit 1;; esac
  width=${size%x*} height=${size#*x}
  bun scripts/demo-video.ts "http://localhost:$port" "$scratch/work/.tmp" "$scratch/frames-$height" "$size"
  ffmpeg -hide_banner -loglevel error -y -f concat -safe 0 -i "$scratch/frames-$height/list.txt" \
    -vf "fps=30,scale=$width:$height:flags=lanczos,format=yuv420p" -c:v libx264 -preset slow -crf 18 \
    -profile:v high -color_range tv -movflags +faststart "dist/demo/rexweb-pane-layout-demo-${height}p.mp4"
  # Two passes keep GIF encoding within a modest memory budget.
  out="dist/demo/rexweb-pane-layout-demo-${height}p"
  ffmpeg -hide_banner -loglevel error -y -threads 2 -i "$out.mp4" -vf "fps=8,palettegen=max_colors=96:stats_mode=diff" -frames:v 1 "$scratch/palette.png"
  ffmpeg -hide_banner -loglevel error -y -threads 2 -i "$out.mp4" -i "$scratch/palette.png" \
    -lavfi "fps=8[v];[v][1:v]paletteuse=dither=none:diff_mode=rectangle" -loop 0 "$out.gif"
  echo "Wrote $out.mp4 and $out.gif"
done
