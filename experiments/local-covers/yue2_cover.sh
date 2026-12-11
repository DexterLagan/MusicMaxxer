#!/usr/bin/env bash
# YuE2 "Reimagine": transcribed melody -> instrumental score -> new performance in the given style (MPS).
#   ./yue2_cover.sh <results-folder>   (needs transcription/melody/score.abc from transcribe.sh)
set -euo pipefail
source "$(dirname "$0")/config.sh"
OUT="$1"; STYLE="$(cat "$OUT/style.txt")"
ABC="$OUT/transcription/melody/score.abc"
[[ -f "$ABC" ]] || die "No melody score at $ABC; run transcribe.sh first."
SKILL="$YUE_DIR/skills/yue2-music/instrumental/scripts/instrumental.py"
rm -rf "$OUT/yue2/prep"; mkdir -p "$OUT/yue2"

# The skill's CPU-only preparation: move the melody to the instrument part, drop chords, build the request.
"$YUE_DIR/.venv/bin/python" "$SKILL" cover --abc "$ABC" --style "$STYLE" --id cover \
  --prepare-only --output "$OUT/yue2/prep"

# The skill's own render step is CUDA-only, so render with the core YuE2 CLI on Apple Silicon.
cd "$YUE_DIR"
PYTORCH_ENABLE_MPS_FALLBACK=1 uv run yue2 generate --request "$OUT/yue2/prep/prepared/request.json" \
  --device mps --output "$OUT/yue2/render"
echo "YuE2 cover: $OUT/yue2/render/cover/"
