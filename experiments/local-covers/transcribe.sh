#!/usr/bin/env bash
# Score out a recording: SheetSage2 lead sheet + melody, and Basic Pitch note-for-note MIDI.
#   ./transcribe.sh <results-folder containing source.wav>
set -euo pipefail
source "$(dirname "$0")/config.sh"
OUT="$1"; SRC="$OUT/source.wav"
SCRIPT="$YUE_DIR/skills/yue2-music/instrumental/scripts/transcribe_cover.py"
mkdir -p "$OUT/transcription"
dtype=fp32; [[ "$SHEETSAGE_DEVICE" == cpu ]] || dtype=bf16

run_sheetsage() {  # <task> <folder>
  PYTHONNOUSERSITE=1 "$SHEETSAGE_VENV/bin/python" "$SCRIPT" "$SRC" \
    --output "$OUT/transcription/$2" --task "$1" --revision "$SHEETSAGE_REV" \
    --device "$SHEETSAGE_DEVICE" --dtype "$dtype" --threads "$(sysctl -n hw.perflevel0.physicalcpu 2>/dev/null || echo 8)"
}

echo "Basic Pitch note-for-note MIDI ..."
mkdir -p "$OUT/transcription/basic-pitch"
"$BASICPITCH_VENV/bin/basic-pitch" "$OUT/transcription/basic-pitch" "$SRC" --sonify-midi --save-note-events

echo "SheetSage2 lead sheet (melody + chords) ..."
run_sheetsage full leadsheet
echo "SheetSage2 melody-only score (used by the YuE2 cover) ..."
run_sheetsage melody-full melody


echo
echo "Scores:"
echo "  Lead sheet: $OUT/transcription/leadsheet/score.abc and *.mid"
echo "  Guitar MIDI: $OUT/transcription/basic-pitch/"
echo "Open the .mid files in MuseScore, Logic or GarageBand to check them against the recording."
