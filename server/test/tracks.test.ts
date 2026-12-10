import { describe, expect, test } from 'vitest';
import { LANGUAGES, parseAudioTracks, preferredTrack } from '../src/tracks.ts';

// Captured from ffmpeg 9.1 (-loglevel info) reading an MPEG-TS with two AC-3 tracks, plus an mkv-style block.
const REAL = `Input #0, mpegts, from 'in.ts':
  Duration: 00:00:06.01, start: 1.474200, bitrate: 290 kb/s
  Program 1
    Metadata:
      service_name    : Service01
  Stream #0:0[0x100]: Video: h264 (High) ([27][0][0][0] / 0x001B), yuv420p(progressive), 320x240 [SAR 1:1 DAR 4:3], 25 fps, 25 tbr, 90k tbn
  Stream #0:1[0x101](fre): Audio: ac3 (AC-3 / 0x332D4341), 44100 Hz, mono, fltp, 96 kb/s, start 1.474200
  Stream #0:2[0x102](eng): Audio: eac3, 48000 Hz, 5.1(side), fltp, 640 kb/s (default)
    Metadata:
      title           : Original Mix
  Stream #0:3(und): Audio: aac (LC), 48000 Hz, stereo, fltp
  Stream #0:4: Audio: opus, 48000 Hz, 3 channels, fltp
  Stream #0:5(eng): Subtitle: subrip
  Stream #0:6: Audio: pcm_s16le, 48000 Hz
Stream mapping:
  Stream #0:0 -> #0:0 (copy)
  Stream #0:1 -> #0:1 (ac3 (native) -> aac (native))
`;

describe('parseAudioTracks', () => {
  test('lists the input audio streams with language, title, codec and channels', () => {
    expect(parseAudioTracks(REAL)).toEqual([
      { index: 0, language: 'fre', title: null, codec: 'ac3', channels: 'mono' },
      { index: 1, language: 'eng', title: 'Original Mix', codec: 'eac3', channels: '5.1(side)' },
      { index: 2, language: null, title: null, codec: 'aac', channels: 'stereo' },
      { index: 3, language: null, title: null, codec: 'opus', channels: '3 channels' },
      { index: 4, language: null, title: null, codec: 'pcm_s16le', channels: null },
    ]);
  });

  test('null until the listing is complete; an input without audio has no tracks', () => {
    expect(parseAudioTracks('')).toBeNull();
    expect(parseAudioTracks(REAL.slice(0, REAL.indexOf('Stream mapping')))).toBeNull();
    expect(parseAudioTracks("Output #0, hls\nInput #0, x\n")).toBeNull();
    expect(parseAudioTracks("Input #0, mpegts\n  Stream #0:0: Video: h264\nOutput #0, hls, to 'x':\n")).toEqual([]);
  });
});

test('preferredTrack matches any code the language goes by', () => {
  const tracks = parseAudioTracks(REAL)!;
  expect(preferredTrack(tracks, 'eng')).toBe(1);
  expect(preferredTrack(tracks, 'fre')).toBe(0);
  expect(preferredTrack([{ ...tracks[0], language: 'FRA' }], 'fre')).toBe(0);
  expect(preferredTrack(tracks, 'hin')).toBeNull();
  expect(preferredTrack(tracks, 'xyz')).toBeNull();
  expect(Object.keys(LANGUAGES)).toContain('eng');
});
