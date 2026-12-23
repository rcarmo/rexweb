#!/bin/sh
# Regenerate the score without recording the walkthrough or touching the GIF.
# Usage: scripts/demo-audio.sh [INPUT.mp4]  (requires INPUT.marks.json alongside it)
# Set DEMO_SPEED to the speed used for the picture. The default is 1.5.
set -eu
[ "$#" -le 1 ] || { echo 'Usage: scripts/demo-audio.sh [INPUT.mp4]' >&2; exit 1; }
in=${1:-dist/demo/rexweb-pane-layout-demo-720p.mp4}
marks=${in%.mp4}.marks.json
for file in "$in" "$marks"; do
  [ -f "$file" ] || { echo "No such file: $file" >&2; exit 1; }
done
command -v ffmpeg >/dev/null || { echo 'ffmpeg is required.' >&2; exit 1; }
score_py=${DEMO_SCORE_PYTHON:-/tmp/fm1-venv/bin/python3}
[ -x "$score_py" ] || score_py=python3
name=${in##*/}
out=dist/demo/${name%.mp4}-audio-preview.mp4
mkdir -p dist/demo
scratch=$(mktemp -d dist/demo/.audio.XXXXXX)
trap 'rm -rf "$scratch"' EXIT INT TERM
"$score_py" "$(dirname "$0")/demo-score.py" --marks "$marks" \
  --speed "${DEMO_SPEED:-1.5}" --out "$scratch/score.wav"
ffmpeg -v error -i "$in" -i "$scratch/score.wav" -map 0:v:0 -map 1:a:0 \
  -c:v copy -c:a aac -b:a 192k -ar 48000 -ac 2 -af apad -shortest \
  -movflags +faststart "$scratch/preview.mp4"
mv "$scratch/preview.mp4" "$out"
echo "Wrote $out"
