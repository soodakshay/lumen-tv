// Text handling for search: one normal form for titles and queries (see docs/ARCHITECTURE.md, "Search").

/** Provider decorations that never help to identify a title. */
const QUALITY = new Set(['4k', '8k', 'uhd', 'fhd', 'hd', 'sd', 'hevc', 'h264', 'h265', '2160p', '1080p', '1080i', '720p', '576p', '480p']);
export const STOP_WORDS = new Set(['the', 'a', 'an', 'of']);

const COUNTRIES =
  'EN|UK|US|GB|CA|AU|NZ|IE|FR|DE|ES|IT|PT|NL|BE|PL|TR|AR|IN|PK|RU|GR|SE|NO|DK|FI|CH|AT|BR|MX|IL|RO|HU|CZ|SK|BG|RS|HR|AL|PH|ZA|NG|LAT|ARB|MULTI';
// "EN | Name", "|UK| Name" (any 2-3 capitals between pipes), "[UK] Name", "(US) Name" and "UK: Name" (a known code, so "CSI: Miami" stays).
const PREFIX = new RegExp(`^\\s*(?:\\|?\\s*[A-Z]{2,3}\\s*\\||\\[(?:${COUNTRIES})\\]|\\((?:${COUNTRIES})\\)|(?:${COUNTRIES})\\s*:)\\s*`);
// "[4K]", "(2019)", "[FHD]", "(HEVC 1080p)": a bracket group holding only quality words, years or country codes.
const DECORATION = new RegExp(
  `\\s*[\\[(]\\s*(?:(?:${[...QUALITY].join('|')}|(?:19|20)\\d\\d|${COUNTRIES})(?:\\s+|\\s*[,/|]\\s*)?)+[\\])]`,
  'gi',
);

/**
 * Lowercase, no diacritics, punctuation as spaces, "&" as "and", no provider decorations, single spaces.
 * "EN | Star Trek: The Next Generation [4K] (2019)" -> "star trek the next generation".
 */
export function normalize(text: string): string {
  const stripped = text.replace(PREFIX, '').replace(DECORATION, ' ');
  const base = stripped
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/['’ʼ`]/g, '') // "Grey's" -> "greys"
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  const words = base.split(' ');
  const kept = words.filter((w) => !QUALITY.has(w));
  // A title that is only a decoration ("HD") stays searchable.
  return (kept.length ? kept : words).join(' ');
}

/** The stored search key: normalized and padded with spaces, so every word is " word" (prefix matching with LIKE '% w%'). */
export const searchKey = (text: string): string => ` ${normalize(text)} `;

export interface ParsedQuery {
  /** Whole normalized query ("star trek the next generation"). */
  norm: string;
  /** Words to match; stop words dropped when other words remain. */
  words: string[];
}

export function parseQuery(q: string): ParsedQuery {
  const norm = normalize(q);
  const all = norm === '' ? [] : norm.split(' ');
  const words = all.filter((w) => !STOP_WORDS.has(w));
  return { norm, words: words.length ? words : all };
}

/** Fuzzy matching only for words this long: short words give too many false hits. */
export const FUZZY_MIN = 5;

/** True when a and b differ by at most one insertion, deletion or substitution. */
export function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (i === a.length && i === b.length) return true;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** Does the query word match the title word as a prefix, allowing one typo when the query word is long enough? */
export function fuzzyPrefix(word: string, token: string): boolean {
  if (token.startsWith(word)) return true;
  if (word.length < FUZZY_MIN) return false;
  const n = word.length;
  return withinOneEdit(word, token.slice(0, n)) || withinOneEdit(word, token.slice(0, n - 1)) || withinOneEdit(word, token.slice(0, n + 1));
}

/** Every query word fuzzily prefixes some word of the (padded) search key. */
export function fuzzyMatches(words: string[], key: string): boolean {
  const tokens = key.trim().split(' ');
  return words.every((w) => tokens.some((t) => fuzzyPrefix(w, t)));
}
