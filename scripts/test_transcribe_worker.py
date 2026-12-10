"""Tests for the worker's cleaning, rhythm and hand-splitting steps.

After `npm run transcribe:setup`:
    scripts/.venv/Scripts/python scripts/test_transcribe_worker.py    (Windows)
    scripts/.venv/bin/python scripts/test_transcribe_worker.py        (Mac, Linux)
"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import pretty_midi

import transcribe_worker as w

RNG = np.random.default_rng(1)


def analysis(notes, beats, pedals=()):
    return {"version": 1, "transcriber": "piano", "notes": [list(n) for n in notes], "pedals": [list(p) for p in pedals], "beats": list(beats)}


def arranged(a, quantize=1.0, bake=False, melody=False):
    with tempfile.TemporaryDirectory() as d:
        out = Path(d) / "x.mid"
        info = w.arrange(a, quantize, bake, out, melody)
        return info, pretty_midi.PrettyMIDI(str(out))


def off_grid(midi):
    """Distance of every onset from the sixteenth grid, in beats."""
    b = np.array([midi.time_to_tick(n.start) / midi.resolution for i in midi.instruments for n in i.notes])
    return np.abs(b * 4 - np.round(b * 4)) / 4


class Cleaning(unittest.TestCase):
    def test_drops_blips_and_quiet_notes(self):
        kept = w.clean([(60, 0, 0.059, 80), (62, 0, 0.5, 24), (64, 1, 1.06, 25), (65, 0.5, 1, 90)])
        self.assertEqual([n[0] for n in kept], [65, 64])


class Pedal(unittest.TestCase):
    def test_holds_until_pedal_up_or_replayed(self):
        notes = [(48, 0.0, 0.5, 80), (60, 0.2, 0.6, 80), (60, 1.0, 1.4, 80), (72, 3.0, 3.2, 80)]
        ends = {(n[0], n[1]): n[2] for n in w.bake_pedal(notes, [(0.1, 2.0)])}
        self.assertEqual(ends, {(48, 0.0): 2.0, (60, 0.2): 1.0, (60, 1.0): 2.0, (72, 3.0): 3.2})

    def test_cc64_only_when_not_baked(self):
        a = analysis([(60, i * 0.5, i * 0.5 + 0.3, 80) for i in range(16)], np.arange(16) * 0.5, [(0.1, 0.9)])
        controls = lambda m: [c.value for i in m.instruments for c in i.control_changes if c.number == 64]
        self.assertEqual(controls(arranged(a, bake=False)[1]), [127, 0])
        self.assertEqual(controls(arranged(a, bake=True)[1]), [])


class Rhythm(unittest.TestCase):
    bpm = 97.0

    def performance(self, jitter=0.02, lead=1.3):
        beat = 60 / self.bpm
        notes = [(60 + k % 12, lead + k * beat / 4 + RNG.normal(0, jitter), lead + k * beat / 4 + 0.12, 80) for k in range(160) if k % 4 != 3]
        # A beat tracker's 23 ms steps, reported a little late
        beats = np.round((lead + 0.03 + np.arange(40) * beat) / 0.0232) * 0.0232
        return notes, beats

    def test_tempo_and_full_snap(self):
        notes, beats = self.performance()
        info, midi = arranged(analysis(notes, beats))
        self.assertTrue(info["steady"])
        self.assertAlmostEqual(info["bpm"], self.bpm, delta=0.3)
        self.assertLess(off_grid(midi).max(), 0.005)
        # The tracker's delay didn't shift the rhythm: notes fall on the sixteenths they were played on
        got = sorted(round(midi.time_to_tick(n.start) / midi.resolution * 4) for i in midi.instruments for n in i.notes)
        self.assertEqual(got, [k for k in range(160) if k % 4 != 3])

    def test_strength(self):
        notes, beats = self.performance()
        errors = [off_grid(arranged(analysis(notes, beats), q)[1]).mean() for q in (0, 0.5, 1)]
        self.assertGreater(errors[0], 0.015)
        self.assertAlmostEqual(errors[1] / errors[0], 0.5, delta=0.1)
        self.assertLess(errors[2], 0.003)

    def test_changing_tempo_keeps_notes_on_beats_and_in_time(self):
        gaps = 0.5 + 0.12 * np.sin(np.arange(60) / 8)
        beats = np.concatenate([[0.8], 0.8 + np.cumsum(gaps)])
        notes = [(60, t, t + 0.3, 80) for t in beats]
        info, midi = arranged(analysis(notes, beats))
        self.assertFalse(info["steady"])
        self.assertLess(off_grid(midi).max(), 0.005)
        start = np.array([n.start for i in midi.instruments for n in i.notes])
        self.assertLess(np.abs(start - (beats - beats[0])).max(), 0.06)

    def test_chords_become_simultaneous_and_trills_stay_apart(self):
        beats = np.arange(16) * 0.5
        chord = [(p, 2 + d, 2.4, 80) for p, d in ((60, 0), (64, 0.015), (67, 0.03))]
        trill = [(72 + k % 2, 4 + k * 0.0625, 4 + k * 0.0625 + 0.062, 80) for k in range(8)]
        _, midi = arranged(analysis([(60, 0, 0.3, 80)] + chord + trill, beats))
        starts = sorted(round(n.start, 3) for i in midi.instruments for n in i.notes)
        self.assertEqual(len(set(starts[1:4])), 1)
        self.assertEqual(len(set(starts[4:])), 8)

    def test_tempo_counted_twice_as_fast_is_halved(self):
        beats = np.arange(80) * 0.4  # 150 BPM
        eighths = [(60, t, t + 0.15, 80) for t in np.arange(80) * 0.4]
        self.assertAlmostEqual(arranged(analysis(eighths, beats))[0]["bpm"], 75, delta=0.2)
        fast = [(60, t, t + 0.09, 80) for t in np.arange(320) * 0.1]  # truly fast: sixteenths at 150
        self.assertAlmostEqual(arranged(analysis(fast, beats))[0]["bpm"], 150, delta=0.4)

    def test_no_beat_found_keeps_timing(self):
        notes = [(60, 0.1, 0.4, 80), (62, 0.93, 1.2, 80)]
        _, midi = arranged(analysis(notes, []))
        starts = [n.start for i in midi.instruments for n in i.notes]
        self.assertAlmostEqual(starts[1] - starts[0], 0.83, delta=0.003)

    def test_same_key_never_overlaps(self):
        notes = [(60, t, t + 1.5, 80) for t in np.arange(0, 8, 0.25)]
        _, midi = arranged(analysis(notes, np.arange(20) * 0.5), bake=True)
        n = sorted((n.start, n.end) for i in midi.instruments for n in i.notes)
        self.assertTrue(all(a[1] <= b[0] + 1e-6 for a, b in zip(n, n[1:])))

    def test_no_notes(self):
        with self.assertRaises(w.WorkerError) as e:
            arranged(analysis([(60, 0, 0.01, 80)], []))
        self.assertEqual(e.exception.code, "NO_NOTES")


class Hands(unittest.TestCase):
    def split(self, notes):
        return w.split_hands([[p, b, b + 0.5, 80] for p, b in notes])

    def test_melody_dipping_below_middle_c_stays_right(self):
        melody = [67, 65, 64, 62, 60, 59, 57, 59, 60, 64]
        notes = [x for i, p in enumerate(melody) for x in ((p, i), (43, i))]
        self.assertEqual(self.split(notes), [True, False] * len(melody))

    def test_left_hand_climbing_above_middle_c_stays_left(self):
        left = [48, 52, 55, 60, 64, 60, 55, 52]
        notes = [x for i, p in enumerate(left) for x in ((79, i), (p, i))]
        self.assertEqual(self.split(notes), [True, False] * len(left))

    def test_no_impossible_stretch(self):
        hands = self.split([(p, 0) for p in (40, 47, 52, 64, 67, 72)])
        self.assertEqual(hands, [False, False, False, True, True, True])


def sing(tune, rate=22050):
    """A voice-like tone, harmonics through two formants, with vibrato, a scoop into each note and breath noise.

    `tune` has (pitch, start, end) in seconds; pitches may be fractional.
    """
    out = RNG.normal(0, 0.001, int((tune[-1][2] + 0.5) * rate))
    for pitch, start, end in tune:
        t = np.arange(int((end - start) * rate)) / rate
        bend = 0.35 * np.sin(2 * np.pi * 5.5 * t) * np.minimum(1, t / 0.3) - 1.2 * np.exp(-t / 0.025)
        f = 440 * 2 ** ((pitch + bend - 69) / 12)
        phase, tone = 2 * np.pi * np.cumsum(f) / rate, 0
        for k in range(1, 16):
            hz = f * k
            tone = tone + np.sin(k * phase) / k * (0.2 + np.exp(-((hz - 650) / 250) ** 2) + 0.6 * np.exp(-((hz - 1200) / 300) ** 2))
        out[int(start * rate):int(start * rate) + len(t)] += 0.15 * tone * np.minimum(1, np.minimum(t, end - start - t) / 0.03)
    return out.astype(np.float32)


class Melody(unittest.TestCase):
    def heard(self, tune):
        return w.sung_melody(sing(tune), 22050, lambda f: None)

    def test_follows_a_voice_with_vibrato_and_scoops(self):
        pitches = [57, 59, 60, 64, 62, 62, 60, 59, 57, 69, 67, 64]
        lengths = [0.4, 0.2, 0.6, 0.4, 0.3, 0.3, 0.2, 0.2, 1.2, 0.4, 0.4, 1.0]
        starts = 0.5 + np.cumsum([0] + lengths[:-1])
        # 30 cents flat, like a singer following an old recording
        got = self.heard([(p - 0.3, s, s + d - 0.02) for p, s, d in zip(pitches, starts, lengths)])
        self.assertEqual([n[0] for n in got], pitches)
        self.assertLess(np.abs(np.array([n[1] for n in got]) - starts).max(), 0.08)

    def test_nobody_singing(self):
        self.assertEqual(w.sung_melody(RNG.normal(0, 0.002, 22050 * 5).astype(np.float32), 22050, lambda f: None), [])
        self.assertEqual(w.melody_notes(np.full(50, np.nan), np.ones(50), 0.0116), [])

    def test_wobble_outside_the_key_is_merged_but_a_used_key_stays(self):
        scale = [[p, i * 50, i * 50 + 50] for i, p in enumerate([57, 59, 60, 62, 64, 60, 57])]
        self.assertEqual(w.without_slides(scale + [[61, 350, 360], [62, 360, 420]], 21), scale + [[62, 350, 420]])
        leading = [[57, 0, 50], [56, 50, 60], [57, 60, 100], [56, 100, 110], [57, 110, 150]]
        self.assertEqual(w.without_slides(leading, 21), leading)

    def song(self, sung):
        beats = np.arange(40) * 0.5
        band = [(p, float(t), float(t) + 0.45, 80) for t in beats[:32] for p in (45, 64, 69, 72)]
        return {**analysis(band, beats), "melody": [[p, t, t + 0.9, 80] for p, t in sung]}

    def test_melody_takes_the_right_hand_and_low_voices_move_up(self):
        sung = [(50 + k % 5, k * 1.0) for k in range(16)]
        info, midi = arranged(self.song(sung), melody=True)
        parts = {i.name: i.notes for i in midi.instruments}
        self.assertEqual(list(parts), ["Right Hand", "Left Hand", "Other Instruments"])
        self.assertEqual([n.pitch for n in parts["Right Hand"]], [p + 12 for p, _ in sung])
        self.assertEqual({n.pitch for n in parts["Left Hand"]}, {45})
        self.assertEqual((info["melody"], info["notes"]), (16, 16 + 32 * 4))
        # Turned off, or with nobody singing, the hands share the instruments as before
        for a, melody in ((self.song(sung), False), (self.song([]), True)):
            info, midi = arranged(a, melody=melody)
            self.assertEqual([i.name for i in midi.instruments], ["Right Hand", "Left Hand"])
            self.assertEqual((info["melody"], info["notes"]), (0, 32 * 4))

    def test_melody_has_one_note_at_a_time(self):
        sung = [(60, 0.0), (64, 0.5), (65, 0.52), (67, 0.9), (60, 2.0)]
        _, midi = arranged(self.song(sung), melody=True)
        n = sorted((n.start, n.end) for n in midi.instruments[0].notes)
        self.assertTrue(all(a[1] <= b[0] + 1e-6 for a, b in zip(n, n[1:])))
        self.assertTrue(all(b > a for a, b in n))


class CommandLine(unittest.TestCase):
    def call(self, *args):
        r = subprocess.run([sys.executable, w.__file__, *map(str, args)], capture_output=True, text=True)
        return r.returncode, [json.loads(line) for line in r.stdout.splitlines()]

    def test_from_analysis(self):
        with tempfile.TemporaryDirectory() as d:
            a, out = Path(d) / "a.json", Path(d) / "o.mid"
            a.write_text(json.dumps(analysis([(60, i * 0.5, i * 0.5 + 0.3, 80) for i in range(16)], np.arange(16) * 0.5)))
            code, lines = self.call("--from-analysis", a, "--output", out, "--quantize", "1")
            self.assertEqual((code, lines[-1]["stage"], lines[-1]["notes"]), (0, "done", 16))
            self.assertTrue(out.is_file())

    def test_unreadable_audio(self):
        with tempfile.TemporaryDirectory() as d:
            bad = Path(d) / "a.mp3"
            bad.write_text("#EXTM3U\nhttp://127.0.0.1/secret\n")
            code, lines = self.call("--input", bad, "--output", Path(d) / "o.mid")
            self.assertEqual((code, lines[-1]["error"]), (1, "BAD_AUDIO"))
            self.assertEqual([f.name for f in Path(d).iterdir()], ["a.mp3"])


if __name__ == "__main__":
    unittest.main()
