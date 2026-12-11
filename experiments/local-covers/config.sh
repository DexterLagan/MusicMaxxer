# Shared settings for the local covers smoke test. Sourced by the other scripts.
KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Engines and model caches are large (about 30 GB in total). Override to put them elsewhere.
WORK_DIR="${WORK_DIR:-$HOME/MusicMaxxer-LocalEngines}"
ENGINES="$WORK_DIR/engines"
RESULTS="${RESULTS:-$WORK_DIR/results}"

YUE_DIR="$ENGINES/YuE"
ACE_DIR="$ENGINES/ACE-Step-1.5"
SHEETSAGE_VENV="$ENGINES/.venv-sheetsage2"
BASICPITCH_VENV="$ENGINES/.venv-basic-pitch"

# Pinned upstream revisions (from YuE's skills/yue2-music/instrumental/assets/cover-release.json)
SHEETSAGE_REV="eab522a8168e8b8b8c4856bf8609cd86198f01fe"

# Seconds of the source WAV to use. 0 = whole track. A short clip keeps the first run quick.
CLIP_SECONDS="${CLIP_SECONDS:-90}"
# SheetSage2 is tiny; CPU is the safe default on a Mac. Try SHEETSAGE_DEVICE=mps once it works.
SHEETSAGE_DEVICE="${SHEETSAGE_DEVICE:-cpu}"
# ACE-Step cover strengths to try (1.0 = follow the source closely, 0.2 = loose restyle).
ACE_STRENGTHS="${ACE_STRENGTHS:-0.9 0.6 0.3}"
ACE_PORT="${ACE_PORT:-8001}"

log() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die() { printf '\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }
