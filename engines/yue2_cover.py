#!/usr/bin/env python3
"""MusicMaxxer's bridge to a local YuE2 install, for the Cover tab.

Rust runs this file with the YuE2 environment's Python and reads one JSON object per
line from stdout. Heavy tools write to <workdir>/engine.log, never to stdout.

  status --engines-root ROOT
      {"ok": bool, "missing": [...], "root": ROOT}
  cover --engines-root ROOT --source FILE --style TEXT --workdir DIR [options]
      {"event": "stage", "stage": ID, "label": TEXT}   (several)
      {"event": "done", ...}  or  {"event": "error", "message": TEXT}

The engines folder is the one the smoke-test kit installs
(experiments/local-covers/setup.sh): ROOT/engines/YuE with its .venv, and
ROOT/engines/.venv-sheetsage2. Standard library only.
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

# SheetSage2 snapshot pinned by YuE2's instrumental cover recipe.
SHEETSAGE_REVISION = "eab522a8168e8b8b8c4856bf8609cd86198f01fe"


def emit(**event):
    print(json.dumps(event, ensure_ascii=False), flush=True)


def layout(root: Path) -> dict:
    engines = root / "engines"
    yue = engines / "YuE"
    scripts = yue / "skills/yue2-music/instrumental/scripts"
    return {
        "yue": yue,
        "yue_python": yue / ".venv/bin/python",
        "yue_cli": yue / ".venv/bin/yue2",
        "instrumental": scripts / "instrumental.py",
        "transcribe": scripts / "transcribe_cover.py",
        "sheetsage_python": engines / ".venv-sheetsage2/bin/python",
    }


def missing_parts(root: Path) -> list:
    parts = layout(root)
    out = [f"{name} ({path})" for name, path in parts.items() if not path.exists()]
    if not shutil.which("ffmpeg"):
        out.append("ffmpeg (install with: brew install ffmpeg)")
    return out


def run(cmd, log, cwd=None, env=None):
    log.write(f"\n$ {' '.join(str(c) for c in cmd)}\n")
    log.flush()
    result = subprocess.run([str(c) for c in cmd], cwd=cwd, env=env, stdout=log,
                            stderr=subprocess.STDOUT, check=False)
    if result.returncode:
        raise RuntimeError(f"{Path(str(cmd[1] if len(cmd) > 1 else cmd[0])).name} "
                           f"exited with code {result.returncode}")


def cover(args) -> int:
    root = Path(args.engines_root).expanduser()
    missing = missing_parts(root)
    if missing:
        emit(event="error", message="The local YuE2 engine isn't installed: missing "
             + ", ".join(missing))
        return 2
    p = layout(root)
    work = Path(args.workdir)
    work.mkdir(parents=True, exist_ok=True)
    log_path = work / "engine.log"
    timings = {}
    env = dict(os.environ, PYTHONNOUSERSITE="1", PYTORCH_ENABLE_MPS_FALLBACK="1")
    env.pop("PYTHONPATH", None)
    keep_harmony = args.plan == "harmony"

    with open(log_path, "a", encoding="utf-8") as log:
        def stage(key, label, fn):
            emit(event="stage", stage=key, label=label)
            t0 = time.time()
            fn()
            timings[key] = round(time.time() - t0, 1)

        source = work / "source.wav"
        clip = ["-t", str(args.clip_seconds)] if args.clip_seconds > 0 else []
        stage("audio", "Preparing the recording", lambda: run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", args.source, *clip,
             "-ar", "48000", source], log))

        score_dir = work / "transcription"
        task = "full" if keep_harmony else "melody-full"
        dtype = "fp32" if args.sheetsage_device == "cpu" else "bf16"
        stage("transcribe", "Transcribing the melody (SheetSage2)", lambda: run(
            [p["sheetsage_python"], p["transcribe"], source, "--output", score_dir,
             "--task", task, "--revision", SHEETSAGE_REVISION,
             "--device", args.sheetsage_device, "--dtype", dtype], log, env=env))

        prep = work / "prepare"
        stage("prepare", "Writing the instrumental score", lambda: run(
            [p["yue_python"], p["instrumental"], "cover", "--abc", score_dir / "score.abc",
             "--style", args.style, "--id", "take", "--seed", str(args.seed),
             "--prepare-only", "--output", prep, *(["--keep-harmony"] if keep_harmony else [])],
            log, env=env))

        render = work / "render"
        stage("render", "Rendering with YuE2", lambda: run(
            [p["yue_cli"], "generate", "--request", prep / "prepared/request.json",
             "--device", args.device, "--output", render], log, cwd=p["yue"], env=env))

    audio = render / "take/audio.flac"
    if not audio.is_file():
        emit(event="error", message="YuE2 finished without writing audio.flac",
             log=str(log_path))
        return 1
    request = json.loads((prep / "prepared/request.json").read_text(encoding="utf-8"))
    manifest = score_dir / "transcription_manifest.json"
    warnings = (json.loads(manifest.read_text(encoding="utf-8")).get("warnings", [])
                if manifest.is_file() else [])
    result = render / "take/result.json"
    digest = hashlib.sha256(Path(args.source).read_bytes()).hexdigest()
    emit(event="done", audio=str(audio), source_sha256=digest, score=str(prep / "prepared/score.abc"),
         transcription=str(score_dir / "score.abc"),
         midi=sorted(str(m) for m in score_dir.glob("*.mid")),
         request=request, warnings=warnings, timings=timings,
         result=json.loads(result.read_text(encoding="utf-8")) if result.is_file() else {},
         log=str(log_path))
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="command", required=True)
    s = sub.add_parser("status")
    s.add_argument("--engines-root", required=True)
    c = sub.add_parser("cover")
    c.add_argument("--engines-root", required=True)
    c.add_argument("--source", required=True)
    c.add_argument("--style", required=True)
    c.add_argument("--workdir", required=True)
    c.add_argument("--plan", choices=("melody", "harmony"), default="melody")
    c.add_argument("--seed", type=int, default=831001)
    c.add_argument("--clip-seconds", type=float, default=0)
    c.add_argument("--device", default="mps")
    c.add_argument("--sheetsage-device", default="cpu")
    args = ap.parse_args()
    if args.command == "status":
        root = Path(args.engines_root).expanduser()
        missing = missing_parts(root)
        emit(ok=not missing, missing=missing, root=str(root))
        return 0
    try:
        return cover(args)
    except Exception as exc:  # report every failure as one JSON line
        emit(event="error", message=str(exc),
             log=str(Path(args.workdir) / "engine.log"))
        return 1


if __name__ == "__main__":
    sys.exit(main())
