# Testing

## 1. Automated tests (simulated MIDI)

```powershell
npm test
```

The 113 tests in `tests/` drive the **real** `MidiInputProcessor` → `PracticeEngine` pipeline with raw MIDI bytes from a test-only simulated keyboard (`tests/helpers.ts`). The simulated keyboard is never imported by application code.

| Acceptance criterion | Test(s) |
|---|---|
| 1. Keyboard detected | `midi.test.ts`: "[AC1] detects a connected keyboard…" |
| 2. Every note identified with its octave | "[AC2] identifies every MIDI note… (A0..C8)" |
| 3. Note On / Note Off | "[AC3] handles Note On, Note Off, and Note On velocity 0…" |
| 4. Wrong notes identified immediately | `practice.test.ts`: "[AC4][AC6]…" and "detects a wrong octave" |
| 5. Correct notes advance | "[AC5]…" |
| 6. Wrong notes don't advance | "[AC4][AC6]…" and "completes the exercise only after the last correct note" |
| 7. Chords need every note | "[AC7]…", plus the chord tolerance and Chord mode tests |
| 8. Extra notes detected | "[AC8]…" |
| 9–11. Left / right / both hands | "[AC9]", "[AC10]", "[AC11]" |
| 12. Overlapping hand ranges | "[AC12]…" (2 tests) |
| 13. Pause and resume keep the position | "[AC13]…" |
| 14. Loop mode | "[AC14]…" |
| 15. Repeated notes are separate events | "[AC15]…" (processor and engine) |
| 16. MIDI disconnection | "[AC16]…" (connection manager reconnect, engine pause) |
| 17. Reports reflect real results | "[AC17]…" |

### Songs and Sing modules

| Area | Tests |
|---|---|
| MIDI file parsing, hand assignment, split point, starter songs | `duet.test.ts`: "MIDI parsing" |
| 30 ms chord grouping into wait steps | `duet.test.ts`: "Wait steps" |
| Wait-For-Me engine: waits at my note, wrong notes, chords, fresh press for repeated notes, early notes, tempo, left-hand role, pause, skip, summary, A–B loop, metronome | `duet.test.ts`: "Wait-For-Me engine" |
| Pitch math, YIN accuracy (within 3 cents, E2–C6), noise rejection, noise gate | `audio.test.ts`: "Pitch math", "YIN pitch detection" |
| Smoothing (octave-jump rejection, note changes, silence) | `audio.test.ts`: "Pitch smoothing" |
| Tuner zones, 1.2 s lock, dropout grace, octave-agnostic matching, streaks | `audio.test.ts`: "Vocal trainer" |
| Listen to my piano: 600 ms steady-pitch lock | `audio.test.ts`: "Listen to my piano" |
| Chord names: no key, one key, octaves, intervals and power chords, every chord quality from every root, voicings, inversions and slash chords, ranking (C6 against Am7), symmetric chords, spelling from the root and accidental styles, degrees, scales | `chords.test.ts` |
| Audio transcription with the real Basic Pitch model: finds every played note, no invented keys, same notes as the library's own extraction, sensitivity, hand split | `transcribe.test.ts`: "Audio transcription…" |
| Tempo estimate, quantizing, chord alignment, .mid export | `transcribe.test.ts`: "Tempo and quantizing" |
| YouTube link validation, yt-dlp arguments, temp-file cleanup, cancelling, error messages (with a stand-in for yt-dlp) | `youtube.test.ts` |
| Studio transcription server: arguments, progress events, errors, cancelling, settings and origin checks (with a stand-in for the worker) | `studio.test.ts` |
| Studio worker: noise filter, pedal baking, tempo and quantizing, chords and trills, hand split, sung melody (a synthesized voice with vibrato and slides), command line | `scripts/test_transcribe_worker.py` (see below) |

The Python tests are separate, because they need `npm run transcribe:setup`:

```powershell
scripts/.venv/Scripts/python scripts/test_transcribe_worker.py
```

Accuracy of the studio converter, measured once on a generated 64-second piece played by a General MIDI sound font (299 piano notes; a note counts when its pitch is right and it starts within 50 ms):

| Recording | Setting | Notes found | Found notes that are right |
|---|---|---|---|
| Piano alone | Solo piano | 100% | 89% |
| Piano, bass and drums | Solo piano (no separation) | 65% | 49% |
| Piano, bass and drums | Full song mix | 94% | 58% |
| The same notes on a guitar | Solo piano (basic-pitch took over) | 100% | 75% |

The sung melody has no such table. On a synthesized voice without a band, all 107 notes were found and right. Mixed with the band, Demucs put more than half of that artificial voice in the wrong stem, so only 46% were found (96% of those right); this says little about real singers. On one real song, the notes match the voice's measured pitch 94% of the time, which checks the notes against the separated voice and not against a score.

Real recordings will differ. These numbers have not been checked against a real piano.

The pitch and transcription tests use synthesized voice-like tones, not recordings. A real microphone still needs a manual check: sing a held A4 against a reference tuner and compare the readings.

## 2. Hardware testing (required before calling MIDI "done")

**Status: NOT YET DONE.** I could not test with a physical keyboard. Everything below must be run with a real keyboard connected through a MIDI-to-USB cable.

1. Run `npm run dev` and open `http://localhost:5173` in **desktop Chrome or Edge**. Don't add `?sim`.
2. Click **Enable MIDI** and allow access. The top bar should show your device name with a green dot.
3. Open **MIDI → Hardware self-test** and complete every check. They pass only on events from a physical device:
   - Note On received; Note Off received
   - Middle C identified as C4 (MIDI 60)
   - A three-note chord, with all three keys detected
   - The same key three times, giving three separate events
   - 12 different keys
4. Also on the MIDI screen:
   - Play the lowest and highest keys. "Keys seen" should match your keyboard (for example A0–C8 on 88 keys, or C2–C7 on 61 keys).
   - Watch the counters while playing normally. **Duplicates removed**, **Orphan Note Offs** and **Missed Note Offs** should stay at or near 0. If duplicates climb, your cable or driver is sending doubled events; the processor removes them.
   - Press the sustain pedal. The log should show `Sustain pedal down/up`.
5. On the **Practice** screen, check each behavior:
   - A correct note → green, and the score advances.
   - A wrong note → red ghost note on the staff, a red key, "Expected X, you played Y", and **no** advance.
   - Hold a wrong key, then play the right one → no advance until the wrong key is released (standard sensitivity).
   - Chord exercise (Library → I–IV–V–I) → no advance until every chord note is down. An extra key is flagged.
   - Left hand only, right hand only, both hands → only the practiced hand's notes are required.
   - Pause, play some keys, then resume → the position is unchanged.
   - Loop a measure → it repeats, and the loop counter increases.
   - Repeated notes (Library → Repeated notes) → each note needs its own press.
   - **Unplug the USB cable mid-exercise** → the status shows "MIDI disconnected", the exercise pauses, no key stays lit, and no mistake is recorded. Plug it back in → the device is restored, and Resume continues from the same position.
6. **Latency**: after a minute of playing, read **MIDI → MIDI-to-feedback latency**. Note the medians and p95 values for *Delivery*, *Rendered* and *On screen*. The browser can't see the USB and driver delay before the browser timestamps a message.

Record the results (device model, OS, browser version, latency numbers, any failing step) before declaring MIDI support verified.

## 3. Dev-only simulated input

`http://localhost:5173/?sim` (in `npm run dev` only) maps the computer keyboard to MIDI notes (A W S E D F T G Y H U J K = C4…C5; Z/X change the octave). It feeds the same pipeline with the device id `dev-sim`. A purple "DEV ONLY" banner shows while it's active. Production builds remove it (`import.meta.env.DEV`), and the hardware self-test ignores it.
