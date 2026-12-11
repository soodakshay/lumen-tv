// MPEG-TS test streams: PAT (with a network entry), PMT (H.264 on VIDEO_PID carrying the PCR, AAC on AUDIO_PID),
// one small PES per frame. Timestamps are in 90 kHz units and wrap at 2^33 like real ones.

export const VIDEO_PID = 0x100;
export const AUDIO_PID = 0x101;
const PMT_PID = 0x1000;
const WRAP = 2 ** 33;
const S = 90_000; // one second

/** A video frame (PTS; DTS absent: PTS only; a PCR in its first packet), an audio frame (`parts` packets), or a PES without timestamps. */
export type Item = { video: number; dts?: number; pcr?: number } | { audio: number; parts?: number } | { untimed: number };

const mod = (v: number) => ((v % WRAP) + WRAP) % WRAP;

function stamp(prefix: number, v: number): number[] {
  v = mod(v);
  return [(prefix << 4) | (Math.floor(v / 2 ** 30) << 1) | 1, Math.floor(v / 2 ** 22) & 0xff, ((Math.floor(v / 2 ** 15) & 0x7f) << 1) | 1, Math.floor(v / 2 ** 7) & 0xff, ((v % 128) << 1) | 1];
}

/** One packet: `payload` after an adaptation field that fills the rest (with a PCR when given). */
function packet(pid: number, pusi: boolean, cc: number, payload: number[], pcr?: number): Buffer {
  const b = Buffer.alloc(188, 0xff);
  b[0] = 0x47;
  b[1] = (pusi ? 0x40 : 0) | (pid >> 8);
  b[2] = pid & 0xff;
  const room = 184 - payload.length;
  if (room === 0) {
    b[3] = 0x10 | cc;
  } else {
    b[3] = 0x30 | cc;
    b[4] = room - 1; // adaptation_field_length
    if (room > 1) b[5] = pcr === undefined ? 0 : 0x10;
    if (pcr !== undefined) {
      const base = mod(pcr);
      b.set([Math.floor(base / 2 ** 25) & 0xff, Math.floor(base / 2 ** 17) & 0xff, Math.floor(base / 2 ** 9) & 0xff, Math.floor(base / 2) & 0xff, ((base % 2) << 7) | 0x7e, 0x55], 6);
    }
  }
  b.set(payload, 188 - payload.length);
  return b;
}

const section = (pid: number, body: number[]) => {
  const p = Buffer.alloc(188, 0xff);
  p.set([0x47, 0x40 | (pid >> 8), pid & 0xff, 0x10, 0, ...body, 0, 0, 0, 0], 0); // pointer 0, section, CRC (unchecked)
  return p;
};

/** A packet with only a PCR (an adaptation field, no payload). */
export function pcrPacket(pid: number, pcr: number): Buffer {
  const p = packet(pid, false, 0, [], pcr);
  p[3] = 0x20; // adaptation field only
  return p;
}

/** PAT and PMT (`audio: false`: a PMT without the audio stream). */
export function psi(audio = true): Buffer[] {
  const streams = [0x1b, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 0xff, 0xf0, 0, ...(audio ? [0x0f, 0xe0 | (AUDIO_PID >> 8), AUDIO_PID & 0xff, 0xf0, 0] : [])];
  return [
    // program 0 → network PID 0x10, program 1 → the PMT
    section(0, [0x00, 0xb0, 17, 0, 1, 0xc1, 0, 0, 0, 0, 0xe0, 0x10, 0, 1, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff]),
    section(PMT_PID, [0x02, 0xb0, 13 + streams.length, 0, 1, 0xc1, 0, 0, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 0xff, 0xf0, 0, ...streams]),
  ];
}

/** A segment of `items` (PAT and PMT first unless `psi: false`). Continuity counters run per PID (from `cc`). */
export function segment(items: Item[], opts: { psi?: boolean; audio?: boolean; cc?: Map<number, number> } = {}): Buffer {
  const cc = opts.cc ?? new Map<number, number>();
  const next = (pid: number) => {
    const n = cc.get(pid) ?? 0;
    cc.set(pid, (n + 1) % 16);
    return n;
  };
  const out = opts.psi === false ? [] : psi(opts.audio);
  for (const it of items) {
    if ('video' in it) {
      const head = it.dts === undefined ? [0x80, 0x80, 5, ...stamp(2, it.video)] : [0x80, 0xc0, 10, ...stamp(3, it.video), ...stamp(1, it.dts)];
      out.push(packet(VIDEO_PID, true, next(VIDEO_PID), [0, 0, 1, 0xe0, 0, 0, ...head, 9, 9, 9, 9], it.pcr));
    } else if ('audio' in it) {
      out.push(packet(AUDIO_PID, true, next(AUDIO_PID), [0, 0, 1, 0xc0, 0, 0, 0x80, 0x80, 5, ...stamp(2, it.audio), 7, 7, 7, 7]));
      for (let i = 1; i < (it.parts ?? 1); i++) out.push(packet(AUDIO_PID, false, next(AUDIO_PID), [7, 7, 7, 7]));
    } else {
      out.push(packet(VIDEO_PID, true, next(VIDEO_PID), [0, 0, 1, 0xe0, 0, 0, 0x80, 0x00, 0, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9]));
    }
  }
  return Buffer.concat(out);
}

/** A segment's PES timestamps on `pid`, in order (DTS = PTS when absent). */
export function pesTimes(seg: Buffer, pid: number): { pts: number; dts: number }[] {
  const out: { pts: number; dts: number }[] = [];
  const read = (b: Buffer, o: number) => ((b[o] >> 1) & 7) * 2 ** 30 + b[o + 1] * 2 ** 22 + (b[o + 2] >> 1) * 2 ** 15 + b[o + 3] * 2 ** 7 + (b[o + 4] >> 1);
  for (let at = 0; at + 188 <= seg.length; at += 188) {
    const p = seg.subarray(at, at + 188);
    if ((((p[1] & 0x1f) << 8) | p[2]) !== pid || !(p[1] & 0x40)) continue;
    const o = p[3] & 0x20 ? 5 + p[4] : 4;
    const pts = read(p, o + 9);
    out.push({ pts, dts: p[o + 7] >> 6 === 3 ? read(p, o + 14) : pts });
  }
  return out;
}

/** The PCR bases (90 kHz) in a segment, in order. */
export function pcrs(seg: Buffer): number[] {
  const out: number[] = [];
  for (let at = 0; at + 188 <= seg.length; at += 188) {
    const p = seg.subarray(at, at + 188);
    if (p[3] & 0x20 && p[4] >= 7 && p[5] & 0x10) out.push(p[6] * 2 ** 25 + p[7] * 2 ** 17 + p[8] * 2 ** 9 + p[9] * 2 + (p[10] >> 7));
  }
  return out;
}

/**
 * A stream packaged like the provider's: `count` segments of `per` video frames (a multiple of 3), one per `step`,
 * decoded in P-B-B groups; every frame's PTS is its DTS plus `lag` (plus the reordering). Audio frames every
 * `step / 2` cover the video's display time (from `audioFrom`, default its first PTS, to its end). Like the
 * packager, packets are interleaved by decode time (video DTS, audio PTS), so the audio for a moment sits with the
 * video decoded then, `lag` later in the stream. Audio left after the last video frame goes into the last segment.
 */
export function laggingStream(o: { count: number; per: number; step?: number; lag: number; start?: number; audioFrom?: number }) {
  const step = o.step ?? S;
  const start = o.start ?? 10 * S;
  const frames = o.count * o.per;
  const video = Array.from({ length: frames }, (_, i) => {
    const shown = i % 3 === 0 ? i + 2 : i - 1; // P(k+2) B(k) B(k+1)
    const dts = start + i * step;
    return { video: start + o.lag + (shown + 1) * step, dts, pcr: dts - S / 10 };
  });
  const firstPts = start + o.lag + step;
  const endPts = start + o.lag + (frames + 1) * step;
  const audio: number[] = [];
  for (let t = o.audioFrom ?? firstPts; t < endPts; t += step / 2) audio.push(t);
  const segments: Item[][] = [];
  let a = 0;
  video.forEach((v, i) => {
    if (i % o.per === 0) segments.push([]);
    const seg = segments.at(-1)!;
    for (; a < audio.length && audio[a] < v.dts; a++) seg.push({ audio: audio[a], parts: a % 2 ? 2 : 1 });
    seg.push(v);
  });
  for (; a < audio.length; a++) segments.at(-1)!.push({ audio: audio[a], parts: a % 2 ? 2 : 1 });
  /** Where each segment's video starts showing. */
  const starts = segments.map((_, j) => start + o.lag + (j * o.per + 1) * step);
  const cc = new Map<number, number>(); // continuity counters run on across segments, as in a real stream
  return { segments: segments.map((items) => segment(items, { cc })), starts, audio, video };
}
