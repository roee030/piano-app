/**
 * One input pipeline for the Songs and Sing screens: a USB-MIDI keyboard,
 * clicks on the on-screen piano, and the computer keyboard all produce the
 * same note events and the same reactive set of held keys.
 *
 * The Web MIDI connection itself (permission, device list, hot-plugging via
 * `onstatechange`, reconnecting by name) is the app's shared
 * `MidiConnectionManager`, so every screen sees the same device; this hook
 * claims its key events while the screen is mounted and gives them back on
 * unmount. Without Web MIDI (Safari, http) it still works with the on-screen
 * piano and the computer keyboard.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { app } from '../../app/controller';
import { useStore } from '../../ui/hooks';

export type InputSource = 'midi' | 'screen' | 'keys';

export interface NoteInput {
  type: 'on' | 'off';
  midi: number;
  velocity: number;
  /** performance.now() ms */
  time: number;
  source: InputSource;
}

/** Computer keys from C upward: A W S E D F T G Y H U J K O L P ; */
const KEY_OFFSETS: Record<string, number> = {
  a: 0, w: 1, s: 2, e: 3, d: 4, f: 5, t: 6, g: 7, y: 8, h: 9, u: 10, j: 11, k: 12, o: 13, l: 14, p: 15, ';': 16,
};
export const QWERTY_HINT = 'A W S E D F T G Y H U J K O L P ; play C upward · Z / X change octave';

/** Sliders and checkboxes keep the focus after a click but take no text, so the keys still play */
const isToggle = (t: HTMLElement) => t instanceof HTMLInputElement && ['range', 'checkbox'].includes(t.type);
const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && !isToggle(t) && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName));

export function useWebMidi(onNote: (e: NoteInput) => void, opts: { qwerty?: boolean } = {}) {
  const midi = useStore(app.midi);
  const [activeNotes, setActive] = useState<Set<number>>(() => new Set());
  const [octave, setOctave] = useState(4);
  const handler = useRef(onNote);
  handler.current = onNote;
  const sources = useRef(new Map<number, Set<InputSource>>());

  const emit = useCallback((type: 'on' | 'off', midiNote: number, velocity: number, time: number, source: InputSource) => {
    const set = sources.current.get(midiNote) ?? new Set<InputSource>();
    const wasDown = set.size > 0;
    if (type === 'on') {
      // A repeated press from the same source re-strikes the key
      if (set.has(source)) handler.current({ type: 'off', midi: midiNote, velocity: 0, time, source });
      set.add(source);
      sources.current.set(midiNote, set);
      handler.current({ type: 'on', midi: midiNote, velocity, time, source });
    } else {
      if (!set.has(source)) return;
      set.delete(source);
      if (set.size === 0) sources.current.delete(midiNote);
      if (wasDown && set.size === 0) handler.current({ type: 'off', midi: midiNote, velocity: 0, time, source });
    }
    setActive(new Set(sources.current.keys()));
  }, []);

  // Physical MIDI keys
  useEffect(() => {
    const release = app.claimNotes((e) => emit(e.type, e.midi, e.velocity, e.time, 'midi'));
    return () => {
      release();
      const now = performance.now();
      for (const [m, set] of [...sources.current]) for (const s of [...set]) emit('off', m, 0, now, s);
    };
  }, [emit]);

  // Computer keyboard (skipped while the dev-only ?sim simulator owns the keys)
  const octaveRef = useRef(octave);
  octaveRef.current = octave;
  useEffect(() => {
    if (!opts.qwerty) return;
    if (import.meta.env.DEV && new URLSearchParams(location.search).has('sim')) return;
    const down = new Map<string, number>();
    const onDown = (e: KeyboardEvent) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      const k = e.key.toLowerCase();
      if (k === 'z') return setOctave((o) => Math.max(1, o - 1));
      if (k === 'x') return setOctave((o) => Math.min(7, o + 1));
      const off = KEY_OFFSETS[k];
      if (off === undefined || down.has(k)) return;
      const m = (octaveRef.current + 1) * 12 + off;
      down.set(k, m);
      emit('on', m, 96, performance.now(), 'keys');
    };
    const onUp = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      const m = down.get(k);
      if (m === undefined) return;
      down.delete(k);
      emit('off', m, 0, performance.now(), 'keys');
    };
    const onBlur = () => {
      for (const [k, m] of down) {
        emit('off', m, 0, performance.now(), 'keys');
        down.delete(k);
      }
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', onBlur);
      onBlur();
    };
  }, [opts.qwerty, emit]);

  const press = useCallback((m: number, velocity = 96) => emit('on', m, velocity, performance.now(), 'screen'), [emit]);
  const release = useCallback((m: number) => emit('off', m, 0, performance.now(), 'screen'), [emit]);

  const device = midi.devices.find((d) => d.id === midi.selectedId);
  return {
    status: midi.status,
    /** Web MIDI is available in this browser and context */
    supported: midi.status !== 'unsupported' && midi.status !== 'insecure',
    connected: midi.status === 'ready' && midi.connected,
    deviceName: device?.name ?? (midi.selectedId ? 'All inputs' : null),
    devices: midi.devices,
    selectedId: midi.selectedId,
    connect: () => app.initMidi(),
    select: (id: string | null) => app.selectDevice(id),
    activeNotes,
    press,
    release,
    octave,
    setOctave,
  };
}
