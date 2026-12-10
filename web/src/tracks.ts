// Audio and subtitle tracks in the player.
//  - Server-converted streams (remux): the server lists the input's audio tracks; switching restarts the
//    stream on the chosen one at the current position (see PlayerOverlay).
//  - Everything else (provider HLS, MP4 files, downloads): Safari's own video.audioTracks / textTracks.
// The preferred audio language (Settings) is picked automatically when nothing was chosen by hand.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { api } from './api';
import type { PlayResult } from './types';

/** Same keys as the server's LANGUAGES (server/src/tracks.ts). */
export const LANGUAGES: Record<string, { name: string; codes: string[] }> = {
  eng: { name: 'English', codes: ['eng', 'en'] },
  fre: { name: 'French', codes: ['fre', 'fra', 'fr'] },
  spa: { name: 'Spanish', codes: ['spa', 'es'] },
  ger: { name: 'German', codes: ['ger', 'deu', 'de'] },
  ita: { name: 'Italian', codes: ['ita', 'it'] },
  por: { name: 'Portuguese', codes: ['por', 'pt'] },
  dut: { name: 'Dutch', codes: ['dut', 'nld', 'nl'] },
  pol: { name: 'Polish', codes: ['pol', 'pl'] },
  rus: { name: 'Russian', codes: ['rus', 'ru'] },
  tur: { name: 'Turkish', codes: ['tur', 'tr'] },
  ara: { name: 'Arabic', codes: ['ara', 'ar'] },
  hin: { name: 'Hindi', codes: ['hin', 'hi'] },
  urd: { name: 'Urdu', codes: ['urd', 'ur'] },
  pan: { name: 'Punjabi', codes: ['pan', 'pa'] },
};

/** "en", "eng", "en-US" → "English"; unknown codes come back upper-cased; empty → null. */
export function languageName(code: string | null | undefined): string | null {
  if (!code || code === 'und') return null;
  const c = code.toLowerCase().split('-')[0];
  return Object.values(LANGUAGES).find((l) => l.codes.includes(c))?.name ?? code.toUpperCase();
}

function isLanguage(code: string | null | undefined, pref: string): boolean {
  return Boolean(code && LANGUAGES[pref]?.codes.includes(code.toLowerCase().split('-')[0]));
}

export interface ServerAudioTrack {
  index: number;
  language: string | null;
  title: string | null;
  codec: string;
  channels: string | null;
}
export interface TrackOption {
  label: string;
  selected: boolean;
}

/** Minimal shapes of Safari's AudioTrack(List) (not in TypeScript's DOM types). */
interface NativeAudioTrack {
  label: string;
  language: string;
  enabled: boolean;
}
type NativeList<T> = ArrayLike<T> & EventTarget;
interface NativeLists {
  audioTracks?: NativeList<NativeAudioTrack>;
  textTracks?: NativeList<TextTrack>;
}
/** Track lists the browser supports (Chrome has no audioTracks; some engines lack textTracks). */
const listsOf = (v: HTMLVideoElement | null) => {
  const { audioTracks, textTracks } = (v ?? {}) as NativeLists;
  const ok = <T,>(l?: NativeList<T>) => (l && typeof l.addEventListener === 'function' ? l : undefined);
  return { audio: ok(audioTracks), text: ok(textTracks) };
};

const channelsLabel = (c: string | null) => (c === 'mono' || c === 'stereo' ? c : c ? c.replace(/\(.*\)/, '') : null);

export function serverTrackLabel(t: ServerAudioTrack): string {
  return [languageName(t.language) ?? `Track ${t.index + 1}`, t.title, channelsLabel(t.channels)].filter(Boolean).join(' · ');
}

/**
 * The audio and subtitle choices for what's playing. `onServerAudio(index)` is called when a server-converted
 * stream should restart on another audio track.
 */
export function useTracks(
  videoRef: RefObject<HTMLVideoElement | null>,
  source: PlayResult | null,
  preferred: string,
  onServerAudio: (index: number) => void,
) {
  const [server, setServer] = useState<{ audio: ServerAudioTrack[]; selected: number | null } | null>(null);
  const [, setVersion] = useState(0);
  const picked = useRef(false); // the viewer chose audio by hand: don't apply the preference over it
  const sid = source?.type === 'hls' ? source.sessionId : '';

  useEffect(() => {
    setServer(null);
    if (!sid) return;
    let cancelled = false;
    api<{ native: boolean; audio: ServerAudioTrack[]; selected: number | null }>(`/api/streams/${sid}/tracks`)
      .then((r) => !cancelled && !r.native && setServer(r))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sid]);

  // Native tracks: follow the lists, and apply the preferred language as tracks appear.
  useEffect(() => {
    if (!source) return;
    const { audio, text } = listsOf(videoRef.current);
    const update = () => {
      if (audio && preferred && !picked.current) {
        const list = Array.from(audio);
        const want = list.find((t) => isLanguage(t.language, preferred));
        if (want && !want.enabled) for (const t of list) t.enabled = t === want;
      }
      setVersion((n) => n + 1);
    };
    const lists = [text, audio].filter((l) => l !== undefined);
    for (const l of lists) for (const e of ['addtrack', 'removetrack', 'change']) l.addEventListener(e, update);
    update();
    return () => {
      for (const l of lists) for (const e of ['addtrack', 'removetrack', 'change']) l.removeEventListener(e, update);
    };
  }, [videoRef, source, preferred]);

  const native = listsOf(videoRef.current);
  const nativeAudio = Array.from(native.audio ?? []);
  const subs = Array.from(native.text ?? []).filter((t) => t.kind === 'subtitles' || t.kind === 'captions');

  const audio: TrackOption[] = server
    ? server.audio.map((t) => ({ label: serverTrackLabel(t), selected: t.index === server.selected }))
    : nativeAudio.map((t, i) => ({ label: t.label || languageName(t.language) || `Track ${i + 1}`, selected: t.enabled }));
  const subtitles: TrackOption[] = subs.map((t, i) => ({
    label: t.label || languageName(t.language) || `Subtitles ${i + 1}`,
    selected: t.mode === 'showing',
  }));

  const pickAudio = useCallback(
    (i: number) => {
      picked.current = true;
      if (server) {
        if (i !== server.selected) onServerAudio(server.audio[i].index);
        return;
      }
      nativeAudio.forEach((t, j) => (t.enabled = j === i));
      setVersion((n) => n + 1);
    },
    [server, nativeAudio, onServerAudio],
  );
  /** -1 turns subtitles off. */
  const pickSubtitle = useCallback(
    (i: number) => {
      subs.forEach((t, j) => (t.mode = j === i ? 'showing' : 'disabled'));
      setVersion((n) => n + 1);
    },
    [subs],
  );

  return { audio, subtitles, pickAudio, pickSubtitle };
}
