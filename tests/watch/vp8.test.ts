/**
 * VP8 al mirar (RFC 7741): descriptor de payload, armado del cuadro, keyframe, el depacketizer común con el formato
 * VP8 (cuadros partidos, desorden, pérdida y reenvío) y la tabla de payload types → códec.
 */
import { describe, expect, test } from "bun:test";
import { Codec, DAVESession, DAVE_PROTOCOL_VERSION, MediaType, ProposalsOperationType } from "@snazzah/davey";

import { FRAME_FORMATS, codecOfPt, isKeyframe, isSupportedCodec } from "../../src/watch/codec";
import { H264Depacketizer, parseRtp, type RtpPacket } from "../../src/watch/h264";
import { assembleVp8Frame, isVp8Keyframe, parseVp8Descriptor } from "../../src/watch/vp8";
import { APPENDING_PROPOSALS, CHANNEL_ID, EXTERNAL_SENDER, MY_USER_ID } from "../fixtures/davey/vectors";

function rtp(opts: { seq: number; ts: number; marker?: boolean; payload: Uint8Array }): RtpPacket {
  const buf = new Uint8Array(12 + opts.payload.length);
  buf[0] = 0x80;
  buf[1] = (opts.marker ? 0x80 : 0) | 105;
  const v = new DataView(buf.buffer);
  v.setUint16(2, opts.seq & 0xffff);
  v.setUint32(4, opts.ts);
  v.setUint32(8, 1001);
  buf.set(opts.payload, 12);
  return parseRtp(buf)!;
}

/** Keyframe VP8 (encabezado de 3 bytes con P=0, código de inicio 9d 01 2a, 640x360) y un cuadro delta (P=1). */
const KEY = new Uint8Array([0x50, 0x2a, 0x00, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0x68, 0x01, ...new Array(40).fill(7)]);
const DELTA = new Uint8Array([0x31, 0x02, 0x00, ...new Array(20).fill(9)]);

/**
 * Descriptor como el de libwebrtc: X=1, S, PID 0, I=1 con PictureID de 15 bits (M=1), L=1 (TL0PICIDX), T=1 (TID).
 * `minimal` = solo el primer byte (sin extensiones).
 */
const desc = (start: boolean, pictureId: number, minimal = false): number[] =>
  minimal ? [start ? 0x10 : 0] : [0x80 | (start ? 0x10 : 0), 0xe0, 0x80 | (pictureId >> 8), pictureId & 0xff, 3, 0x40];

/** Un cuadro partido en `n` paquetes RTP desde `seq` (marker en el último). */
function packets(frame: Uint8Array, seq: number, ts: number, pictureId: number, n: number): RtpPacket[] {
  const size = Math.ceil(frame.length / n);
  return Array.from({ length: n }, (_, i) =>
    rtp({ seq: seq + i, ts, marker: i === n - 1, payload: new Uint8Array([...desc(i === 0, pictureId), ...frame.subarray(i * size, (i + 1) * size)]) }),
  );
}

describe("VP8 payload descriptor (RFC 7741 §4.2)", () => {
  test("minimal one-byte descriptor: S and PID, no PictureID", () => {
    expect(parseVp8Descriptor(new Uint8Array([0x10, 0x50]))).toEqual({ partitionStart: true, pid: 0, pictureId: null, size: 1 });
    expect(parseVp8Descriptor(new Uint8Array([0x03, 0x50]))).toEqual({ partitionStart: false, pid: 3, pictureId: null, size: 1 });
  });

  test("7-bit and 15-bit PictureID, TL0PICIDX and TID/KEYIDX bytes are skipped", () => {
    expect(parseVp8Descriptor(new Uint8Array([0x90, 0x80, 0x45, 0xaa]))).toMatchObject({ partitionStart: true, pictureId: 0x45, size: 3 });
    expect(parseVp8Descriptor(new Uint8Array([0x90, 0x80, 0x81, 0x23, 0xaa]))).toMatchObject({ pictureId: 0x0123, size: 4 });
    expect(parseVp8Descriptor(new Uint8Array(desc(true, 0x1234)))).toMatchObject({ pictureId: 0x1234, size: 6 });
    expect(parseVp8Descriptor(new Uint8Array([0x80, 0x10, 0x55, 0xaa]))).toMatchObject({ pictureId: null, size: 3 }); // solo K
  });

  test("a truncated descriptor is null", () => {
    expect(parseVp8Descriptor(new Uint8Array([]))).toBeNull();
    expect(parseVp8Descriptor(new Uint8Array([0x90]))).toBeNull();
    expect(parseVp8Descriptor(new Uint8Array([0x90, 0x80, 0x81]))).toBeNull();
    expect(parseVp8Descriptor(new Uint8Array([0x90, 0xe0, 0x81, 0x23, 3]))).toBeNull(); // falta el byte de TID
  });
});

describe("assembling and recognizing VP8 frames", () => {
  test("strips each descriptor and joins the pieces in order; minimal and extended descriptors mix", () => {
    const parts = [new Uint8Array([...desc(true, 9), ...KEY.subarray(0, 20)]), new Uint8Array([...desc(false, 9, true), ...KEY.subarray(20)])];
    expect([...assembleVp8Frame(parts)!]).toEqual([...KEY]);
    expect(isVp8Keyframe(assembleVp8Frame(parts)!)).toBe(true);
  });

  test("null without the frame start (S=1, PID 0), with a broken descriptor, mixed PictureIDs or nothing", () => {
    expect(assembleVp8Frame([new Uint8Array([...desc(false, 9), ...DELTA])])).toBeNull();
    expect(assembleVp8Frame([new Uint8Array([0x11, ...DELTA])])).toBeNull(); // S=1 pero partición 1
    expect(assembleVp8Frame([new Uint8Array([...desc(true, 9), ...DELTA]), new Uint8Array([0x90])])).toBeNull();
    expect(assembleVp8Frame([new Uint8Array([...desc(true, 9), 1, 2]), new Uint8Array([...desc(false, 10), 3])])).toBeNull();
    expect(assembleVp8Frame([])).toBeNull();
    expect(assembleVp8Frame([new Uint8Array(desc(true, 9))])).toBeNull(); // solo descriptor
  });

  test("keyframe = P bit 0 plus the 9d 01 2a start code; delta frames and short data are not", () => {
    expect(isVp8Keyframe(KEY)).toBe(true);
    expect(isVp8Keyframe(DELTA)).toBe(false);
    expect(isVp8Keyframe(new Uint8Array([0x50, 0x2a, 0x00, 0, 0, 0, 0]))).toBe(false); // P=0 sin código de inicio
    expect(isVp8Keyframe(KEY.subarray(0, 5))).toBe(false);
    expect(isKeyframe("VP8", KEY)).toBe(true);
    expect(isKeyframe("H264", KEY)).toBe(false);
  });

  test("DAVE leaves the VP8 header in the clear (10 bytes of a keyframe, 1 of a delta), so the keyframe is seen while encrypted", () => {
    const dave = new DAVESession(DAVE_PROTOCOL_VERSION, MY_USER_ID, CHANNEL_ID);
    dave.setExternalSender(EXTERNAL_SENDER);
    dave.getSerializedKeyPackage();
    const { commit } = dave.processProposals(ProposalsOperationType.APPEND, APPENDING_PROPOSALS);
    dave.processCommit(commit!);
    const key = dave.encrypt(MediaType.VIDEO, Codec.VP8, Buffer.from(KEY));
    const delta = dave.encrypt(MediaType.VIDEO, Codec.VP8, Buffer.from(DELTA));
    expect([...key.subarray(0, 10)]).toEqual([...KEY.subarray(0, 10)]);
    expect(key.readUInt16BE(key.length - 2)).toBe(0xfafa); // marca DAVE: el visor lo descifra entero
    expect(delta[0]).toBe(DELTA[0]);
    expect(isVp8Keyframe(key)).toBe(true);
    expect(isVp8Keyframe(delta)).toBe(false);
  });
});

describe("the depacketizer with the VP8 format", () => {
  const vp8 = (onLoss = () => {}, waitMs = 0, now?: () => number) => new H264Depacketizer(onLoss, waitMs, now, FRAME_FORMATS.VP8);

  test("waits for the first keyframe, then emits frames split over several packets (reordered too)", () => {
    let losses = 0;
    const d = vp8(() => losses++);
    expect(d.push(packets(DELTA, 1, 0, 1, 1)[0]!)).toEqual([]); // delta antes de un keyframe: se descarta
    const kf = packets(KEY, 2, 3000, 2, 4);
    expect(d.push(kf[0]!)).toEqual([]);
    expect(d.push(kf[2]!)).toEqual([]);
    expect(d.push(kf[3]!)).toEqual([]); // marker, pero falta el 2.º
    const out = d.push(kf[1]!);
    expect(out.map((f) => [...f])).toEqual([[...KEY]]);
    const next = packets(DELTA, 6, 6000, 3, 2);
    expect(d.push(next[1]!)).toEqual([]);
    expect(d.push(next[0]!).map((f) => [...f])).toEqual([[...DELTA]]);
    expect(d.keyframes).toBe(1);
    expect(losses).toBe(0);
  });

  test("a lost packet drops the frame and asks for a keyframe; deltas wait until the next keyframe", () => {
    let losses = 0;
    const d = vp8(() => losses++);
    for (const p of packets(KEY, 10, 0, 1, 3)) d.push(p);
    const lossy = packets(DELTA, 13, 3000, 2, 3);
    d.push(lossy[0]!);
    d.push(lossy[2]!); // falta el del medio
    expect(d.push(packets(DELTA, 16, 6000, 3, 1)[0]!)).toEqual([]); // el siguiente completo: se tira el incompleto
    expect(d.dropped).toBe(1);
    expect(losses).toBe(1);
    expect(d.push(packets(DELTA, 17, 9000, 4, 1)[0]!)).toEqual([]); // sigue esperando el keyframe
    const out: Uint8Array[] = [];
    for (const p of packets(KEY, 18, 12000, 5, 2)) out.push(...d.push(p));
    expect(out.map((f) => [...f])).toEqual([[...KEY]]);
  });

  test("a frame that lost its first packet can't be assembled: dropped, not handed out broken", () => {
    const d = vp8();
    for (const p of packets(KEY, 1, 0, 1, 2)) d.push(p);
    const lossy = packets(DELTA, 3, 3000, 2, 3);
    d.push(lossy[1]!);
    d.push(lossy[2]!);
    const out = packets(KEY, 6, 6000, 3, 1).flatMap((p) => d.push(p));
    expect(out.map((f) => [...f])).toEqual([[...KEY]]);
    expect(d.dropped).toBe(1);
    expect(d.lost).toMatchObject({ n: 1, had: 2, miss: 1, s: 1 });
  });

  test("with waitMs the frame waits for its resend (NACK/RTX) and completes", () => {
    let t = 0;
    const d = vp8(() => {}, 400, () => t);
    for (const p of packets(KEY, 1, 0, 1, 2)) d.push(p);
    const lossy = packets(DELTA, 3, 3000, 2, 3);
    d.push(lossy[0]!);
    d.push(lossy[2]!);
    expect(d.push(packets(DELTA, 6, 6000, 3, 1)[0]!)).toEqual([]);
    t += 100;
    expect(d.tick()).toEqual([]);
    expect(d.push(lossy[1]!, true)).toHaveLength(2);
    expect(d.recovered).toBe(1);
    expect(d.dropped).toBe(0);
  });

  test("sequence numbers wrap around 65535 inside a frame", () => {
    const d = vp8();
    const out = packets(KEY, 65534, 0, 0x7fff, 4).flatMap((p) => d.push(p));
    expect(out.map((f) => [...f])).toEqual([[...KEY]]);
  });
});

test("payload type → codec: H264 101 and VP8 105 are watchable; H265/VP9/AV1 (and their RTX) are known but not; RTX of H264/VP8 is not a codec", () => {
  expect([101, 103, 104, 105, 107, 108, 109, 110].map(codecOfPt)).toEqual(["H264", "H265", "H265", "VP8", "VP9", "VP9", "AV1", "AV1"]);
  expect(codecOfPt(102)).toBeNull();
  expect(codecOfPt(106)).toBeNull();
  expect(codecOfPt(120)).toBeNull(); // opus
  expect(["H264", "VP8", "VP9", "AV1", "H265"].map(isSupportedCodec)).toEqual([true, true, false, false, false]);
});
