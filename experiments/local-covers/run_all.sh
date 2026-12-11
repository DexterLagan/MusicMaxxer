#!/usr/bin/env bash
# Run every smoke test on one guitar recording and collect the results in one folder.
#   ./run_all.sh "/path/to/track.wav" "90s alt-rock full band, warm tape saturation, live drums"
# Each stage keeps going if an earlier one fails, so one broken engine doesn't hide the others.
set -uo pipefail
source "$(dirname "$0")/config.sh"

SRC="${1:-}"; STYLE="${2:-}"
[[ -f "$SRC" ]] || die "Give the path to a WAV file as the first argument."
[[ -n "$STYLE" ]] || die "Give a style prompt as the second argument."

name="$(basename "${SRC%.*}" | tr -c 'A-Za-z0-9_.-' '-' | sed 's/-*$//')"
OUT="$RESULTS/${name}-$(date +%Y%m%d-%H%M)"
mkdir -p "$OUT"
echo "Results go to: $OUT"

log "Preparing the source clip"
if [[ "$CLIP_SECONDS" != 0 ]]; then
  ffmpeg -hide_banner -loglevel error -y -i "$SRC" -t "$CLIP_SECONDS" -ar 48000 "$OUT/source.wav"
else
  ffmpeg -hide_banner -loglevel error -y -i "$SRC" -ar 48000 "$OUT/source.wav"
fi
printf '%s\n' "$STYLE" > "$OUT/style.txt"
{
  echo "# Smoke test: $(basename "$SRC")"
  echo; echo "- Date: $(date)"; echo "- Style: $STYLE"; echo "- Clip: ${CLIP_SECONDS}s (0 = whole track)"
  echo "- Machine: $(sysctl -n machdep.cpu.brand_string), $(( $(sysctl -n hw.memsize) / 1073741824 )) GB"
  echo; echo "| Stage | Result | Seconds |"; echo "|---|---|---:|"
} > "$OUT/summary.md"

stage() {  # stage <label> <script> [args...]
  local label="$1"; shift
  log "$label"
  local t0=$(date +%s)
  if "$@" 2>&1 | tee "$OUT/$(echo "$label" | tr ' /' '__').log"; then status=ok; else status=FAILED; fi
  echo "| $label | $status | $(( $(date +%s) - t0 )) |" >> "$OUT/summary.md"
}

stage "Transcribe" "$KIT_DIR/transcribe.sh" "$OUT"
stage "ACE-Step cover" "$KIT_DIR/ace_cover.sh" "$OUT"
stage "YuE2 cover" "$KIT_DIR/yue2_cover.sh" "$OUT"

log "Done"
cat "$OUT/summary.md"
echo; echo "Listen in: $OUT  (source.wav vs ace-step/*.wav vs yue2/**/audio.flac)"
open "$OUT" 2>/dev/null || true
