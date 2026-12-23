#!/bin/sh
# Record the README pane-layout walkthrough against a disposable local server.
# Usage: scripts/demo-video.sh [WIDTHxHEIGHT ...]   (default: 1280x720)
# Needs bin/rexweb (make build), Playwright Chromium and ffmpeg with libx264.
# Writes dist/demo/rexweb-pane-layout-demo-<height>p.mp4 and a GIF preview. Both play at
# 1.5x real time (DEMO_SPEED); scripts/demo-gif.sh makes the GIF (5 fps by default).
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
  speed=${DEMO_SPEED:-1.5}
  bun scripts/demo-video.ts "http://localhost:$port" "$scratch/work/.tmp" "$scratch/frames-$height" "$size"
  fm1_emu=${FM1_EMU:-/persistent/tools/fm1/fm1-live}
  shrub_presets=${SHRUB_PRESETS_FWSC:-/persistent/tools/fm1/SHRUB-presets.fwsc}
  score_py=${DEMO_SCORE_PYTHON:-/tmp/fm1-venv/bin/python3}
  [ -x "$score_py" ] || score_py=python3
  audio_wav=""
  if [ "${DEMO_NO_AUDIO:-0}" != "1" ] && [ -x "$fm1_emu" ] && [ -f "$shrub_presets" ]; then
    audio_wav="$scratch/frames-$height/soundtrack.wav"
    "$score_py" scripts/demo-score.py \
      --marks "$scratch/frames-$height/marks.json" \
      --speed "$speed" \
      --emu "$fm1_emu" \
      --preset-fwsc "$shrub_presets" \
      --out "$audio_wav"
  fi
  out="dist/demo/rexweb-pane-layout-demo-${height}p"
  if [ -n "$audio_wav" ]; then
    ffmpeg -hide_banner -loglevel error -y \
      -f concat -safe 0 -i "$scratch/frames-$height/list.txt" \
      -i "$audio_wav" \
      -filter:v "setpts=PTS/$speed,fps=30,scale=$width:$height:flags=lanczos,format=yuv420p" \
      -c:v libx264 -preset slow -crf 18 -profile:v high -color_range tv \
      -c:a aac -b:a 192k -ar 48000 -ac 2 -shortest \
      -movflags +faststart "$out.mp4"
  else
    ffmpeg -hide_banner -loglevel error -y \
      -f concat -safe 0 -i "$scratch/frames-$height/list.txt" \
      -vf "setpts=PTS/$speed,fps=30,scale=$width:$height:flags=lanczos,format=yuv420p" \
      -c:v libx264 -preset slow -crf 18 -profile:v high -color_range tv \
      -movflags +faststart "$out.mp4"
  fi
  cp "$scratch/frames-$height/marks.json" "$out.marks.json"
  sh scripts/demo-gif.sh "$out.mp4" "$out.gif" >/dev/null
  echo "Wrote $out.mp4 and $out.gif"
done
