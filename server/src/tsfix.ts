/**
 * Repair of HLS MPEG-TS segments whose video decode timestamps (DTS) run far behind presentation (PTS).
 *
 * Seen on a real provider: every video frame had PTS − DTS = 125.17 s plus the usual B-frame reordering, and the
 * packager interleaved by DTS, so each segment carried video for time T and audio for T − 125 s (an episode's first
 * twelve segments had no audio at all). Players fetch the segments around the playing position only: Safari started
 * episodes at 2:05 and stalled after seeks or resumes, hls.js stalled after seeks. Downloads were fine, as ffmpeg
 * reads the whole stream and writes each track's timing separately.
 *
 * A repaired segment keeps its own video, with DTS and PCR moved forward by the lag (DTS ≤ PTS still holds), and
 * carries the audio whose PTS falls in its time range, taken from the later segments where the provider put it.
 * PTS are never changed: picture and sound stay exactly as in sync as the provider made them.
 */

const PKT = 188;
const WRAP = 2 ** 33; // timestamps are 33-bit, 90 kHz
const VIDEO = new Set([0x01, 0x02, 0x10, 0x1b, 0x24]);
const AUDIO = new Set([0x03, 0x04, 0x0f, 0x11, 0x81, 0x87]);

/** Lags above this (90 kHz units: 2 s) are repaired. B-frame reordering alone stays well under a second. */
export const SKEW_MIN = 2 * 90_000;

export interface TsLayout {
  video: number;
  audio: number;
  pcr: number;
}

/** One audio PES: its PTS and its TS packets. */
export interface AudioUnit {
  pts: number;
  packets: Buffer[];
}

/** How far `a` is ahead of `b`, modulo the 33-bit wrap. */
const ahead = (a: number, b: number) => (((a - b) % WRAP) + WRAP) % WRAP;
/** a ≤ b (across a wrap). */
const notAfter = (a: number, b: number) => ahead(b, a) < WRAP / 2;

const pidOf = (p: Buffer) => ((p[1] & 0x1f) << 8) | p[2];

/** Where the payload starts, or -1 without one. */
function payloadAt(p: Buffer): number {
  const afc = (p[3] >> 4) & 3;
  if (!(afc & 1)) return -1;
  return afc & 2 ? 5 + p[4] : 4;
}

function* packets(seg: Buffer): Generator<Buffer> {
  for (let at = 0; at + PKT <= seg.length; at += PKT) if (seg[at] === 0x47) yield seg.subarray(at, at + PKT);
}

const readTs = (b: Buffer, o: number) =>
  ((b[o] >> 1) & 7) * 2 ** 30 + b[o + 1] * 2 ** 22 + (b[o + 2] >> 1) * 2 ** 15 + b[o + 3] * 2 ** 7 + (b[o + 4] >> 1);

function writeTs(b: Buffer, o: number, v: number) {
  v = ahead(v, 0);
  b[o] = (b[o] & 0xf0) | (Math.floor(v / 2 ** 30) << 1) | 1;
  b[o + 1] = Math.floor(v / 2 ** 22) & 0xff;
  b[o + 2] = ((Math.floor(v / 2 ** 15) & 0x7f) << 1) | 1;
  b[o + 3] = Math.floor(v / 2 ** 7) & 0xff;
  b[o + 4] = ((v % 128) << 1) | 1;
}

/** The PES header starting in this packet: PTS, DTS (= PTS when absent) and where DTS is written (-1: absent). */
function pesHeader(p: Buffer): { pts: number; dts: number; dtsAt: number } | null {
  const o = payloadAt(p);
  if (!(p[1] & 0x40) || o < 0 || o + 14 > PKT || p[o] !== 0 || p[o + 1] !== 0 || p[o + 2] !== 1) return null;
  const flags = p[o + 7] >> 6;
  if (flags < 2) return null;
  const pts = readTs(p, o + 9);
  return flags === 3 && o + 19 <= PKT ? { pts, dts: readTs(p, o + 14), dtsAt: o + 14 } : { pts, dts: pts, dtsAt: -1 };
}

/** The first program's video, audio and PCR PIDs (from the PAT and PMT), or null without both streams. */
export function tsLayout(seg: Buffer): TsLayout | null {
  let pmt = -1;
  for (const p of packets(seg)) {
    const o = payloadAt(p);
    if (!(p[1] & 0x40) || o < 0) continue;
    const t = o + 1 + p[o]; // after the pointer field
    const end = Math.min(t + 3 + (((p[t + 1] & 0x0f) << 8) | p[t + 2]) - 4, PKT); // before the CRC
    if (pidOf(p) === 0 && p[t] === 0x00) {
      for (let e = t + 8; e + 4 <= end && pmt < 0; e += 4) if ((p[e] << 8) | p[e + 1]) pmt = ((p[e + 2] & 0x1f) << 8) | p[e + 3];
    } else if (pidOf(p) === pmt && p[t] === 0x02) {
      const pcr = ((p[t + 8] & 0x1f) << 8) | p[t + 9];
      let video = -1;
      let audio = -1;
      for (let e = t + 12 + (((p[t + 10] & 0x0f) << 8) | p[t + 11]); e + 5 <= end; e += 5 + (((p[e + 3] & 0x0f) << 8) | p[e + 4])) {
        const pid = ((p[e + 1] & 0x1f) << 8) | p[e + 2];
        if (video < 0 && VIDEO.has(p[e])) video = pid;
        if (audio < 0 && AUDIO.has(p[e])) audio = pid;
      }
      return video >= 0 && audio >= 0 ? { video, audio, pcr } : null;
    }
  }
  return null;
}

/**
 * The segment's video timing: `skew`, the smallest PTS − DTS (90 kHz), and `start`, the earliest PTS. Null
 * without timestamped video.
 */
export function videoTiming(seg: Buffer, l: TsLayout): { skew: number; start: number } | null {
  let skew = Infinity;
  let start: number | null = null;
  for (const p of packets(seg)) {
    const h = pidOf(p) === l.video ? pesHeader(p) : null;
    if (!h) continue;
    skew = Math.min(skew, ahead(h.pts, h.dts));
    start = start === null || notAfter(h.pts, start) ? h.pts : start;
  }
  return start === null ? null : { skew, start };
}

/** Copies of the segment's audio packets, in order (small: the segment's buffer can go). */
export function audioPackets(seg: Buffer, l: TsLayout): Buffer[] {
  const out: Buffer[] = [];
  for (const p of packets(seg)) if (pidOf(p) === l.audio) out.push(Buffer.from(p));
  return out;
}

/** Audio packets grouped into PES units (packets before the first header belong to an earlier unit: dropped). */
export function audioUnits(audio: Buffer[]): AudioUnit[] {
  const units: AudioUnit[] = [];
  for (const p of audio) {
    const h = pesHeader(p);
    if (h) units.push({ pts: h.pts, packets: [p] });
    else units.at(-1)?.packets.push(p);
  }
  return units;
}

/** Moves a PCR forward by `by` (90 kHz), keeping its 27 MHz extension. */
function shiftPcr(p: Buffer, by: number) {
  const base = ahead(p[6] * 2 ** 25 + p[7] * 2 ** 17 + p[8] * 2 ** 9 + p[9] * 2 + (p[10] >> 7) + by, 0);
  p[6] = Math.floor(base / 2 ** 25) & 0xff;
  p[7] = Math.floor(base / 2 ** 17) & 0xff;
  p[8] = Math.floor(base / 2 ** 9) & 0xff;
  p[9] = Math.floor(base / 2) & 0xff;
  p[10] = ((base % 2) << 7) | (p[10] & 0x7f);
}

/**
 * The repaired segment: its own packets except its audio, video DTS and PCR moved forward by `skew`, and the
 * audio units whose PTS is in [from, to) (to null: from on) placed before the first video frame decoded after
 * them. Audio packets keep their continuity counters: units are taken in their original order, so consecutive
 * repaired segments continue each other's.
 */
export function repairSegment(seg: Buffer, l: TsLayout, skew: number, units: AudioUnit[], from: number, to: number | null): Buffer {
  const span = to === null ? WRAP / 2 : ahead(to, from);
  const audio = units.filter((u) => ahead(u.pts, from) < span);
  const out: Buffer[] = [];
  let next = 0;
  const audioUntil = (dts: number) => {
    for (; next < audio.length && notAfter(audio[next].pts, dts); next++) out.push(...audio[next].packets);
  };
  for (const src of packets(seg)) {
    const pid = pidOf(src);
    if (pid === l.audio) continue;
    const p = Buffer.from(src);
    const h = pid === l.video ? pesHeader(p) : null;
    if (h) {
      const dts = h.dts + (h.dtsAt < 0 ? 0 : skew);
      if (h.dtsAt >= 0) writeTs(p, h.dtsAt, dts);
      audioUntil(dts);
    }
    // A PCR: adaptation field present, long enough, PCR flag set.
    if (pid === l.pcr && p[3] & 0x20 && p[4] >= 7 && p[5] & 0x10) shiftPcr(p, skew);
    out.push(p);
  }
  for (; next < audio.length; next++) out.push(...audio[next].packets);
  return Buffer.concat(out);
}

/** How many segments past the repaired one a repair may read. */
export const fixLimits = { ahead: 40 };

const ignore = () => {};

/**
 * Repairs `seg` when its video lags (see the top of this file). `read(i)` gives the i-th segment after it
 * (1 ≤ i ≤ count); `skew` is the lag already used for this stream (its DTS stay in order across segments).
 * Null when the segment needs no repair (or can't get one).
 *
 * The audio for the segment's time range is where the lag says (lag / segment length segments later), give or
 * take: reading starts there, then widens until a unit before the range and one after it bound what was read.
 * So a repair reads about three segments, not the dozen in between.
 */
export async function fixSegment(
  seg: Buffer,
  opts: { skew?: number; count: number; read: (i: number) => Promise<Buffer> },
): Promise<{ data: Buffer; skew: number } | null> {
  const l = tsLayout(seg);
  const t = l && videoTiming(seg, l);
  if (!t || t.skew < SKEW_MIN) return null;
  const layout = l!;
  const next = opts.count ? await opts.read(1) : null;
  const nt = next && videoTiming(next, layout);
  if (next && !nt) return null;
  const to = nt ? nt.start : null;
  const runs = new Map<number, Promise<Buffer[]>>([[0, Promise.resolve(audioPackets(seg, layout))]]);
  if (next) runs.set(1, Promise.resolve(audioPackets(next, layout)));
  const audio = (i: number) => {
    if (!runs.has(i)) runs.set(i, opts.read(i).then((b) => audioPackets(b, layout)));
    return runs.get(i)!;
  };
  const firstPts = (a: Buffer[]) => audioUnits(a)[0]?.pts;
  const lastPts = (a: Buffer[]) => audioUnits(a).at(-1)?.pts;

  let lo = nt ? Math.min(Math.round(t.skew / Math.max(ahead(nt.start, t.start), 1)), opts.count) : 0;
  let hi = lo;
  audio(Math.min(lo + 1, opts.count)).catch(ignore); // the range usually spans two segments: start both
  for (let p = firstPts(await audio(lo)); lo > 0 && (p === undefined || !notAfter(p, t.start)); p = firstPts(await audio(lo))) lo--;
  for (let p = lastPts(await audio(hi)); hi < opts.count && (p === undefined || !notAfter(to!, p)); p = lastPts(await audio(hi))) hi++;
  const found: Buffer[] = [];
  for (let i = lo; i <= hi; i++) found.push(...(await audio(i)));
  const skew = Math.min(opts.skew ?? t.skew, t.skew);
  return { data: repairSegment(seg, layout, skew, audioUnits(found), t.start, to), skew };
}
