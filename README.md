# Étude: an interactive piano tutor

A web app that listens to a physical MIDI keyboard, shows real sheet music on a grand staff, and coaches you note by note. **It never advances until you have played the right notes.**

**Live demo:** https://roee030.github.io/piano-app/ (open it in desktop Chrome or Edge with a MIDI keyboard connected). The hosted version is a static site with no server, so the AI tutor asks for your own Anthropic API key there. The key stays in your browser (only until you close the tab, unless you choose to remember it) and is sent only to api.anthropic.com.

## Quick start

```powershell
npm install
npm run dev          # http://localhost:5173 (localhost counts as a secure context for Web MIDI)
npm test             # 120 automated tests with simulated MIDI and audio
npm run build        # type-check and production build
```

- Use **desktop Chrome or Edge**. Web MIDI is not available in Safari.
- To use the app from another device on the LAN: `npm run dev:https` (self-signed certificate).
- **YouTube import (optional):** install [yt-dlp](https://github.com/yt-dlp/yt-dlp) and [ffmpeg](https://ffmpeg.org) and make sure both are on your `PATH` (or set `YT_DLP_PATH`). Without them, the app asks for an audio file instead.
- **Studio-quality transcription (optional):** with Python 3.10+ and ffmpeg installed, run `npm run transcribe:setup` once. It installs PyTorch, Demucs, ByteDance's piano transcription model, librosa and basic-pitch into `scripts/.venv` (about 5 GB with an NVIDIA graphics card) and downloads the piano model. Without it, recordings are converted in the browser. To use another Python environment, set `TRANSCRIBE_PYTHON`.
- **AI tutor (optional):** set `ANTHROPIC_API_KEY` before `npm run dev`, or enter your own key on the AI tutor screen. Without it, the tutor shows built-in offline lessons, and each performance report still gives recommendations, which are deterministic.

## What's inside

- **MIDI**:
  - Web MIDI connection manager: permission, device picker, hot-plug, and auto-reconnect matched by device name.
  - Input processor: Note On/Off, velocity-0 Note Offs, de-duplication, missing Note Off repair, ghost-touch filter, stuck-key and malformed-message warnings.
  - Diagnostics screen: live event log, counters, hardware self-test, and MIDI-to-feedback latency.
- **Exercise generator**:
  - Settings: per-hand note ranges (which you can set by pressing keys), hands, measures, notes per measure, key signature, scale, time signature, durations, single notes/mixed/chords, difficulty 1–5, and a seed. The library has 10 predefined exercises.
  - The structured score model is the single source of truth for notation, evaluation and MusicXML export.
- **Notation**: VexFlow engraving on a grand staff, with an overlay positioned from the engraved notehead coordinates (cursor, green/amber/red noteheads, red ghost notes for wrong keys, loop band).
- **Practice engine** (a deterministic state machine):
  - **Wait mode**: the score waits for the right notes.
  - **Chord mode**: every chord note must be struck within the chord tolerance.
  - **Rhythm mode**: BPM, count-in, metronome, timing deviation, and an optional stop on a missed note.
  - Mistake types: wrong note, wrong octave, played ahead, extra note, incomplete chord, missed, early, late, released early, held too long.
  - Three feedback sensitivity levels.
  - Hand assignment comes from the score. A shared unison needs only one key press.
- **Controls**: start/pause/resume, restart, previous/next measure, loop measures, repeat mistakes (a drill exercise of only the measures with mistakes), reset progress, BPM, and hand selection.
- **Progress**: an end-of-exercise report (accuracy, first-try accuracy, by hand, most-missed notes, hardest spots, timing) with practice suggestions you can apply in one click. Local history, a trend chart, and a heat-map keyboard of mistakes.
- **Songs ("Wait-For-Me" duet mode)**:
  - Drop in any `.mid`/`.midi` file, or start with one of three built-in starter songs. Files are parsed in the browser with `@tonejs/midi`.
  - Assign each track to the right hand, the left hand or mute, or split a one-track file at a chosen key (C4 by default). Play the right hand, the left hand or both.
  - The app plays the other part. Falling notes line up with the on-screen keys; at each of your notes the music stops until you play the right keys (a chord needs all its keys held). Wrong keys flash red.
  - Tempo 50–125%, A–B bar loop, metronome, Skip note, and an end summary (accuracy, mistakes, average reaction time).
  - Input from a MIDI keyboard, clicks on the on-screen piano, or the computer keyboard (A W S E D F T G Y H U J K…, Z/X change the octave).
- **YouTube / Audio → MIDI** (a tab on the Songs screen):
  - Drop an `.mp3`, `.wav`, `.m4a` or `.ogg` recording, or paste a YouTube link. The song loads straight into Wait-For-Me, and you can save it as a `.mid` file.
  - **Studio quality** (when the app runs on your computer and is set up as above):
    - Source type: **Solo Piano / Tutorial**, or **Full Song Mix**, which first separates the singer, drums and bass from the other instruments with Demucs.
    - In a full song, the right hand plays the **sung melody** (moved up by octaves if the voice is low), the left hand plays the instruments' lower part, and their upper part is a muted track you can turn on under Hands. Turn the setting off to share the instruments between both hands instead. Harmony singing and duets confuse it, because it follows one voice.
    - ByteDance's piano model finds notes, velocities and sustain-pedal presses. basic-pitch takes over when the recording doesn't sound like a piano.
    - The beat is tracked, notes are moved towards the sixteenth-note grid (**Rhythm snap**: Off, Light, Tight), the pedal can be baked into the note lengths, and each note is given to the hand that can best reach it. Changing these settings takes about a second.
  - **In browser** (no setup, also on the hosted version): Spotify's Basic Pitch model finds the notes, which are split at middle C. You can change the note sensitivity, the timing (as played, 1/16 or 1/8) and the tempo, and the song is rebuilt at once without analysing it again.
  - Works best with solo piano. Expect a few missing or extra notes, and many more from a full band. The models only write the score; judging what you play stays deterministic.
  - YouTube links and studio quality work only when the app runs on your own computer, because the hosted version has no server. Use videos you have the right to copy.
- **Chords (Chord Explorer)**: free play with no song or score. Hold keys on a MIDI keyboard, the on-screen piano (clicked keys stay down until you click them again) or the computer keyboard, and the app names what you hold at once:
  - Two keys: the interval (Major 3rd, Perfect 5th, Major 10th…), and a power chord for a fifth or fourth.
  - Three or more: the chord (major, minor, dim, aug, sus2, sus4, 6, m6, 7, maj7, m7, m7b5, dim7, mMaj7, 7sus4, add9, 9, maj9, m9, and sevenths without the fifth), in any voicing or octave, with its inversion, slash name (C/E, Am7/G), the degree of every key, and other ways to read it (C–E–G–A is C6 over C, Am7 over A).
  - Notes are spelled from the root (A♭ C E♭), with a choice of automatic, sharp or flat names. Scales that fit the chord can be lit up on the keyboard.
  - The Practice screen shows the same names beside Expected and Played: the chord the exercise asks for, and what you are holding.
- **Sing ("Play & Sing" pitch trainer)**:
  - Pick a target note from the piano, the computer keyboard, a MIDI keyboard, or "Listen to my piano" (the microphone locks onto a note held steady for 600 ms, then chimes).
  - Microphone pitch detection with YIN, a noise gate, and median + EMA smoothing. A tuner meter (green within ±15 cents, amber up to ±35 with an arrow telling you which way to go, red beyond), a 5-second pitch graph, and a ring that fills while you hold the note in tune for 1.2 s.
  - Streak counter, auto-advance through a scale in your vocal range, an octave-agnostic option, and a clearly labelled voice simulator for trying it without a microphone.
- **AI tutor**: Claude (`claude-opus-5-5`), streamed through a server-side endpoint (`server/tutor.ts`) so the API key never reaches the browser. If you agree, it gets your practice summary as context. It is never involved in note recognition.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the research, architecture, data model, roadmap and risks, and [docs/TESTING.md](docs/TESTING.md) for the test matrix and the **hardware test protocol**.

## Deployment

Every push to `main` runs the tests, builds the app and publishes it to GitHub Pages (`.github/workflows/pages.yml`). The Pages build sets `VITE_STATIC_SITE=1`, which switches the tutor to bring-your-own-key mode: the browser calls the Anthropic API directly (`src/tutor/claude.ts` holds the request shared with the local server endpoint).

## Status

All automated tests pass using simulated MIDI and synthesized audio. **I have not tested it with a physical keyboard or a real microphone yet.** Follow the hardware protocol in `docs/TESTING.md` before relying on the MIDI functionality.
