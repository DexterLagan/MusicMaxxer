#!/usr/bin/env bash
# YuE2 covers from SheetSage2 scores (MPS). Two takes:
#   melody   : melody only, YuE2 writes new harmony and arrangement ("Reimagine")
#   harmony  : melody + transcribed chords kept (--keep-harmony), closer to the original
#   ./yue2_cover.sh <results-folder>   (needs transcription/ from transcribe.sh)
set -euo pipefail
source "$(dirname "$0")/config.sh"
OUT="$1"; STYLE="$(cat "$OUT/style.txt")"
SKILL="$YUE_DIR/skills/yue2-music/instrumental/scripts/instrumental.py"
rm -rf "$OUT/yue2"; mkdir -p "$OUT/yue2"
failed=0

take() {  # take <name> <abc> [extra prepare flags]
  local name="$1" abc="$2"; shift 2
  [[ -f "$abc" ]] || { echo "No score at $abc; skipping $name"; failed=1; return; }
  echo "== YuE2 $name take"
  "$YUE_DIR/.venv/bin/python" "$SKILL" cover --abc "$abc" --style "$STYLE" --id "$name" \
    --prepare-only --output "$OUT/yue2/prep-$name" "$@" || { failed=1; return; }
  # The skill's own render step is CUDA-only, so render with the core YuE2 CLI on Apple Silicon.
  (cd "$YUE_DIR" && PYTORCH_ENABLE_MPS_FALLBACK=1 uv run yue2 generate \
     --request "$OUT/yue2/prep-$name/prepared/request.json" --device mps --output "$OUT/yue2/render") \
     || { failed=1; return; }
  cp "$OUT/yue2/render/$name/audio.flac" "$OUT/yue2/$name.flac" 2>/dev/null || true
}

take melody  "$OUT/transcription/melody/score.abc"
take harmony "$OUT/transcription/leadsheet/score.abc" --keep-harmony
echo "YuE2 takes: $OUT/yue2/*.flac"
exit $failed
