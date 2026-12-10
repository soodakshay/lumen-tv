/**
 * Audio tracks and languages. ffmpeg prints the input's streams to stderr (at log level info); we read
 * the audio ones from there instead of probing the provider again (most portals allow one stream per MAC).
 */

/** Languages offered for "Preferred audio language": canonical ISO 639-2 code → name and the codes streams use. */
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

export interface AudioTrack {
  /** Position among the input's audio streams (ffmpeg `0:a:<index>`). */
  index: number;
  language: string | null;
  title: string | null;
  codec: string;
  channels: string | null;
}

/** The input's audio streams, from ffmpeg's stderr; null until the whole input listing has been printed. */
export function parseAudioTracks(stderr: string): AudioTrack[] | null {
  const start = stderr.indexOf('Input #0');
  const end = stderr.search(/^(Output #0|Stream mapping:)/m);
  if (start < 0 || end < start) return null;
  const tracks: AudioTrack[] = [];
  const blocks = stderr.slice(start, end).split(/^\s*Stream #/m).slice(1);
  for (const b of blocks) {
    const m = /^0:\d+(?:\[0x[0-9a-f]+\])?(?:\((\w+)\))?: Audio: (\w+)([^\n]*)/.exec(b);
    if (!m) continue;
    const channels = /, (mono|stereo|\d\.\d(?:\(\w+\))?|\d+ channels)(?:,|$)/.exec(m[3]);
    const title = /^\s+title\s*: (.+)$/m.exec(b);
    tracks.push({
      index: tracks.length,
      language: m[1] && m[1] !== 'und' ? m[1] : null,
      title: title ? title[1].trim() : null,
      codec: m[2],
      channels: channels ? channels[1] : null,
    });
  }
  return tracks;
}

/** Index of the first track in `language` (a LANGUAGES key), else null. */
export function preferredTrack(tracks: AudioTrack[], language: string): number | null {
  const codes = LANGUAGES[language]?.codes ?? [];
  return tracks.find((t) => t.language && codes.includes(t.language.toLowerCase()))?.index ?? null;
}
