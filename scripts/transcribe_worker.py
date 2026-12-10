#!/usr/bin/env python3
"""Recording -> two-handed MIDI file, for the Wait-For-Me duet.

    python scripts/transcribe_worker.py --input song.mp3 --output song.mid \
        --mode full_mix --quantize 0.75 --bake-pedal

1. Separate   full_mix only: Demucs (htdemucs) takes out the `other` stem, the part
              without drums, bass and vocals, and the `vocals` stem.
2. Transcribe ByteDance's piano model finds notes, velocities and sustain-pedal
              presses. basic-pitch takes over when it is told to, or when the
              piano model hears almost nothing because the instrument isn't a piano.
              The sung melody is followed separately, with librosa's pYIN.
3. Arrange    librosa finds the beats, then notes are cleaned, moved towards the
              sixteenth-note grid and split between the hands. With --melody the
              right hand gets the sung melody instead of the instruments' upper part.

stdout carries one JSON object per line: {"stage": "separating", "progress": 30}
with the overall progress in percent, then a last line with stage "done", or
{"error": CODE, "message": ...} and exit code 1. Everything else goes to stderr.

Stages 1 and 2 are slow and 3 is quick, so --save-analysis keeps what they found
and --from-analysis arranges it again with other settings.

Only the standard library is imported at the top, so --check works anywhere.
"""
import argparse
import contextlib
import hashlib
import importlib.metadata
import importlib.util
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

MAX_SECONDS = 15 * 60
MIN_DURATION = 0.06
MIN_VELOCITY = 25
SPLIT = 60
GRID = 4  # grid lines per beat: sixteenth notes
CHORD_SEC = 0.04  # notes this close together were meant as one chord

# How sure the piano model must be that a key was struck. Its own default suits a
# clean recording; a separated stem has leftovers that it mistakes for notes.
SOLO_ONSET = 0.3
STEM_ONSET = 0.6

MELODY_RATE = 22050
MELODY_HOP = 256
MELODY_LOW, MELODY_HIGH = 36, 84  # C2..C6, the range of singing voices

CHECKPOINT = Path.home() / "piano_transcription_inference_data" / "note_F1=0.9677_pedal_F1=0.9186.pth"
CHECKPOINT_URL = "https://zenodo.org/records/4034264/files/CRNN_note_F1%3D0.9677_pedal_F1%3D0.9186.pth?download=1"
CHECKPOINT_SIZE = 171966578
CHECKPOINT_MD5 = "22b961b77c1878239fec963362097045"

# import name -> package name
PACKAGES = {
    "torch": "torch",
    "demucs": "demucs",
    "piano_transcription_inference": "piano_transcription_inference",
    "audioread": "audioread",
    "librosa": "librosa",
    "pretty_midi": "pretty_midi",
    "soundfile": "soundfile",
}

_stdout = sys.stdout


def emit(**event):
    _stdout.write(json.dumps(event) + "\n")
    _stdout.flush()


class WorkerError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Stage:
    """Maps one stage's own 0..1 progress onto its share of the whole job."""

    def __init__(self, name, start, end):
        self.name, self.start, self.end, self.last = name, start, end, None
        self(0)

    def __call__(self, fraction):
        value = round(self.start + (self.end - self.start) * min(1, max(0, fraction)))
        if value != self.last:
            self.last = value
            emit(stage=self.name, progress=value)


# --- Setup ------------------------------------------------------------------

def check():
    """What is installed, without importing it (importing PyTorch takes seconds)."""
    def version(module, package):
        if importlib.util.find_spec(module) is None:
            return None
        try:
            return importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            return "unknown"

    packages = {p: version(m, p) for m, p in PACKAGES.items()}
    fallback = version("basic_pitch", "basic-pitch") if importlib.util.find_spec("onnxruntime") else None
    ffmpeg = shutil.which("ffmpeg") is not None
    model = CHECKPOINT.is_file() and CHECKPOINT.stat().st_size == CHECKPOINT_SIZE
    missing = [p for p, v in packages.items() if v is None]
    if not ffmpeg:
        missing.append("ffmpeg")
    if not model:
        missing.append("piano model file")
    return {
        "ready": not missing,
        "missing": missing,
        "python": sys.version.split()[0],
        "packages": packages,
        "basicPitch": fallback,
        "ffmpeg": ffmpeg,
        "pianoModel": model,
    }


def ensure_checkpoint(progress=lambda f: None):
    """The library fetches this with wget, which Windows lacks, and doesn't verify it."""
    if CHECKPOINT.is_file() and CHECKPOINT.stat().st_size == CHECKPOINT_SIZE:
        return
    CHECKPOINT.parent.mkdir(parents=True, exist_ok=True)
    part = CHECKPOINT.with_suffix(f".{os.getpid()}.part")
    digest, done = hashlib.md5(), 0
    try:
        with urllib.request.urlopen(CHECKPOINT_URL, timeout=60) as res, open(part, "wb") as out:
            while chunk := res.read(1 << 20):
                out.write(chunk)
                digest.update(chunk)
                done += len(chunk)
                progress(done / CHECKPOINT_SIZE)
        if digest.hexdigest() != CHECKPOINT_MD5:
            raise WorkerError("MODEL_DOWNLOAD", "The piano model file arrived damaged. Try again.")
        os.replace(part, CHECKPOINT)
    except OSError as e:
        raise WorkerError("MODEL_DOWNLOAD", f"Couldn't download the piano model (172 MB): {e}") from e
    finally:
        part.unlink(missing_ok=True)


# --- Stages 1 and 2: audio -> notes -----------------------------------------

def decode(source, target):
    """Any supported recording -> 44.1 kHz stereo WAV."""
    cmd = [
        "ffmpeg", "-v", "error", "-nostdin", "-y",
        # A file that is really a playlist must not make ffmpeg open other files
        "-protocol_whitelist", "file", "-format_whitelist", "mp3,wav,mov,ogg,flac,aac,matroska",
        "-i", str(source), "-vn", "-ac", "2", "-ar", "44100", "-t", str(MAX_SECONDS + 5), str(target),
    ]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
    except FileNotFoundError:
        raise WorkerError("MISSING_DEPENDENCY", "ffmpeg isn't installed on this computer.") from None
    if res.returncode != 0 or not target.is_file():
        sys.stderr.write(res.stderr)
        raise WorkerError("BAD_AUDIO", "That file couldn't be read as audio. Try an .mp3 or .wav file.")
    import soundfile
    seconds = soundfile.info(str(target)).duration
    if seconds > MAX_SECONDS:
        raise WorkerError("TOO_LONG", f"That recording is longer than {MAX_SECONDS // 60} minutes.")
    if seconds < 1:
        raise WorkerError("BAD_AUDIO", "That recording is too short.")


def on_best_device(work):
    """Run `work(device)` on the GPU if there is one, or on the CPU if it runs out of memory."""
    import torch
    if torch.cuda.is_available():
        try:
            return work("cuda")
        except torch.cuda.OutOfMemoryError:
            sys.stderr.write("Not enough GPU memory; using the CPU.\n")
        finally:
            torch.cuda.empty_cache()
    return work("cpu")


def separate(audio, progress):
    """(samples, channels) at 44.1 kHz -> the same without drums, bass and vocals, and the vocals alone."""
    import random
    import torch
    from demucs.api import Separator

    def work(device):
        random.seed(0)  # Demucs shifts the audio by a random amount; keep results repeatable

        def on_chunk(info):
            if info["state"] == "end":
                part = (info["model_idx_in_bag"] + min(1, info["segment_offset"] / info["audio_length"])) / info["models"]
                progress(part)

        separator = Separator(model="htdemucs", device=device, callback=on_chunk)
        _, stems = separator.separate_tensor(torch.from_numpy(audio.T.copy()), 44100)
        return stems["other"].cpu().numpy().T, stems["vocals"].cpu().numpy().T

    return on_best_device(work)


class SegmentProgress:
    """Stands in for stdout while the piano model runs: it only prints "Segment 3 / 40"."""

    def __init__(self, progress):
        self.progress = progress

    def write(self, text):
        if m := re.search(r"Segment (\d+) / (\d+)", text):
            self.progress((int(m[1]) + 1) / max(1, int(m[2])))
        return len(text)

    def flush(self):
        pass


def transcribe_piano(mono, rate, onset_threshold, progress):
    import librosa
    from piano_transcription_inference import PianoTranscription, sample_rate
    audio = librosa.resample(mono, orig_sr=rate, target_sr=sample_rate)

    def work(device):
        with contextlib.redirect_stdout(SegmentProgress(progress)):
            model = PianoTranscription(device=device, checkpoint_path=str(CHECKPOINT))
            model.onset_threshold = onset_threshold
            return model.transcribe(audio, None)

    found = on_best_device(work)
    notes = [(int(n["midi_note"]), float(n["onset_time"]), float(n["offset_time"]), int(n["velocity"])) for n in found["est_note_events"]]
    pedals = [(float(p["onset_time"]), float(p["offset_time"])) for p in found["est_pedal_events"] or []]
    return notes, pedals


def transcribe_basic_pitch(wav, folder):
    """basic-pitch's command line. Returns None when it isn't installed or fails."""
    import pretty_midi
    out = folder / "basic-pitch"
    out.mkdir()
    cmd = [sys.executable, "-m", "basic_pitch.predict", str(out), str(wav), "--save-midi", "--model-serialization", "onnx"]
    # Its progress messages contain emoji, which a Windows code page can't print
    res = subprocess.run(cmd, capture_output=True, encoding="utf-8", errors="replace", env={**os.environ, "PYTHONUTF8": "1"})
    files = list(out.glob("*.mid"))
    if not files:
        sys.stderr.write(res.stderr[-2000:])
        return None
    midi = pretty_midi.PrettyMIDI(str(files[0]))
    return [(n.pitch, float(n.start), float(n.end), n.velocity) for i in midi.instruments for n in i.notes]


def sung_melody(vocals, rate, progress):
    """The notes of one singing voice, in the same form as the piano model's. Empty when nobody sings."""
    import librosa
    import numpy as np
    y = librosa.resample(vocals, orig_sr=rate, target_sr=MELODY_RATE)
    loudness = librosa.feature.rms(y=y, frame_length=1024, hop_length=MELODY_HOP)[0]
    # What Demucs leaves in the vocals of an instrumental piece is far quieter than a voice
    gate = max(0.01, 0.12 * float(np.percentile(loudness, 95)))
    if np.sum(loudness > gate) * MELODY_HOP / MELODY_RATE < 2:
        return []
    # In pieces, so that there is progress to report. They are a whole number of hops long.
    piece, pitch = 1000 * MELODY_HOP, []
    for start in range(0, len(y), piece):
        part = y[start:start + piece]
        f0, voiced, _ = librosa.pyin(
            np.pad(part, (0, max(0, 2048 - len(part)))), sr=MELODY_RATE, hop_length=MELODY_HOP, frame_length=2048,
            fmin=float(librosa.midi_to_hz(MELODY_LOW - 0.5)), fmax=float(librosa.midi_to_hz(MELODY_HIGH + 0.5)),
        )
        pitch.append(np.where(voiced, librosa.hz_to_midi(np.where(voiced, f0, 440.0)), np.nan)[:1000])
        progress((start + len(part)) / len(y))
    pitch = np.concatenate(pitch)
    n = min(len(pitch), len(loudness))
    return melody_notes(np.where(loudness[:n] > gate, pitch[:n], np.nan), loudness[:n], MELODY_HOP / MELODY_RATE)


def melody_notes(pitch, loudness, step):
    """A pitch curve (fractional MIDI numbers, NaN where nobody sings) -> separate notes.

    A Viterbi search picks one semitone or silence for every frame. Changing
    has a price, so vibrato, slides and short dropouts don't become notes.
    """
    import numpy as np
    sung = ~np.isnan(pitch)
    if not sung.any():
        return []
    # Singers and recordings aren't always tuned to A440
    tuning = float(np.angle(np.mean(np.exp(2j * np.pi * pitch[sung]))) / (2 * np.pi))
    pitch = pitch - tuning
    keys = np.arange(MELODY_LOW - 1, MELODY_HIGH + 2)
    silence = len(keys)
    change = 0.045 / step
    score, back = np.zeros(silence + 1), np.zeros((len(pitch), silence + 1), dtype=np.int16)
    for i, p in enumerate(pitch):
        best = int(score.argmin())
        moved = score > score[best] + change
        back[i] = np.where(moved, best, np.arange(silence + 1))
        score = np.minimum(score, score[best] + change)
        if np.isnan(p):
            score[:silence] += 0.6
        else:
            score[:silence] += np.minimum(np.abs(keys - p), 1.5)
            score[silence] += 1
    path = np.empty(len(pitch), dtype=int)
    state = int(score.argmin())
    for i in range(len(pitch) - 1, -1, -1):
        path[i] = state
        state = back[i][state]

    notes, start = [], 0
    for end in range(1, len(path) + 1):
        if end < len(path) and path[end] == path[start]:
            continue
        if path[start] != silence:
            for a, b in syllables(loudness[start:end], step):
                notes.append([int(keys[path[start]]), start + a, start + b])
        start = end
    notes = [n for n in notes if (n[2] - n[1]) * step >= 0.08]
    for i, n in enumerate(notes):
        # Far from everything around it: the pitch tracker slipped by an octave
        around = float(np.median([m[0] for m in notes[max(0, i - 6):i + 7]]))
        if abs(n[0] - around) > 9 and abs(abs(n[0] - around) - 12) < 5:
            n[0] += 12 if n[0] < around else -12
    notes = without_slides(notes, 0.25 / step)
    if not notes:
        return []
    levels = [float(loudness[a:b].max()) for _, a, b in notes]
    top = float(np.percentile(levels, 90))
    return [(p, a * step, b * step, round(60 + 40 * min(1.0, level / top))) for (p, a, b), level in zip(notes, levels)]


def without_slides(notes, short):
    """Merge a short note into its neighbour a semitone away when the tune hardly uses that key: a scoop or wobble."""
    import numpy as np
    used = np.zeros(12)
    for pitch, start, end in notes:
        used[pitch % 12] += end - start
    rare = used < 0.04 * used.sum()
    out = [list(n) for n in notes]
    i = 0
    while i < len(out):
        pitch, start, end = out[i]
        if rare[pitch % 12] and end - start < short:
            before = out[i - 1] if i and out[i - 1][2] == start and abs(out[i - 1][0] - pitch) == 1 else None
            after = out[i + 1] if i + 1 < len(out) and out[i + 1][1] == end and abs(out[i + 1][0] - pitch) == 1 else None
            if before or after:
                if after and (not before or after[2] - after[1] >= before[2] - before[1]):
                    after[1] = start
                else:
                    before[2] = end
                del out[i]
                i = max(0, i - 1)
                continue
        i += 1
    return out


def syllables(loudness, step):
    """Where a held pitch is sung again: the voice drops to under half, then comes back."""
    import numpy as np
    smooth = np.convolve(np.pad(loudness, 1, mode="edge"), np.ones(3) / 3, mode="valid")
    shortest = max(1, round(0.1 / step))
    cuts, start = [], 0
    i = start + shortest
    while i < len(smooth) - shortest:
        if smooth[i] == smooth[i - shortest // 2:i + shortest // 2 + 1].min() and smooth[i] < 0.5 * min(smooth[start:i].max(), smooth[i:i + 4 * shortest].max()):
            cuts.append(i)
            start = i
            i += shortest
        else:
            i += 1
    edges = [0, *cuts, len(smooth)]
    return list(zip(edges, edges[1:]))


def find_beats(mono, rate):
    import librosa
    y = librosa.resample(mono, orig_sr=rate, target_sr=22050)
    _, frames = librosa.beat.beat_track(y=y, sr=22050, trim=False)
    return [float(t) for t in librosa.frames_to_time(frames, sr=22050)]


def analyse(source, mode, transcriber, folder):
    import librosa
    import numpy as np
    import soundfile

    progress = Stage("preparing", 0, 3)
    wav = folder / "input.wav"
    decode(source, wav)
    audio, rate = soundfile.read(str(wav), dtype="float32", always_2d=True)
    part = audio
    start, end = 5, 88
    melody = []
    if not (CHECKPOINT.is_file() and CHECKPOINT.stat().st_size == CHECKPOINT_SIZE) and transcriber != "basic-pitch":
        ensure_checkpoint(Stage("downloading_model", 3, 5))
    if mode == "full_mix":
        part, vocals = separate(audio, Stage("separating", 5, 40))
        start, end = 40, 70
        wav = folder / "other.wav"
        soundfile.write(str(wav), part, rate, subtype="FLOAT")
    mono = part.mean(axis=1)

    progress = Stage("transcribing", start, end)
    used, notes, pedals = "piano", [], []
    if transcriber != "basic-pitch":
        notes, pedals = transcribe_piano(mono, rate, STEM_ONSET if mode == "full_mix" else SOLO_ONSET, progress)
    loud = librosa.feature.rms(y=mono, frame_length=4096, hop_length=2048)[0] > 0.01
    sounding = float(np.sum(loud)) * 2048 / rate
    # Played by another instrument, most notes are missed. Slow piano music is sparse
    # too, so the other model must also find several times as many.
    few = len(clean(notes)) < 2 * sounding
    if transcriber == "basic-pitch" or (transcriber == "auto" and few):
        other = transcribe_basic_pitch(wav, folder)
        if other is None and transcriber == "basic-pitch":
            raise WorkerError("MISSING_DEPENDENCY", "basic-pitch isn't installed, or it failed on this recording.")
        if other is not None and (transcriber == "basic-pitch" or len(clean(other)) > 3 * len(clean(notes))):
            used, notes, pedals = "basic-pitch", other, []

    if mode == "full_mix":
        melody = sung_melody(vocals.mean(axis=1), rate, Stage("following_voice", end, 88))

    Stage("finding_beats", 88, 95)
    # The whole mix, drums included: they mark the beat best
    beats = find_beats(audio.mean(axis=1), rate)
    return {
        "version": 1,
        "transcriber": used,
        "notes": [[p, round(a, 4), round(b, 4), v] for p, a, b, v in notes],
        "melody": [[p, round(a, 4), round(b, 4), v] for p, a, b, v in melody],
        "pedals": [[round(a, 4), round(b, 4)] for a, b in pedals],
        "beats": [round(t, 4) for t in beats],
    }


# --- Stage 3: notes -> a score to practise ----------------------------------

def clean(notes):
    """Drop blips and near-silent notes, which are bleed and artefacts."""
    return sorted(
        (n for n in notes if n[2] - n[1] >= MIN_DURATION and n[3] >= MIN_VELOCITY),
        key=lambda n: (n[1], n[0]),
    )


def bake_pedal(notes, pedals):
    """Hold each note released under the pedal until the pedal comes up or the key is played again."""
    import bisect
    pedals = sorted(pedals)
    downs = [p[0] for p in pedals]
    next_start, out = {}, []
    for pitch, start, end, velocity in reversed(notes):
        i = bisect.bisect_right(downs, end) - 1
        if i >= 0 and pedals[i][1] > end:
            end = max(end, min(pedals[i][1], next_start.get(pitch, math.inf)))
        next_start[pitch] = start
        out.append((pitch, start, end, velocity))
    return out[::-1]


class BeatGrid:
    """Converts between seconds and beats.

    A steady recording gets one constant tempo. Otherwise every beat keeps its
    own length, so bar lines follow the player.
    """

    def __init__(self, beats, onsets, until):
        import numpy as np
        beats = np.asarray(beats, dtype=float)
        self.found = len(beats) >= 8
        self.steady = False
        if not self.found:
            index, times = np.arange(2.0), np.array([0.0, 0.5])
        else:
            gaps = np.diff(beats)
            # The tracker sometimes skips a beat: number them by how much time passed
            index = np.concatenate([[0], np.cumsum(np.maximum(1, np.round(gaps / np.median(gaps))))])
            period, first = np.polyfit(index, beats, 1)
            self.steady = bool(np.percentile(np.abs(beats - (first + period * index)), 90) < 0.04)
            if self.steady:
                index, times = np.arange(2.0), np.array([first, first + period])
            else:
                whole = np.arange(index[-1] + 1)
                times = np.interp(whole, index, beats)
                padded = np.pad(times, 2, mode="reflect", reflect_type="odd")
                times = np.convolve(padded, np.ones(5) / 5, mode="valid")
                index = whole
        self.index, self.times = index, times
        if self.found and len(onsets):
            # The tracker marks beats slightly early or late; line the grid up with the notes
            phase = np.exp(2j * np.pi * GRID * self.to_beat(np.asarray(onsets, dtype=float)))
            mean = phase.mean()
            if abs(mean) > 0.2:
                self.times = self.times + np.angle(mean) / (2 * np.pi * GRID) * np.median(np.diff(self.times))
        # Extend over the whole recording, with whole beats before and after
        head, tail = self.times[1] - self.times[0], self.times[-1] - self.times[-2]
        before = max(0, math.ceil(self.times[0] / head)) + 2
        after = max(0, math.ceil((until - self.times[-1]) / tail)) + 4
        self.times = np.concatenate([
            self.times[0] - head * np.arange(before, 0, -1), self.times, self.times[-1] + tail * np.arange(1, after + 1),
        ])
        self.index = np.arange(len(self.times), dtype=float)

    def to_beat(self, seconds):
        import numpy as np
        s = np.asarray(seconds, dtype=float)
        head, tail = self.times[1] - self.times[0], self.times[-1] - self.times[-2]
        b = np.interp(s, self.times, self.index)
        b = np.where(s < self.times[0], self.index[0] + (s - self.times[0]) / head, b)
        return np.where(s > self.times[-1], self.index[-1] + (s - self.times[-1]) / tail, b)

    def to_seconds(self, beat):
        import numpy as np
        return float(np.interp(beat, self.index, self.times))


def find_grid(beats, onsets, until):
    """The beat grid, at half the tracker's tempo if it counted twice as fast as the music moves."""
    import numpy as np
    grid = BeatGrid(beats, onsets, until)
    if grid.found and 60 / np.median(np.diff(grid.times)) > 140:
        lines = np.round(grid.to_beat(onsets) * GRID).astype(int)
        if np.mean(lines % 2) < 0.05:
            # Nothing falls between the eighth notes, so these are really sixteenths
            on_beat = lines[lines % GRID == 0] // GRID
            first = int(np.mean(on_beat % 2) > 0.5)
            return BeatGrid(grid.times[first::2], onsets, until)
    return grid


def snap(notes, grid, strength):
    """Notes in seconds -> [pitch, start, end, velocity] in beats, moved `strength` of the way to the grid."""
    starts = grid.to_beat([n[1] for n in notes])
    ends = grid.to_beat([n[2] for n in notes])
    out = []
    last_line, last_shift = None, 0.0
    i = 0
    while i < len(notes):
        j = i + 1
        while j < len(notes) and notes[j][1] - notes[i][1] <= CHORD_SEC:
            j += 1
        chord = sorted(starts[i:j])
        middle = float(chord[len(chord) // 2])
        line = round(middle * GRID) / GRID
        # Faster than the grid (a trill, a run): keep its shape instead of piling notes into a chord
        crowded = line == last_line
        for k in range(i, j):
            shift = last_shift if crowded else strength * (line - starts[k])
            start = float(starts[k] + shift)
            end_line = max(line + 1 / GRID, round(ends[k] * GRID) / GRID)
            end = float(ends[k] + (shift if crowded else strength * (end_line - ends[k])))
            out.append([notes[k][0], start, max(end, start + 0.5 / GRID), notes[k][3]])
        if not crowded:
            last_line, last_shift = line, strength * (line - middle)
        i = j
    return out


def untangle(notes):
    """A key can't sound twice at once: merge doubles and end a note when its key is played again."""
    latest, out = {}, []
    for note in sorted(notes, key=lambda n: (n[1], n[0])):
        previous = latest.get(note[0])
        if previous:
            if note[1] - previous[1] < 0.1:
                previous[2] = max(previous[2], note[2])
                previous[3] = max(previous[3], note[3])
                continue
            previous[2] = min(previous[2], note[1] - 0.02)
        latest[note[0]] = note
        out.append(note)
    return out


def split_hands(notes):
    """Decide which hand plays each note. Returns a list of booleans, True for the right hand.

    At every chord the lower notes go to the left hand and the rest to the
    right. Where to cut is chosen over the whole piece (a beam search), so that
    each hand stays near its own side of middle C, moves little, and never has
    to stretch beyond a ninth or play more than five notes.
    """
    groups = []
    for i, n in enumerate(notes):
        if groups and n[1] - notes[groups[-1][0]][1] < 0.06:
            groups[-1].append(i)
        else:
            groups.append([i])

    def hand_cost(pitches, position, since, right):
        if not pitches:
            return 0.0, position
        centre = sum(pitches) / len(pitches)
        wrong_side = sum(max(0, SPLIT - p if right else p - SPLIT + 1) for p in pitches) / len(pitches)
        # After a rest the hand has had time to move
        cost = 0.35 * wrong_side + 0.25 * abs(centre - position) / (1 + since)
        cost += 3 * max(0, max(pitches) - min(pitches) - 14) + 6 * max(0, len(pitches) - 5)
        return cost, centre

    # cost, left position, left last played, right position, right last played, cuts (linked list)
    beam = [(0.0, 48.0, -9.0, 69.0, -9.0, None)]
    for group in groups:
        group.sort(key=lambda i: notes[i][0])
        pitches, now = [notes[i][0] for i in group], notes[group[0]][1]
        following = []
        for cost, left, left_at, right, right_at, cuts in beam:
            for cut in range(len(pitches) + 1):
                a, new_left = hand_cost(pitches[:cut], left, now - left_at, False)
                b, new_right = hand_cost(pitches[cut:], right, now - right_at, True)
                crossed = 2.0 if new_left > new_right else 0.0
                following.append((cost + a + b + crossed, new_left, now if cut else left_at, new_right, now if cut < len(pitches) else right_at, (cut, cuts)))
        following.sort(key=lambda s: s[0])
        beam = following[:24]
    right_hand = [True] * len(notes)
    cuts = beam[0][5]
    for group in reversed(groups):
        cut, cuts = cuts
        for i in group[:cut]:
            right_hand[i] = False
    return right_hand


def set_melody(score, melody):
    """Give the melody to the right hand. Returns (name, notes) for each part.

    The left hand keeps its share of the instruments. The rest, and left-hand
    notes that would get in the melody's way, go to a part of their own.
    """
    import numpy as np
    # A low voice moves up by octaves, clear of the left hand
    up = 12 * max(0, math.ceil((SPLIT - float(np.median([n[0] for n in melody]))) / 12))
    tune = []
    for pitch, *rest in melody:
        note = [pitch + up, *rest]
        if tune and note[1] - tune[-1][1] < 0.25 / GRID:
            # Snapped onto the same spot: one voice can't sing both
            if note[2] > tune[-1][2]:
                tune[-1] = note
            continue
        if tune:
            tune[-1][2] = min(tune[-1][2], note[1])
        tune.append(note)
    left, rest = [], []
    for note, right in zip(score, split_hands(score) if score else []):
        crossing = any(n[1] < note[2] and n[2] > note[1] and n[0] <= note[0] for n in tune)
        (rest if right or crossing else left).append(note)
    return [("Right Hand", tune), ("Left Hand", left), ("Other Instruments", rest)]


def arrange(analysis, quantize, bake, output, with_melody=False):
    import numpy as np
    import pretty_midi

    notes = clean([tuple(n) for n in analysis["notes"]])
    melody = [tuple(n) for n in analysis.get("melody") or []] if with_melody else []
    if not notes and not melody:
        raise WorkerError("NO_NOTES", "No clear piano or keyboard notes were found in this recording.")
    pedals = [tuple(p) for p in analysis["pedals"]]
    if bake:
        notes = bake_pedal(notes, pedals)
    until = max(n[2] for n in notes + melody + [(0, 0, p[1], 0) for p in pedals])
    # Singers are freer with the beat than instruments, so those place the grid if there are any
    grid = find_grid(analysis["beats"], [n[1] for n in notes or melody], until)
    quantize = quantize if grid.found else 0
    score = untangle(snap(notes, grid, quantize)) if notes else []
    if melody:
        parts = set_melody(score, untangle(snap(melody, grid, quantize)))
    else:
        right = split_hands(score)
        parts = [(name, [n for n, r in zip(score, right) if r == wanted]) for name, wanted in (("Right Hand", True), ("Left Hand", False))]
    everything = [n for _, part in parts for n in part]

    # The last beat at or just after the first note becomes the start of bar 1
    origin = max(0, math.floor(min(n[1] for n in everything) + 0.15))
    zero = grid.to_seconds(origin)
    seconds = lambda beat: max(0.0, grid.to_seconds(beat) - zero)

    lengths = np.diff(grid.times)[origin:]
    midi = pretty_midi.PrettyMIDI(resolution=480, initial_tempo=60 / lengths[0])
    if not grid.steady and grid.found:
        # pretty_midi has no public way to write tempo changes
        midi._tick_scales = [(i * 480, float(d) / 480) for i, d in enumerate(lengths)]
        midi._update_tick_to_time(len(lengths) * 480)
    midi.time_signature_changes.append(pretty_midi.TimeSignature(4, 4, 0))
    for name, part in parts:
        hand = pretty_midi.Instrument(program=0, name=name)
        hand.notes = [
            pretty_midi.Note(velocity=min(127, n[3]), pitch=n[0], start=seconds(n[1]), end=seconds(n[2]))
            for n in part
        ]
        # The pedal belongs to the instruments, not to the voice
        if not bake and not (melody and name == "Right Hand"):
            for down, up in pedals:
                for value, at in ((127, down), (0, up)):
                    if at >= zero:
                        hand.control_changes.append(pretty_midi.ControlChange(64, value, at - zero))
        if hand.notes:
            midi.instruments.append(hand)
    midi.write(str(output))
    return {
        "notes": len(everything),
        "melody": len(parts[0][1]) if melody else 0,
        "bpm": round(60 / float(np.median(lengths)), 1),
        "steady": grid.steady,
        "transcriber": analysis["transcriber"],
        "pedals": len(pedals),
    }


def strength(text):
    value = float(text)
    if not 0 <= value <= 1:
        raise argparse.ArgumentTypeError("must be between 0 and 1")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--mode", choices=["piano_solo", "full_mix"], default="piano_solo")
    parser.add_argument("--quantize", type=strength, default=0.75, help="0 keeps the recorded timing, 1 snaps fully to sixteenths")
    parser.add_argument("--bake-pedal", action="store_true", help="lengthen notes held by the sustain pedal instead of writing CC 64")
    parser.add_argument("--melody", action="store_true", help="full_mix: the right hand plays the sung melody")
    parser.add_argument("--transcriber", choices=["auto", "piano", "basic-pitch"], default="auto")
    parser.add_argument("--save-analysis", type=Path, metavar="JSON")
    parser.add_argument("--from-analysis", type=Path, metavar="JSON", help="skip stages 1 and 2")
    parser.add_argument("--check", action="store_true", help="print what is installed, as JSON")
    parser.add_argument("--download-models", action="store_true")
    args = parser.parse_args()
    if args.check:
        emit(**check())
        return
    # Libraries print to stdout; keep it for progress only
    sys.stdout = sys.stderr
    if args.download_models:
        ensure_checkpoint(Stage("downloading_model", 0, 100))
        return
    if not args.output or bool(args.input) == bool(args.from_analysis):
        parser.error("--output and one of --input / --from-analysis are required")

    if args.from_analysis:
        analysis = json.loads(args.from_analysis.read_text("utf-8"))
    else:
        # Next to the output, so whoever owns that folder can clean up after a forced stop
        with tempfile.TemporaryDirectory(prefix="work-", dir=args.output.resolve().parent, ignore_cleanup_errors=True) as folder:
            analysis = analyse(args.input, args.mode, args.transcriber, Path(folder))
        if args.save_analysis:
            args.save_analysis.write_text(json.dumps(analysis), "utf-8")
    Stage("arranging", 95, 99)
    emit(stage="done", progress=100, **arrange(analysis, args.quantize, args.bake_pedal, args.output, args.melody))


if __name__ == "__main__":
    try:
        main()
    except WorkerError as e:
        emit(error=e.code, message=str(e))
        sys.exit(1)
    except ImportError as e:
        sys.stderr.write(f"{e}\n")
        emit(error="MISSING_DEPENDENCY", message=f"A Python package is missing or broken: {e.name or e}. Run: npm run transcribe:setup")
        sys.exit(1)
    except Exception:
        import traceback
        traceback.print_exc()
        emit(error="FAILED", message="The transcription failed unexpectedly. The terminal running the app has the details.")
        sys.exit(1)
