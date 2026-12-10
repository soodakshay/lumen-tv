import { expect, test } from 'vitest';
import { languageName, serverTrackLabel } from '../../src/tracks';

test('languageName knows 2- and 3-letter codes and regions; unknown codes are shown as-is', () => {
  expect(languageName('eng')).toBe('English');
  expect(languageName('fr-CA')).toBe('French');
  expect(languageName('DEU')).toBe('German');
  expect(languageName('xho')).toBe('XHO');
  expect(languageName('und')).toBeNull();
  expect(languageName('')).toBeNull();
  expect(languageName(null)).toBeNull();
});

test('server track labels: language (or number), title, channels', () => {
  const t = { index: 1, language: 'eng', title: 'Commentary', codec: 'ac3', channels: '5.1(side)' };
  expect(serverTrackLabel(t)).toBe('English · Commentary · 5.1');
  expect(serverTrackLabel({ ...t, language: null, title: null, channels: 'stereo' })).toBe('Track 2 · stereo');
  expect(serverTrackLabel({ ...t, title: null, channels: null })).toBe('English');
});
