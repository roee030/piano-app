# Piano Tutor: Architecture, Research & Roadmap

## 1. Research: what existing products do well

| Product | Pattern worth adopting | Gap we address |
|---|---|---|
| Synthesia | Falling-notes "wait mode": the song pauses until the right key is pressed. | No real sheet music, so it doesn't teach reading. |
| Simply Piano / Flowkey | Real notation plus a cursor, wait-for-note, per-hand practice, and loops. | The exercises are fixed songs and don't drill a chosen note range. |
| Piano Marvel | A "SASR" sight-reading test with random exercises, and scoring by accuracy and timing. | A dated UI with a busy practice screen. |
| Musition / Tenuto | Theory drills, note-reading by range, and progress statistics. | No MIDI-based playing. |

Best practices we take from these:

- Show one clear cursor.
- Color every note's state (pending, correct, wrong).
- Show the expected note and the played note side by side.
- Practice each hand separately before both hands.
- Loop and slow down the hard passages.
- Count in before rhythm play.
- Give a short report after each run, with a concrete next step.

## 2. Architecture

```
src/
  core/                      (pure TypeScript, no DOM or React; fully unit-tested)
    music/                   pitch math, spelling, keys/scales, ranges
    model/                   Exercise data model (the source of truth)
    generator/               Music Exercise Generator, plus predefined exercises
    midi/
      MidiInputProcessor     raw bytes -> NoteOn/NoteOff events, dedupe, retrigger, stuck-note guard
      MidiConnectionManager  Web MIDI access, device list/selection, hot-plug, reconnect
    practice/
      timeline               Exercise -> ordered evaluation Steps (per practiced hand)
      NoteEvaluator          deterministic Wait/Chord matching and mistake classification
      RhythmEvaluator        timed matching against a transport clock
      PracticeEngine         the state machine (idle/countIn/playing/paused/completed), loop, navigation
    progress/                session stats, report, recommendations, local history
  ui/                        React views: Live Practice, Setup, Diagnostics, Progress, Tutor
    notation/                VexFlow renderer plus an SVG overlay for cursor and state highlights
    piano/                   virtual keyboard
  audio/                     metronome (WebAudio)
  lib/
    audio/                   pitchMath, YIN pitchDetector (+ smoothing, mic capture), vocalTrainer, shared PianoSynth
    music/                   chordDetector (chord and interval names from held keys; a pattern table, no model)
    midi/                    midiParser (@tonejs/midi), starterSongs, duetEngine (Wait-For-Me), useWebMidi hook
server/guard.ts              same-origin, host and rate checks shared by the endpoints
server/youtube.ts            YouTube endpoint (yt-dlp + ffmpeg)
server/transcribe.ts         studio transcription endpoints: upload, rearrange, health (Server-Sent Events)
server/process.ts            runs a program without a shell and stops its process tree on cancel
scripts/transcribe_worker.py separation, transcription, beat grid and hand split (Python)
scripts/setup-transcribe.mjs `npm run transcribe:setup`
server/tutor.ts              AI Tutor endpoint (Anthropic SDK, server side only, so the key never reaches the browser)
```

The flow is: MIDI bytes → `MidiInputProcessor` → `PracticeEngine.noteOn/noteOff` (synchronous and deterministic) → an immutable snapshot → React render. The AI is never on this path.

The Songs and Sing screens claim the MIDI key events through `app.claimNotes()` while they are mounted (the practice engine pauses meanwhile), so they share the same device connection. `DuetEngine` and `VocalTrainer` take the time as an argument and hold no DOM state, so they are tested like the practice engine. Each screen closes its AudioContext, microphone stream, animation frame loop and listeners when it unmounts.

**Audio import.** `audioToMidi.ts` decodes the recording to 22,050 Hz mono and runs Basic Pitch in a worker (`basicPitch.worker.ts`), so TensorFlow.js is downloaded only when it is needed and the page stays responsive. The model's output is kept, and `noteExtraction.ts` turns it into notes; it gives the same notes as the library's version but sorts the candidates once, which makes re-running with another sensitivity near instant. `tempo.ts` estimates the beat, since a recording carries no tempo. The result is written as a two-track MIDI file and read back through the normal `parseMidi`.

**Studio transcription.** `scripts/transcribe_worker.py` does the same job with stronger models, in three stages:

1. *Separate* (`full_mix` only): Demucs `htdemucs`, keeping the `other` and `vocals` stems.
2. *Transcribe*: ByteDance's `piano_transcription_inference` gives notes, velocities and pedal presses. If it finds fewer than 2 notes per sounding second, basic-pitch is tried too, and used if it finds over 3 times as many. On a separated stem the onset threshold is 0.6 instead of 0.3, because leftovers of other instruments look like quiet notes. The sung melody comes from the `vocals` stem: librosa's pYIN gives a pitch curve, and a Viterbi search turns it into notes, with a price on every change so that vibrato and slides don't become notes. A held pitch is split where the voice drops and comes back, and short notes on keys the tune hardly uses are merged into a neighbour a semitone away.
3. *Arrange*: drops notes under 60 ms or velocity 25, bakes in the pedal, builds a beat grid from `librosa.beat.beat_track`, snaps starts and ends, and splits the hands. A steady recording gets one tempo; otherwise the MIDI file has a tempo change per beat, so bar lines follow the player. The hand split is a beam search over the whole piece that keeps each hand near its side of C4, limits jumps, and avoids stretches beyond a ninth. With `--melody` the sung notes are the right hand, and the instruments' right-hand notes go to a third track, "Other Instruments". `defaultAssignment` goes by these track names, because a melody can lie lower than the instruments.

The worker prints JSON progress lines, which `server/transcribe.ts` forwards as Server-Sent Events. Stages 1 and 2 are slow, so their result (`analysis`) goes to the page, which sends it back to `POST /api/transcribe/arrange` when a setting changes; nothing is stored on the server. One job runs at a time. Uploads are multipart, which browsers send cross-site without a preflight, so that endpoint also requires a same-origin `Origin` header. ffmpeg may only open the given file, in the supported formats. `GET /api/transcribe/health` reports what is installed; if anything is missing, the page uses the browser converter and shows the setup steps.

`POST /api/youtube-to-midi` with `{ url, mode, quantize, bakePedal, melody }` runs this pipeline. With only `{ url }` it returns MP3 bytes for the browser converter, or JSON `{ code, message }`. Only the 11-character video id from the link is used: the address is rebuilt from it and passed to `spawn` as an argument, without a shell. The temporary folder is deleted in a `finally` block, and the download stops if the user cancels or after 5 minutes.

## 3. Libraries

- **Notation: VexFlow 4.2.** VexFlow is the standard engraving library and supports a grand staff, key signatures, chords, and accidentals. We render with VexFlow and draw our own overlay, so feedback updates never re-engrave the score. We use VexFlow's own coordinate functions, so every highlight is positioned from the musical data.
- **MIDI: the native Web MIDI API.** It is small and well defined, and a wrapper (for example WebMidi.js) would hide the timestamp and port-state details we need for diagnostics and latency measurement.
- **UI: React 19 and Vite.**
- **Tests: Vitest.**
- **MIDI files: `@tonejs/midi`** for parsing uploaded `.mid` files.
- **Transcription: `@spotify/basic-pitch`** with TensorFlow.js 3.
- **AI: `@anthropic-ai/sdk`**, called from the dev/preview server middleware.

## 4. Data model (source of truth)

```ts
Pitch       { step: 'C'..'B', alter: -2..2, octave }   // spelled pitch; midi is derived from it
NoteGroup   { id, startTick, durationTicks, duration: 'w'|'h'|'q'|'8'(+dots), pitches: Pitch[], rest? }
Voice       { hand: 'L'|'R', staff: 'bass'|'treble', groups: NoteGroup[] }   // per measure
Measure     { index, voices: { L?: Voice, R?: Voice } }
Exercise    { id, title, key: KeySpec, time: {beats, beatType}, ticksPerQuarter, measures, config }
Step        { index, tick, measure, notes: ExpectedNote[] }  // all onsets at one tick for the practiced hands
ExpectedNote{ midi, hand, groupId, pitchIndex }
```

The hand assignment comes from the score (`Voice.hand`), never from MIDI channels. When both hands expect the same key at the same moment, a single key press satisfies that key for both hands.

The model maps one-to-one onto MusicXML concepts (step/alter/octave, divisions, voice, staff), and a MusicXML exporter is included.

## 5. Evaluation rules (deterministic)

- **Step completion.** Every expected pitch must have a fresh Note On after the step became active. Each one must still be held, or must have been pressed within the chord tolerance (ms) of the completing press. In addition, no wrong key may be held down. A key left held from the previous step does not count, so repeated notes need a new press.
- **Wrong-note classification:**
  - *wrong octave*: the pitch class matches an expected note.
  - *played ahead / wrong sequence*: the note matches the next step.
  - *extra note*: some of the chord is correct and other keys were added.
  - *wrong note*: anything else.

  Every wrong note is recorded and shown. With **strict** sensitivity, a wrong note also clears the progress on a partly played chord.
- **Rhythm mode.** Each onset has an expected time (`start + tick × msPerTick`). A press matches the nearest unmatched expected note of the same pitch within ±tolerance, and its deviation is recorded. If a note passes its window without a match, it is marked missed. With *stop on miss* (the default), the transport freezes until the note is played. Releasing a note before 50% of its written length counts as "released early". Holding it past the next onset of the same hand counts as "held too long".
- **Input problems are separate from wrong notes.** These include a disconnected device, a stuck key (Note On with no Note Off for 20 s or more), duplicate events, and out-of-range note numbers. They appear as input warnings and never count as playing mistakes.

## 6. Roadmap

1. Core model, generator, MIDI processing, evaluator, and state machine, with unit tests on simulated input. (Done.)
2. Live Practice screen with notation, overlay, virtual piano, and controls. (Done.)
3. Setup flow (device and ranges), the Diagnostics screen, and latency measurement. (Done.)
4. Progress tracking, the end-of-exercise report, and history. (Done.)
5. AI Tutor with progress context, plus a deterministic offline fallback. (Done.)
6. **Hardware validation on a real keyboard. (Pending; must be done by the user, see TESTING.md.)**
7. Later: MusicXML import, audio playback of the exercise, and a PWA/offline mode.

## 7. Risks and browser limitations

- **Browser support.** Web MIDI works in Chrome and Edge (desktop) only. Firefox supports it from version 108, after a permission add-on prompt. Safari does not support it at all. The app detects this and explains it.
- **Secure context.** The page must be served from `https://` or `localhost`. Run `npm run dev:https` when testing from another machine on the LAN.
- **Permission state.** A denied MIDI permission persists per origin. The Diagnostics screen explains how to reset it.
- **Windows ports.** On Windows, a MIDI port opened by another app (a DAW) may fail to open. We surface `connection: 'pending'/'closed'` and the error.
- **Duplicate events.** Some USB-MIDI cables send duplicate events or "running status" junk. The processor de-duplicates and filters active sensing and clock.
- **Timestamps.** `MIDIMessageEvent.timeStamp` shares a time base with `performance.now()`, which allows latency measurement. Some drivers stamp messages late; the Diagnostics screen shows the distribution.
- **Background tabs.** A tab in the background throttles timers. Rhythm mode pauses when the tab is hidden.
- **AI Tutor.** It needs `ANTHROPIC_API_KEY` (or an `ant auth login` profile) on the server. Without one, the tutor falls back to built-in, deterministic lessons and recommendations.
