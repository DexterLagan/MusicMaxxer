# Local covers smoke test (Apple Silicon)

A throwaway test kit, not part of the app. It answers one question before any UI work:
**do local models give usable covers and scores of a real guitar recording on this Mac?**

It runs three things on one WAV and puts everything in a single results folder:

| Test | Engine | What it shows |
|---|---|---|
| Remaster | ACE-Step 1.5 SFT `cover` / `cover-nofsq` on MPS, melody retention 0.25–0.7 | How close an audio-conditioned restyle stays to your take |
| Reimagine | SheetSage2 score → YuE2 (MPS), melody-only and keep-harmony takes | YuE2's score-based cover: your tune, new arrangement |
| Transcribe | SheetSage2 lead sheet + Basic Pitch | Scores you can open in MuseScore/Logic for other instruments |

## 1. Install (once, about 30–60 min, about 35 GB)

```bash
cd experiments/local-covers
./setup.sh
```

No Hugging Face account is needed: all models are public.
Everything installs under `~/MusicMaxxer-LocalEngines` (set `WORK_DIR=/elsewhere` to move it).

## 2. Run on one track

Any format ffmpeg reads works (WAV, MP3, FLAC, AIFF); it is converted to a 48 kHz WAV clip first.

```bash
./run_all.sh "$HOME/Desktop/<your folder>/<track>.wav" \
  "90s alternative rock, full band, warm tape saturation, live drums, electric bass"
```

By default only the first 90 seconds are used, to keep the first run short. Use `CLIP_SECONDS=0` for the whole track.
The first run also downloads model weights, so it's slower than later runs.

Results open in Finder:

- `source.wav`: the clip that was used
- `ace-step/A…D-*.wav`: Remaster takes, from least (A) to most (D) source retention
- `yue2/melody.flac`, `yue2/harmony.flac`: YuE2 takes
- `transcription/*/*-preview.wav`: plain-synth playback of what SheetSage2 heard (if this doesn't sound like your song, YuE2 can't either)
- `transcription/leadsheet/*.mid` and `score.abc`: melody + chords
- `transcription/basic-pitch/*.mid`: note-for-note guitar
- `summary.md`: pass/fail and time per stage. Logs sit beside it.

Single stages can be re-run on an existing results folder: `./ace_cover.sh <folder>`, `./yue2_cover.sh <folder>`, `./transcribe.sh <folder>`.

## Known risks

- ACE-Step's REST API on Mac uses the MLX DiT, which ignores `cover_noise_strength` (melody retention). The kit therefore runs ACE-Step in-process on PyTorch/MPS (`ace_cover.py`). Override the model with `ACE_MODEL=acestep-v15-turbo` for speed.

- YuE2 on MPS is officially "experimental, acceptance pending". The pinned torch 2.14.1 contains the known MPS attention fixes.
- The YuE2 skill's own render step is CUDA-only, so `yue2_cover.sh` uses the skill only to prepare the score and renders with the core `yue2` CLI.
- SheetSage2 is only documented on CUDA. It runs on CPU here (`SHEETSAGE_DEVICE=mps` to try the GPU).
- If any stage fails, the others still run. Send `summary.md` and the stage's `.log`.
