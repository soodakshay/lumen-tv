import { describe, expect, test } from 'vitest';
import { fuzzyMatches, fuzzyPrefix, normalize, parseQuery, searchKey, withinOneEdit } from '../src/searchText.ts';

describe('normalize', () => {
  test('lowercases, strips diacritics and collapses whitespace', () => {
    expect(normalize('  Amélie   Poulain ')).toBe('amelie poulain');
    expect(normalize('Crème BRÛLÉE')).toBe('creme brulee');
    expect(normalize('Cyrillic Привет')).toBe('cyrillic привет');
  });

  test('punctuation becomes spaces', () => {
    expect(normalize("Star Trek: The Next Generation")).toBe('star trek the next generation');
    expect(normalize('A-B – C — D. E, F! G? H (J) [K] L/M_N')).toBe('a b c d e f g h j k l m n');
    expect(normalize('...')).toBe('');
  });

  test('apostrophes are removed, not turned into spaces', () => {
    expect(normalize("Grey's Anatomy")).toBe('greys anatomy');
    expect(normalize('Grey’s Anatomy')).toBe('greys anatomy');
    expect(normalize('Grey\u02bcs `Anatomy`')).toBe('greys anatomy');
    expect(normalize("Don't")).toBe('dont');
  });

  test('"&" is "and"', () => {
    expect(normalize('Tom & Jerry')).toBe('tom and jerry');
    expect(normalize('Tom&Jerry')).toBe('tom and jerry');
    expect(normalize('Tom and Jerry')).toBe(normalize('Tom & Jerry'));
  });

  test('provider prefixes are removed', () => {
    expect(normalize('EN | Star Trek')).toBe('star trek');
    expect(normalize('|UK| BBC One')).toBe('bbc one');
    expect(normalize('| FR | Canal+')).toBe('canal');
    expect(normalize('UK: BBC One')).toBe('bbc one');
    expect(normalize('[US] Friends')).toBe('friends');
    expect(normalize('(DE) Tatort')).toBe('tatort');
    // Not a country code: part of the title.
    expect(normalize('CSI: Miami')).toBe('csi miami');
    expect(normalize('NCIS: Los Angeles')).toBe('ncis los angeles');
  });

  test('quality and year decorations are removed', () => {
    expect(normalize('Dune [4K]')).toBe('dune');
    expect(normalize('Dune (2021)')).toBe('dune');
    expect(normalize('Dune [FHD] (2021)')).toBe('dune');
    expect(normalize('Dune (HEVC 1080p)')).toBe('dune');
    expect(normalize('Dune [UK, 4K]')).toBe('dune');
    expect(normalize('Sky Sports FHD')).toBe('sky sports');
    expect(normalize('EN | Movie Title (2019) [4K]')).toBe('movie title');
    // Real words in brackets and bare years stay.
    expect(normalize('Show (Uncut)')).toBe('show uncut');
    expect(normalize('Blade Runner 2049')).toBe('blade runner 2049');
  });

  test('a title made only of a decoration is kept', () => {
    expect(normalize('HD')).toBe('hd');
    expect(normalize('')).toBe('');
  });

  test('searchKey pads with spaces', () => {
    expect(searchKey('The Office!')).toBe(' the office ');
    expect(searchKey('')).toBe('  ');
  });
});

describe('parseQuery', () => {
  test('drops stop words when other words remain', () => {
    expect(parseQuery('The Lord of the Rings')).toEqual({ norm: 'the lord of the rings', words: ['lord', 'rings'] });
    expect(parseQuery('the')).toEqual({ norm: 'the', words: ['the'] });
    expect(parseQuery('a of')).toEqual({ norm: 'a of', words: ['a', 'of'] });
  });

  test('empty after normalizing', () => {
    expect(parseQuery(' ?! ')).toEqual({ norm: '', words: [] });
  });
});

describe('typo matching', () => {
  test('withinOneEdit', () => {
    expect(withinOneEdit('generation', 'generation')).toBe(true);
    expect(withinOneEdit('generaton', 'generation')).toBe(true); // missing letter
    expect(withinOneEdit('generation', 'generaton')).toBe(true); // extra letter
    expect(withinOneEdit('generation', 'generatian')).toBe(true); // substitution
    expect(withinOneEdit('generation', 'generatoin')).toBe(false); // swap = two edits
    expect(withinOneEdit('abc', 'abcde')).toBe(false);
    expect(withinOneEdit('abcd', 'abcdx')).toBe(true);
  });

  test('fuzzyPrefix: prefixes, and one typo only from 5 characters', () => {
    expect(fuzzyPrefix('gen', 'generation')).toBe(true);
    expect(fuzzyPrefix('gem', 'generation')).toBe(false); // too short for typos
    expect(fuzzyPrefix('generaton', 'generation')).toBe(true);
    expect(fuzzyPrefix('genaration', 'generation')).toBe(true);
    expect(fuzzyPrefix('generxtion', 'generation')).toBe(true);
    expect(fuzzyPrefix('trekk', 'trek')).toBe(true); // token shorter than the word
    expect(fuzzyPrefix('treck', 'trek')).toBe(true);
    expect(fuzzyPrefix('xyzzy', 'trek')).toBe(false);
    expect(fuzzyPrefix('generatnn', 'generation')).toBe(false);
  });

  test('fuzzyMatches needs every word to match some word', () => {
    const key = searchKey('Star Trek: The Next Generation');
    expect(fuzzyMatches(['star', 'trek', 'generaton'], key)).toBe(true);
    expect(fuzzyMatches(['star', 'wars'], key)).toBe(false);
  });
});
