import { describe, expect, test } from 'vitest';
import { audioPackets, audioUnits, fixSegment, repairSegment, SKEW_MIN, tsLayout, videoTiming } from '../src/tsfix.ts';
import { AUDIO_PID, laggingStream, pcrPacket, pcrs, pesTimes, segment, VIDEO_PID } from './helpers/ts.ts';

const S = 90_000;
const WRAP = 2 ** 33;
const mod = (v: number) => ((v % WRAP) + WRAP) % WRAP;
const layout = { video: VIDEO_PID, audio: AUDIO_PID, pcr: VIDEO_PID };

/** Repairs every segment of a stream as the proxy does (each sees what follows it); counts the segments read. */
async function repairAll(segs: Buffer[]) {
  let skew: number | undefined;
  let reads = 0;
  const out: Buffer[] = [];
  for (let n = 0; n < segs.length; n++) {
    const r = await fixSegment(segs[n], { skew, count: segs.length - 1 - n, read: async (i) => (reads++, segs[n + i]) });
    skew ??= r!.skew;
    out.push(r!.data);
  }
  return { out, reads, skew };
}

/** Audio packets' continuity counters across segments. */
const audioCc = (segs: Buffer[]) => segs.flatMap((s) => audioPackets(s, layout).map((p) => p[3] & 0x0f));

/** Every repaired segment: same pictures, DTS and PCR moved by the lag, the audio of its own time range, in decode order. */
function expectRepaired(stream: ReturnType<typeof laggingStream>, out: Buffer[], lag: number) {
  out.forEach((data, j) => {
    const orig = pesTimes(stream.segments[j], VIDEO_PID);
    const video = pesTimes(data, VIDEO_PID);
    expect(video.map((v) => v.pts)).toEqual(orig.map((v) => v.pts));
    expect(video.map((v) => v.dts)).toEqual(orig.map((v) => mod(v.dts + lag)));
    expect(video.every((v) => mod(v.pts - v.dts) < WRAP / 2)).toBe(true); // DTS ≤ PTS
    expect(pcrs(data)).toEqual(pcrs(stream.segments[j]).map((p) => mod(p + lag)));
    const end = stream.starts[j + 1] ?? Infinity;
    const want = stream.audio.filter((t) => t >= stream.starts[j] && t < end).map(mod);
    expect(pesTimes(data, AUDIO_PID).map((a) => a.pts)).toEqual(want);
    // Each audio frame sits before the first picture decoded at or after it.
    let lastDts = -Infinity;
    for (let at = 0; at + 188 <= data.length; at += 188) {
      const p = data.subarray(at, at + 188);
      const pid = ((p[1] & 0x1f) << 8) | p[2];
      if (!(p[1] & 0x40) || (pid !== VIDEO_PID && pid !== AUDIO_PID)) continue;
      const [t] = pesTimes(p, pid);
      if (pid === VIDEO_PID) lastDts = t.dts;
      else expect(mod(t.pts - lastDts)).toBeLessThan(WRAP / 2); // after the previous picture's decode time
    }
  });
}

describe('reading MPEG-TS', () => {
  test('the video, audio and PCR PIDs come from the PAT and PMT', () => {
    expect(tsLayout(segment([{ video: S, dts: 0 }]))).toEqual(layout);
    expect(tsLayout(segment([{ video: S, dts: 0 }], { psi: false }))).toBeNull(); // no PAT/PMT
    expect(tsLayout(segment([], { audio: false }))).toBeNull(); // no audio stream
    expect(tsLayout(Buffer.from('#EXTM3U not a segment'))).toBeNull();
    expect(tsLayout(Buffer.alloc(376, 0x20))).toBeNull();
    // Packets before the PAT (a PCR, the end of an earlier frame) are passed over.
    const cont = audioPackets(segment([{ audio: S, parts: 2 }]), layout)[1];
    expect(tsLayout(Buffer.concat([pcrPacket(VIDEO_PID, S), cont, segment([])]))).toEqual(layout);
  });

  test('video timing: the earliest picture and the smallest lag (pictures without DTS lag 0)', () => {
    const seg = segment([{ video: 13 * S, dts: 10 * S }, { video: 11 * S, dts: 11 * S - 1 }, { untimed: 0 }, { audio: 2 * S }]);
    expect(videoTiming(seg, layout)).toEqual({ skew: 1, start: 11 * S });
    expect(videoTiming(segment([{ video: 13 * S }, { video: 14 * S, dts: 4 * S }]), layout)).toEqual({ skew: 0, start: 13 * S });
    expect(videoTiming(segment([{ audio: 2 * S }]), layout)).toBeNull();
  });

  test('audio units: a header and the packets after it; packets before the first header are dropped', () => {
    const packets = audioPackets(segment([{ audio: S, parts: 3 }, { audio: 2 * S }]), layout);
    expect(packets).toHaveLength(4);
    expect(audioUnits(packets.slice(1)).map((u) => [u.pts, u.packets.length])).toEqual([[2 * S, 1]]);
    expect(audioUnits(packets).map((u) => [u.pts, u.packets.length])).toEqual([
      [S, 3],
      [2 * S, 1],
    ]);
  });
});

describe('repairSegment', () => {
  test('pictures without DTS and PES without timestamps are kept; with no end, audio from the start on; audio after the last picture ends the segment', () => {
    const seg = Buffer.concat([segment([{ video: 20 * S, dts: 10 * S, pcr: 9 * S }, { video: 21 * S }]), pcrPacket(VIDEO_PID, 9.5 * S), segment([{ untimed: 0 }], { psi: false })]);
    const units = audioUnits(audioPackets(segment([{ audio: 19 * S }, { audio: 20 * S }, { audio: 25 * S }, { audio: 40 * S }]), layout));
    const out = repairSegment(seg, layout, 10 * S, units, 20 * S, null);
    expect(pesTimes(out, VIDEO_PID).slice(0, 2).map((v) => [v.pts / S, v.dts / S])).toEqual([
      [20, 20],
      [21, 21],
    ]);
    expect(out.includes(seg.subarray(-188))).toBe(true); // the PES without timestamps, unchanged
    expect(pesTimes(out, AUDIO_PID).map((a) => a.pts / S)).toEqual([20, 25, 40]);
    expect(pcrs(out)).toEqual([19 * S, 19.5 * S]);
  });
});

describe('fixSegment', () => {
  test('a stream whose video lags: each segment gets the audio of its own time range, about three segments read each', async () => {
    const lag = 15 * S; // 2.5 segments of 6 s
    const stream = laggingStream({ count: 10, per: 6, lag });
    // As packaged, the audio for a moment is two to three segments after its picture; the first segments have none.
    expect(pesTimes(stream.segments[0], AUDIO_PID)).toEqual([]);
    const { out, reads, skew } = await repairAll(stream.segments);
    expect(skew).toBe(lag);
    expectRepaired(stream, out, lag);
    expect(reads).toBeLessThanOrEqual(3 * stream.segments.length);
    // Audio packets keep running continuity counters across the repaired segments.
    const cc = audioCc(out);
    expect(cc.every((c, i) => i === 0 || c === (cc[i - 1] + 1) % 16)).toBe(true);
    // The last segment also gets the audio the packager left after its last picture.
    expect(pesTimes(out.at(-1)!, AUDIO_PID).at(-1)!.pts).toBe(stream.audio.at(-1));
  });

  test('lags that are not a whole number of segments (the first guess too far or too near), small or large', async () => {
    for (const segments of [0.4, 1, 3.4, 3.6, 7]) {
      const lag = Math.round(segments * 6 * S);
      const stream = laggingStream({ count: 12, per: 6, lag });
      expectRepaired(stream, (await repairAll(stream.segments)).out, lag);
    }
  });

  test('sound starting after the picture: segments without audio are read past in both directions', async () => {
    const stream = laggingStream({ count: 8, per: 6, lag: 12 * S, audioFrom: 10 * S + 12 * S + 20 * S });
    const { out } = await repairAll(stream.segments);
    expectRepaired(stream, out, 12 * S);
    expect(pesTimes(out[0], AUDIO_PID)).toEqual([]);
  });

  test('timestamps wrapping past 2^33', async () => {
    const lag = 15 * S;
    const stream = laggingStream({ count: 8, per: 6, lag, start: WRAP - 40 * S });
    expectRepaired(stream, (await repairAll(stream.segments)).out, lag);
  });

  test('the stream keeps the lag of its first repair (DTS in order), never more than the segment has', async () => {
    const stream = laggingStream({ count: 3, per: 3, lag: 10 * S });
    const read = async (i: number) => stream.segments[i];
    expect((await fixSegment(stream.segments[0], { skew: 9 * S, count: 2, read }))!.skew).toBe(9 * S);
    expect((await fixSegment(stream.segments[0], { skew: 11 * S, count: 2, read }))!.skew).toBe(10 * S);
  });

  test('no repair: no lag, not MPEG-TS, or a following segment without pictures', async () => {
    const plain = laggingStream({ count: 2, per: 3, lag: 0 });
    const read = async () => plain.segments[1];
    expect(await fixSegment(plain.segments[0], { count: 1, read })).toBeNull();
    expect(SKEW_MIN).toBe(2 * S);
    expect(await fixSegment(laggingStream({ count: 2, per: 3, lag: 2 * S - 1 }).segments[0], { count: 1, read })).toBeNull();
    expect(await fixSegment(Buffer.from('SEG1'), { count: 1, read })).toBeNull();
    const lagging = laggingStream({ count: 2, per: 3, lag: 10 * S });
    expect(await fixSegment(lagging.segments[0], { count: 1, read: async () => segment([{ audio: 5 * S }]) })).toBeNull();
  });

  test('a segment that cannot be read fails the repair (the one read ahead too)', async () => {
    const stream = laggingStream({ count: 6, per: 3, lag: 6 * S });
    const read = (i: number) => (i === 1 ? Promise.resolve(stream.segments[1]) : Promise.reject(new Error('Upstream error: gone')));
    await expect(fixSegment(stream.segments[0], { count: 5, read })).rejects.toThrow('Upstream error: gone');
  });
});
