#!/bin/sh
# Convert a demo MP4 into a looping GIF preview.
# Usage: scripts/demo-gif.sh INPUT.mp4 [OUTPUT.gif]   (default output: INPUT with .gif)
# Environment: DEMO_GIF_FPS (default 5), DEMO_GIF_WIDTH (default: keep the source width),
# DEMO_GIF_COLORS (default 96). Needs ffmpeg.
set -eu
[ $# -ge 1 ] || { echo 'Usage: scripts/demo-gif.sh INPUT.mp4 [OUTPUT.gif]' >&2; exit 1; }
in=$1
out=${2:-${in%.*}.gif}
[ -f "$in" ] || { echo "No such file: $in" >&2; exit 1; }
command -v ffmpeg >/dev/null || { echo 'ffmpeg is required.' >&2; exit 1; }
palette=$(mktemp /tmp/rexweb-gif-palette.XXXXXX.png)
trap 'rm -f "$palette"' EXIT INT TERM
filter="fps=${DEMO_GIF_FPS:-5}"
[ -z "${DEMO_GIF_WIDTH:-}" ] || filter="$filter,scale=$DEMO_GIF_WIDTH:-1:flags=lanczos"
# Two passes (palette, then mapping) keep memory modest; diff_mode limits churn to changed areas.
ffmpeg -hide_banner -loglevel error -y -threads 2 -i "$in" \
  -vf "$filter,palettegen=max_colors=${DEMO_GIF_COLORS:-96}:stats_mode=diff" -frames:v 1 "$palette"
ffmpeg -hide_banner -loglevel error -y -threads 2 -i "$in" -i "$palette" \
  -lavfi "$filter[v];[v][1:v]paletteuse=dither=none:diff_mode=rectangle" -loop 0 "$out"
echo "Wrote $out"
