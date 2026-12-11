#!/usr/bin/env bash
# ACE-Step 1.5 "Remaster": audio-conditioned cover variants (see ace_cover.py for why in-process).
#   ./ace_cover.sh <results-folder containing source.wav and style.txt>
set -euo pipefail
source "$(dirname "$0")/config.sh"
OUT="$1"; STYLE="$(cat "$OUT/style.txt")"
rm -rf "$OUT/ace-step"; mkdir -p "$OUT/ace-step"
cd "$ACE_DIR"
ACESTEP_PROJECT_ROOT="$ACE_DIR" PYTORCH_ENABLE_MPS_FALLBACK=1 TOKENIZERS_PARALLELISM=false \
  uv run python "$KIT_DIR/ace_cover.py" "$OUT/source.wav" "$STYLE" "$OUT/ace-step"
