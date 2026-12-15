#!/usr/bin/env python3
"""Turn a hummed melody, recorded in MusicMaxxer to a click, into an ABC score.

    hum_score.py --source FILE.wav --bpm 100 --beats 4 [--skip SECONDS]

Prints JSON lines like the YuE2 bridge: {"event": "stage", ...} while it works,
then {"event": "done", "abc": TEXT, "duration": SECONDS, "notes": N,
"key": "G", "bars": N} or {"event": "error", "message": TEXT}.

Basic Pitch (Spotify) finds the notes. The tempo is known, because the user
hummed to MusicMaxxer's metronome, so the notes snap to a sixteenth-note grid
at that tempo; no beat tracking is needed. Clicks that leak into the
microphone are higher than any hummed note, so Basic Pitch is told to ignore
everything above about B5.

Runs with the Basic Pitch environment's interpreter
(ROOT/engines/.venv-basic-pitch, installed by experiments/local-covers/setup.sh).
The grid and ABC code below needs only the standard library, so it is tested
without Basic Pitch (src-tauri tests run it with --notes).
"""
import argparse
import hashlib
import json
import sys

STEPS_PER_BEAT = 4  # sixteenth notes
# Hummed range: about D2 to B5. Metronome clicks sit far above it.
MIN_HZ, MAX_HZ = 70.0, 1000.0
MAX_PITCH = 83
# Basic Pitch's note length floor, in ms; shorter blips are breath and clicks.
MIN_NOTE_MS = 70

# Krumhansl-Kessler key profiles.
MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]
# Major key names by tonic pitch class, spelled the way a key signature would be.
MAJOR_NAMES = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
MINOR_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B"]
# Sharps (+) or flats (-) in each major key signature, by tonic pitch class.
MAJOR_SIG = [0, -5, 2, -3, 4, -1, 6, 1, -4, 3, -2, 5]
SHARP_ORDER = "FCGDAEB"
FLAT_ORDER = "BEADGCF"
LETTER_PC = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
SHARP_SPELL = ["C", "^C", "D", "^D", "E", "F", "^F", "G", "^G", "A", "^A", "B"]
FLAT_SPELL = ["C", "_D", "D", "_E", "E", "F", "_G", "G", "_A", "A", "_B", "B"]


def emit(**event):
    print(json.dumps(event, ensure_ascii=False), flush=True)


def estimate_key(notes):
    """Best Krumhansl key for the notes, weighted by length.

    Returns (abc_key, signature): abc_key like "G" or "Em", signature the
    number of sharps (> 0) or flats (< 0)."""
    weight = [0.0] * 12
    for start, end, pitch in notes:
        weight[pitch % 12] += max(end - start, 0.05)
    if not any(weight):
        return "C", 0

    def corr(profile, tonic):
        xs = [weight[(tonic + i) % 12] for i in range(12)]
        mx, my = sum(xs) / 12, sum(profile) / 12
        num = sum((x - mx) * (y - my) for x, y in zip(xs, profile))
        den = (sum((x - mx) ** 2 for x in xs) * sum((y - my) ** 2 for y in profile)) ** 0.5
        return num / den if den else 0.0

    best = max(
        [(corr(MAJOR, t), t, "maj") for t in range(12)]
        + [(corr(MINOR, t), t, "min") for t in range(12)]
    )
    _, tonic, mode = best
    if mode == "maj":
        return MAJOR_NAMES[tonic], MAJOR_SIG[tonic]
    return MINOR_NAMES[tonic] + "m", MAJOR_SIG[(tonic + 3) % 12]


def signature_map(sig):
    """Letter -> -1/0/+1 accidental carried by the key signature."""
    out = {l: 0 for l in "CDEFGAB"}
    if sig > 0:
        for l in SHARP_ORDER[:sig]:
            out[l] = 1
    elif sig < 0:
        for l in FLAT_ORDER[:-sig]:
            out[l] = -1
    return out


def spell(pitch, sig):
    """(letter, accidental, octave) for a MIDI pitch, following the key's
    preference for sharps or flats. Octave counts from C4 = 4."""
    pc, octave = pitch % 12, pitch // 12 - 1
    keysig = signature_map(sig)
    # A key-signature note is always spelled as the key spells it (F# in G,
    # Bb in F), including Cb/E#-style edge cases where the letter moves octave.
    for letter, acc in keysig.items():
        if acc and (LETTER_PC[letter] + acc) % 12 == pc:
            shift = (LETTER_PC[letter] + acc) // 12  # B# -> next octave's C, Cb -> previous B
            return letter, acc, octave - shift
    name = (SHARP_SPELL if sig >= 0 else FLAT_SPELL)[pc]
    letter = name[-1]
    acc = 1 if name[0] == "^" else -1 if name[0] == "_" else 0
    return letter, acc, octave


def abc_pitch(letter, octave):
    if octave >= 5:
        return letter.lower() + "'" * (octave - 5)
    return letter + "," * (4 - octave)


def quantize(notes, bpm, offset=0.0):
    """One note per sixteenth: [(pitch or None, event index or None)] per step."""
    step = 60.0 / bpm / STEPS_PER_BEAT
    if not notes:
        return []
    last = max(end for _, end, _ in notes)
    steps = int(round((last - offset) / step)) + 1
    grid = [(None, None)] * max(steps, 0)
    best = [0.0] * len(grid)
    for i, (start, end, pitch) in enumerate(notes):
        a = max(int(round((start - offset) / step)), 0)
        b = max(int(round((end - offset) / step)), a + 1)  # every note keeps at least one step
        for s in range(a, min(b, len(grid))):
            lo, hi = offset + s * step, offset + (s + 1) * step
            cover = min(end, hi) - max(start, lo)
            # A snapped onset owns its step even if the previous note overhangs it.
            score = cover + (step if s == a else 0.0)
            if score > best[s]:
                best[s] = score
                grid[s] = (pitch, i)
    return grid


def best_offset(notes, bpm):
    """The shift, within a sixteenth, that puts the most onsets on the grid.

    Absorbs the delay between the click and the recording, and a singer who
    is consistently early or late."""
    step = 60.0 / bpm / STEPS_PER_BEAT
    if not notes:
        return 0.0
    best = (float("inf"), 0.0)
    for k in range(-10, 11):
        off = k * step / 20.0
        err = sum(abs(((s - off) / step) - round((s - off) / step)) for s, _, _ in notes)
        best = min(best, (err + abs(off) * 1e-3, off))
    return best[1]


def to_abc(notes, bpm, beats, title="Hummed melody"):
    """ABC for monophonic notes [(start_s, end_s, midi)] at a known tempo.

    Returns (abc, bars, key)."""
    notes = sorted(n for n in notes if n[2] <= MAX_PITCH)
    key, sig = estimate_key(notes)
    grid = quantize(notes, bpm, best_offset(notes, bpm))
    per_bar = beats * STEPS_PER_BEAT
    bars = [grid[i:i + per_bar] for i in range(0, len(grid), per_bar)]
    if bars:
        bars[-1] = bars[-1] + [(None, None)] * (per_bar - len(bars[-1]))
    # Drop silent bars before the first note and after the last.
    while bars and all(p is None for p, _ in bars[0]):
        bars.pop(0)
    while bars and all(p is None for p, _ in bars[-1]):
        bars.pop()
    keysig = signature_map(sig)
    out_bars = []
    for bar in bars:
        tokens = []
        overrides = {}  # letter -> accidental set earlier in this bar
        i = 0
        while i < per_bar:
            pitch, ev = bar[i]
            j = i + 1
            while j < per_bar and bar[j] == (pitch, ev):
                j += 1
            length = j - i
            dur = "" if length == 1 else str(length)
            if pitch is None:
                tokens.append("z" + dur)
            else:
                letter, acc, octave = spell(pitch, sig)
                current = overrides.get(letter, keysig[letter])
                mark = ""
                if acc != current or (letter in overrides and acc != keysig[letter]):
                    mark = {1: "^", -1: "_", 0: "="}[acc]
                    overrides[letter] = acc
                tokens.append(mark + abc_pitch(letter, octave) + dur)
            i = j
        out_bars.append((tokens, bar[0], bar[-1]))
    lines = []
    for n, (tokens, first, last) in enumerate(out_bars):
        # The same hummed note running over the barline is tied into the next bar.
        nxt = out_bars[n + 1][1] if n + 1 < len(out_bars) else None
        if nxt is not None and last[0] is not None and nxt == last:
            tokens[-1] += "-"
        lines.append(" ".join(tokens))
    body = ""
    for n in range(0, len(lines), 4):
        body += " | ".join(lines[n:n + 4]) + (" |]" if n + 4 >= len(lines) else " |") + "\n"
    head = (
        f"X:1\nT:{title}\nM:{beats}/4\nL:1/16\nQ:1/4={int(round(bpm))}\n"
        f"K:{key}\n"
    )
    return head + (body or "z16 |]\n"), len(out_bars), key


def detect(path, skip):
    """Basic Pitch note events [(start, end, midi)], times relative to `skip`."""
    from basic_pitch.inference import predict  # the venv's package

    _, _, events = predict(
        path,
        onset_threshold=0.5,
        frame_threshold=0.3,
        minimum_note_length=MIN_NOTE_MS,
        minimum_frequency=MIN_HZ,
        maximum_frequency=MAX_HZ,
        multiple_pitch_bends=False,
        melodia_trick=True,
    )
    notes = []
    for ev in events:
        start, end, pitch = float(ev[0]) - skip, float(ev[1]) - skip, int(ev[2])
        if end > 0 and pitch <= MAX_PITCH:
            notes.append((max(start, 0.0), end, pitch))
    return monophonic(notes)


def monophonic(notes):
    """Hums are one voice: where notes overlap, keep the one that starts later
    unless it is a short ghost inside a longer note."""
    notes = sorted(notes)
    out = []
    for start, end, pitch in notes:
        if out and start < out[-1][1]:
            ps, pe, pp = out[-1]
            if end <= pe and (end - start) < 0.5 * (pe - ps):
                continue  # a ghost (octave or overtone) inside the held note
            out[-1] = (ps, max(start, ps + 0.01), pp)
        out.append((start, end, pitch))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--source")
    ap.add_argument("--notes", help="JSON [[start, end, midi], ...] instead of audio (tests)")
    ap.add_argument("--bpm", type=float, required=True)
    ap.add_argument("--beats", type=int, default=4)
    ap.add_argument("--skip", type=float, default=0.0)
    args = ap.parse_args()
    if not 30 <= args.bpm <= 300 or not 2 <= args.beats <= 12:
        emit(event="error", message="Tempo must be 30 to 300 BPM and 2 to 12 beats per bar")
        return 2
    try:
        if args.notes:
            notes = monophonic([tuple(n) for n in json.loads(args.notes)])
        else:
            emit(event="stage", stage="transcribe", label="Finding the hummed notes (Basic Pitch)")
            notes = detect(args.source, args.skip)
        emit(event="stage", stage="score", label="Writing the score")
        if not notes:
            emit(event="error", message="No notes were heard. Hum louder or closer to the "
                 "microphone, and check the input level meter while recording.")
            return 1
        abc, bars, key = to_abc(notes, args.bpm, args.beats)
    except Exception as e:  # report, don't trace
        emit(event="error", message=f"Transcribing the hum failed: {e}")
        return 1
    duration = bars * args.beats * 60.0 / args.bpm
    sha = hashlib.sha256(open(args.source, "rb").read()).hexdigest() if args.source else ""
    emit(event="done", abc=abc, duration=round(duration, 2), notes=len(notes), key=key, bars=bars,
         source_sha256=sha)
    return 0


if __name__ == "__main__":
    sys.exit(main())
