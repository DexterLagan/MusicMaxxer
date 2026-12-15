"""ACE-Step 1.5 cover ("Remaster") of one recording, run in-process on Apple Silicon.

Why not the REST API: on Macs the API server always uses the MLX DiT path, and that path
drops `cover_noise_strength` (the "melody retention" control that starts denoising from
the source audio instead of pure noise). Without it covers barely resemble the source.
This script loads the PyTorch DiT on MPS with use_mlx_dit=False so the control works.

Usage: python ace_cover.py SOURCE.wav STYLE OUTDIR [--model acestep-v15-sft]
"""
import argparse
import json
import logging
import os
import shutil
import time
from pathlib import Path

# Variants: (label, task_type, cover_noise_strength, audio_cover_strength)
# cover_noise_strength: 0 = start from noise (no melody retention) ... 1 = start from source.
# ACE-Step's UI recommends 0.1-0.25 with the SFT model; higher keeps more of the recording.
# cover-nofsq skips quantising the source to semantic codes, so more detail survives.
VARIANTS = [
    ("A-cover-retain0.25", "cover", 0.25, 1.0),
    ("B-nofsq-retain0.25", "cover-nofsq", 0.25, 1.0),
    ("C-nofsq-retain0.5", "cover-nofsq", 0.5, 1.0),
    ("D-nofsq-retain0.7", "cover-nofsq", 0.7, 1.0),
]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source", type=Path)
    ap.add_argument("style")
    ap.add_argument("outdir", type=Path)
    ap.add_argument("--model", default=os.environ.get("ACE_MODEL", "acestep-v15-sft"))
    ap.add_argument("--steps", type=int, default=int(os.environ.get("ACE_STEPS", "50")))
    ap.add_argument("--device", default="mps")
    args = ap.parse_args()
    # The model code logs "Cover mode: cover_noise_strength=..." at INFO under the root logger.
    logging.basicConfig(level=logging.INFO, format="%(message)s")

    from acestep.handler import AceStepHandler
    from acestep.inference import GenerationConfig, GenerationParams, generate_music
    from acestep.model_downloader import get_project_root

    args.outdir.mkdir(parents=True, exist_ok=True)
    turbo = "turbo" in args.model
    t0 = time.time()
    dit = AceStepHandler()
    status, ok = dit.initialize_service(
        project_root=str(get_project_root()), config_path=args.model, device=args.device,
        use_mlx_dit=False,
    )
    print(status)
    if not ok:
        raise SystemExit(f"Model init failed: {status}")
    print(f"Loaded {args.model} on {args.device} in {time.time() - t0:.0f}s")

    report = []
    for label, task, retain, acs in VARIANTS:
        t1 = time.time()
        params = GenerationParams(
            task_type=task, src_audio=str(args.source), caption=args.style,
            lyrics="[Instrumental]", instrumental=True, thinking=False,
            audio_cover_strength=acs, cover_noise_strength=retain,
            inference_steps=8 if turbo else args.steps,
            guidance_scale=1.0 if turbo else 7.0, seed=1234,
        )
        config = GenerationConfig(batch_size=1, use_random_seed=False, seeds=[1234],
                                  audio_format="wav")
        tmp = args.outdir / f".tmp-{label}"
        result = generate_music(dit, None, params, config, save_dir=str(tmp))
        secs = time.time() - t1
        if not result.success or not result.audios or not result.audios[0].get("path"):
            print(f"{label}: FAILED ({result.error})")
            report.append({"label": label, "ok": False, "error": result.error, "seconds": secs})
            continue
        dest = args.outdir / f"{label}.wav"
        shutil.move(result.audios[0]["path"], dest)
        shutil.rmtree(tmp, ignore_errors=True)
        print(f"{label}: saved {dest.name} in {secs:.0f}s")
        report.append({"label": label, "ok": True, "task_type": task,
                       "cover_noise_strength": retain, "audio_cover_strength": acs,
                       "model": args.model, "seconds": round(secs, 1)})
    (args.outdir / "variants.json").write_text(json.dumps(report, indent=2))
    if not any(r["ok"] for r in report):
        raise SystemExit("All ACE-Step variants failed")


if __name__ == "__main__":
    main()
