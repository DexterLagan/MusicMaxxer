#!/usr/bin/env bash
# One-time install of YuE2, SheetSage2, ACE-Step 1.5 and Basic Pitch on an Apple Silicon Mac.
# Safe to re-run: finished steps are skipped.
set -euo pipefail
source "$(dirname "$0")/config.sh"

[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]] || die "This kit targets Apple Silicon macOS."

log "Checking tools"
command -v brew >/dev/null || die "Homebrew is needed: https://brew.sh"
command -v git  >/dev/null || die "git is needed (xcode-select --install)"
command -v ffmpeg >/dev/null || { echo "Installing ffmpeg"; brew install ffmpeg; }
command -v uv >/dev/null || { echo "Installing uv"; brew install uv; }

free_gb=$(df -g "$HOME" | awk 'NR==2 {print $4}')
echo "Free disk on home volume: ${free_gb} GB (about 35 GB needed)"
(( free_gb >= 35 )) || echo "Warning: low disk space. Set WORK_DIR to a bigger volume if downloads fail."

mkdir -p "$ENGINES" "$RESULTS"

log "Hugging Face sign-in (SheetSage2 loads the gated MERT-v2 encoder)"
HF_OK=1
if ! uvx --from 'huggingface-hub[cli]' hf auth whoami >/dev/null 2>&1; then
  if [[ -t 0 ]]; then
    echo "1) Accept the terms at https://huggingface.co/m-a-p/MERT-v2-FullSong"
    echo "2) Paste a read token from https://huggingface.co/settings/tokens below."
    uvx --from 'huggingface-hub[cli]' hf auth login || HF_OK=0
  else
    HF_OK=0
  fi
fi
if [[ $HF_OK == 0 ]]; then
  echo "Not signed in to Hugging Face: skipping the SheetSage2 model prefetch."
  echo "Later, run in Terminal:  uvx --from 'huggingface-hub[cli]' hf auth login"
fi

log "YuE2 (main branch, macOS torch pin 2.14.1)"
[[ -d "$YUE_DIR/.git" ]] || git clone --depth 1 https://github.com/multimodal-art-projection/YuE.git "$YUE_DIR"
(cd "$YUE_DIR" && uv sync)
(cd "$YUE_DIR" && uv run yue2 doctor || echo "yue2 doctor reported a problem; generation may still work, see above.")

log "SheetSage2 transcriber (separate Python 3.11 env)"
if [[ ! -x "$SHEETSAGE_VENV/bin/python" ]]; then
  uv venv -p 3.11 "$SHEETSAGE_VENV"
fi
VIRTUAL_ENV="$SHEETSAGE_VENV" uv pip install \
  torch==2.8.0 torchaudio==2.8.0 transformers==4.45.2 huggingface-hub==0.36.0 \
  safetensors==0.5.3 numpy==1.24.3 scipy==1.13.1 mir_eval==0.8.2 \
  pretty_midi==0.2.10 mido==1.3.3 setuptools==78.1.1 soundfile
# Pre-fetch the pinned model so the first transcription doesn't stall on downloads.
[[ $HF_OK == 1 ]] && "$SHEETSAGE_VENV/bin/python" - <<PY || echo "SheetSage2 prefetch skipped or failed (see above)."
from huggingface_hub import snapshot_download
snapshot_download("m-a-p/SheetSage2", revision="$SHEETSAGE_REV")
print("SheetSage2 ready")
PY

log "Basic Pitch (Spotify) for note-for-note guitar MIDI"
if [[ ! -x "$BASICPITCH_VENV/bin/python" ]]; then
  uv venv -p 3.11 "$BASICPITCH_VENV"
fi
VIRTUAL_ENV="$BASICPITCH_VENV" uv pip install basic-pitch

log "ACE-Step 1.5 (MLX backend on Apple Silicon)"
[[ -d "$ACE_DIR/.git" ]] || git clone --depth 1 https://github.com/ACE-Step/ACE-Step-1.5.git "$ACE_DIR"
(cd "$ACE_DIR" && uv sync)

log "Setup finished"
echo "Models for YuE2 and ACE-Step download on first use (several GB each)."
echo "Next: ./run_all.sh \"/path/to/your guitar track.wav\" \"<style prompt>\""
