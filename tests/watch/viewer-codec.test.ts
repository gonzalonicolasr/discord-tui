/**
 * El visor decide H264 o VP8 por los bytes del payload (el PT y el op 4 son pistas: en el log de Gon decían 105 y
 * H264), y avisa los que no puede ver. Con una librería falsa (StreamConnection, PeerConnection y Track de mentira):
 * sin red. Con ffmpeg, además, video real empaquetado acá y decodificado.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { spawnClean } from "../../src/proc/spawn";
import { sniffVideoCodec, type VideoCodec } from "../../src/watch/codec";
import { createVideoDecoder } from "../../src/watch/decode";
import { splitAnnexB } from "../../src/watch/h264";
import { CODEC_CONFIRM_PACKETS, CODEC_FALLBACK_PACKETS, createViewerConnection, viewerRemoteSdp, type ViewerConnection, type ViewerLib } from "../../src/watch/viewer";

const GUILD = "111111111111111111";
const CHANNEL = "222222222222222222";
const STREAMER = "333333333333333333";
const ME = "555555555555555555";
const SERVER_SDP = "c=IN IP4 1.2.3.4\na=rtcp:5000\na=ice-ufrag:u\na=ice-pwd:p\na=fingerprint:sha-256 AA\na=candidate:1 1 UDP 1 1.2.3.4 5000 typ host";

function fakeLib() {
  const rec = {
    videoCodecs: [] as string[],
    ops: [] as Array<{ op: number; d: any }>,
    remote: [] as string[],
    keyframeRequests: 0,
    onVideo: null as ((m: Buffer) => void) | null,
    conn: null as any,
  };
  class Track {
    constructor(private readonly video: boolean) {}
    onMessage(cb: (m: Buffer) => void) {
      if (this.video) rec.onVideo = cb;
    }
    setMediaHandler() {}
    isOpen() {
      return true;
    }
    requestKeyframe() {
      rec.keyframeRequests++;
      return true;
    }
    sendMessageBinary() {
      return true;
    }
  }
  class PeerConnection {
    private ld: ((sdp: string) => void) | null = null;
    addTrack(def: { video: boolean }) {
      return new Track(def.video);
    }
    onLocalDescription(cb: (sdp: string) => void) {
      this.ld = cb;
    }
    setLocalDescription() {
      this.ld?.("v=0");
    }
    setRemoteDescription(sdp: string) {
      rec.remote.push(sdp);
    }
    close() {}
    state() {
      return "connected";
    }
  }
  class Video {
    video = true;
    addH264Codec(pt: number) {
      rec.videoCodecs.push(`H264:${pt}`);
    }
    addVP8Codec(pt: number) {
      rec.videoCodecs.push(`VP8:${pt}`);
    }
    addRTXCodec(pt: number, apt: number) {
      rec.videoCodecs.push(`rtx:${pt}>${apt}`);
    }
  }
  class Audio {
    video = false;
    addOpusCodec() {}
  }
  class StreamConnection {
    daveReady = false;
    daveSession = null;
    ws = null;
    private ack: (() => void) | null = null;
    constructor() {
      rec.conn = this;
    }
    setSession() {}
    setTokens() {}
    stop() {}
    initDave() {}
    setupEvents() {}
    sendOpcode(op: number, d: any) {
      rec.ops.push({ op, d });
    }
    once(_ev: string, fn: () => void) {
      this.ack = fn;
    }
    emit(ev: string) {
      if (ev === "select_protocol_ack") this.ack?.();
    }
  }
  const lib = { StreamConnection, nodeDataChannel: { PeerConnection, Audio, Video, RtcpReceivingSession: class {} }, davey: { MediaType: { VIDEO: 1 } } } as unknown as ViewerLib;
  return { lib, rec };
}

function rtp(pt: number, seq: number, ts: number, marker: boolean, payload: number[]): Buffer {
  const b = Buffer.alloc(12 + payload.length);
  b[0] = 0x80;
  b[1] = (marker ? 0x80 : 0) | pt;
  b.writeUInt16BE(seq & 0xffff, 2);
  b.writeUInt32BE(ts, 4);
  b.writeUInt32BE(1001, 8);
  Buffer.from(payload).copy(b, 12);
  return b;
}
const VP8_KEY = [0x50, 0x2a, 0x00, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0x68, 0x01, 7, 7, 7];
const VP8_DELTA = [0x31, 0x02, 0x00, 9, 9];
const H264_IDR = [0x65, 1, 2, 3];
const H264_P = [0x41, 4, 5];
const hasFfmpeg = Bun.which("ffmpeg") !== null;
const hasVpx = hasFfmpeg && Bun.spawnSync(["ffmpeg", "-hide_banner", "-encoders"]).stdout.toString().includes("libvpx");

/** Descriptor VP8 como el de libwebrtc (X=1, I con PictureID de 15 bits). */
const vp8 = (start: boolean, pictureId: number, data: number[]): number[] => [0x80 | (start ? 0x10 : 0), 0x80, 0x80 | (pictureId >> 8), pictureId & 0xff, ...data];

/** Un cuadro por paquete: `frames` cuadros de un códec desde `seq`, el primero keyframe. */
function stream(send: (m: Buffer) => void, pt: number, kind: VideoCodec, seq: number, frames: number): number {
  for (let i = 0; i < frames; i++) {
    const payload = kind === "H264" ? (i === 0 ? H264_IDR : H264_P) : vp8(true, seq + i, i === 0 ? VP8_KEY : VP8_DELTA);
    send(rtp(pt, seq + i, (seq + i) * 3000, true, payload));
  }
  return seq + frames;
}

let viewer: ViewerConnection | null = null;
afterEach(() => viewer?.stop());

/** Visor con la librería falsa, ya con el op 1 mandado y el op 4 (`videoCodec`) contestado. */
async function connected(videoCodec = "H264") {
  const { lib, rec } = fakeLib();
  const frames: Array<{ frame: number[]; codec: VideoCodec | undefined }> = [];
  const unsupported: string[] = [];
  viewer = createViewerConnection(
    lib,
    { guildId: GUILD, channelId: CHANNEL, meId: ME, streamerId: STREAMER, sessionId: "s", rtcServerId: "r", streamKey: "k", endpoint: "e", token: "t" },
    { onFrame: (frame, codec) => frames.push({ frame: [...frame], codec }), onClose: () => {}, onUnsupportedCodec: (c) => unsupported.push(c) },
  );
  const ready = rec.conn.setProtocols();
  await rec.conn.handleProtocolAck({ sdp: SERVER_SDP, dave_protocol_version: 0, video_codec: videoCodec, audio_codec: "opus" });
  await ready;
  const send = (m: Buffer) => rec.onVideo!(m);
  return { rec, frames, unsupported, send, v: viewer };
}

describe("the codec offer", () => {
  test("the local video track and the op 1 offer VP8 (105, RTX 106) after H264 (101, RTX 102)", async () => {
    const { rec } = await connected();
    expect(rec.videoCodecs).toEqual(["H264:101", "rtx:102>101", "VP8:105", "rtx:106>105"]);
    const op1 = rec.ops.find((o) => o.op === 1)!.d;
    expect(op1.codecs.filter((c: any) => c.type === "video")).toEqual([
      { name: "H264", type: "video", priority: 1000, payload_type: 101, rtx_payload_type: 102, encode: false, decode: true },
      { name: "VP8", type: "video", priority: 2000, payload_type: 105, rtx_payload_type: 106, encode: false, decode: true },
    ]);
  });

  test("the remote SDP declares VP8 and its RTX (apt=105) with NACK/PLI/FIR, so libdatachannel unwraps PT 106", async () => {
    const { rec } = await connected();
    const sdp = rec.remote[0]!;
    expect(sdp).toContain("m=video 5000 UDP/TLS/RTP/SAVPF 101 102 105 106");
    for (const line of ["a=rtpmap:105 VP8/90000", "a=rtpmap:106 rtx/90000", "a=fmtp:106 apt=105", "a=rtcp-fb:105 nack pli", "a=rtcp-fb:105 ccm fir"]) expect(sdp).toContain(line);
    expect(sdp).toBe(viewerRemoteSdp({ ip: "c=IN IP4 1.2.3.4", port: "5000", ufrag: "a=ice-ufrag:u", pwd: "a=ice-pwd:p", fingerprint: "a=fingerprint:sha-256 AA", candidate: "a=candidate:1 1 UDP 1 1.2.3.4 5000 typ host" }, { audio: null, video: null, rtx: null }));
  });

  test("op 4: VP8 is fine; VP9/AV1/H265 are told right away", async () => {
    expect((await connected("VP8")).unsupported).toEqual([]);
    viewer!.stop();
    expect((await connected("AV1")).unsupported).toEqual(["AV1"]);
  });
});

describe("picking the codec by the payload bytes", () => {
  test("sniffing: VP8 from libwebrtc has X=1 (F bit of H264 always 0); H264 single NAL, STAP-A and FU-A; the rest is unknown", () => {
    expect(sniffVideoCodec(new Uint8Array(vp8(true, 5, VP8_KEY)))).toBe("VP8");
    expect(sniffVideoCodec(new Uint8Array([0x80, 0x80, 0x05, 1]))).toBe("VP8"); // continuación
    expect(sniffVideoCodec(new Uint8Array(H264_IDR))).toBe("H264");
    expect(sniffVideoCodec(new Uint8Array([0x78, 0, 2, 0x67, 0x42]))).toBe("H264"); // STAP-A
    expect(sniffVideoCodec(new Uint8Array([0x7c, 0x85, 1]))).toBe("H264"); // FU-A
    expect(sniffVideoCodec(new Uint8Array([0x10, ...VP8_KEY]))).toBeNull(); // VP8 con descriptor mínimo: no se sabe
    expect(sniffVideoCodec(new Uint8Array([0x00, 1, 2]))).toBeNull();
    expect(sniffVideoCodec(new Uint8Array([0x90]))).toBeNull(); // descriptor cortado
    expect(sniffVideoCodec(new Uint8Array([]))).toBeNull();
  });

  test("H264 with PT 105 and op 4 = H264 comes out as H264 (the PT is only a hint), and watch.diag counts its NALs", async () => {
    const { send, frames, v, unsupported } = await connected("H264");
    stream(send, 105, "H264", 10, 4);
    expect(frames.map((f) => f.codec)).toEqual(["H264", "H264", "H264", "H264"]);
    expect(frames[0]!.frame).toEqual([0, 0, 0, 1, ...H264_IDR]); // los primeros paquetes, guardados mientras se decidía
    const d = v.diag!() as Record<string, any>;
    expect(d).toMatchObject({ codec: "H264", pt: "105:4", idr: 1 });
    expect(d.rx).toMatchObject({ nal: "1:3,5:1", fbit: 0 });
    await Bun.sleep(5);
    expect(unsupported).toEqual([]);
  });

  test("VP8 with PT 105 and op 4 = H264 (Gon's log of 2026-12-14) comes out as VP8, and watch.diag shows the F bit set", async () => {
    const { send, frames, v } = await connected("H264");
    send(rtp(105, 10, 3000, false, vp8(true, 1, VP8_KEY.slice(0, 6))));
    send(rtp(105, 11, 3000, true, [0x80, 0x80, 0x80, 1, ...VP8_KEY.slice(6)]));
    send(rtp(105, 12, 6000, true, vp8(true, 2, VP8_DELTA)));
    expect(frames).toEqual([
      { frame: VP8_KEY, codec: "VP8" },
      { frame: VP8_DELTA, codec: "VP8" },
    ]);
    const d = v.diag!() as Record<string, any>;
    expect(d).toMatchObject({ codec: "VP8", rtpVideo: 3, idr: 1, pt: "105:3" });
    expect(d.rx).toMatchObject({ fbit: 3, nal: "" });
  });

  test("VP8 PT 101 is VP8 too, and H264 with PT 101 stays H264", async () => {
    const a = await connected();
    stream(a.send, 101, "VP8", 1, 3);
    expect(a.frames.map((f) => f.codec)).toEqual(["VP8", "VP8", "VP8"]);
    a.v.stop();
    const b = await connected();
    stream(b.send, 101, "H264", 1, 3);
    expect(b.frames.map((f) => f.codec)).toEqual(["H264", "H264", "H264"]);
  });

  test("bytes that say nothing (VP8 with a minimal descriptor): after CODEC_FALLBACK_PACKETS it follows the PT", async () => {
    const { send, frames } = await connected("H264");
    send(rtp(105, 1, 3000, true, [0x10, ...VP8_KEY]));
    for (let i = 2; i <= CODEC_FALLBACK_PACKETS; i++) send(rtp(105, i, i * 3000, true, [0x10, ...VP8_DELTA]));
    expect(frames.map((f) => f.codec)).toEqual(new Array(CODEC_FALLBACK_PACKETS).fill("VP8"));
  });

  test("a codec switch mid-stream needs CODEC_CONFIRM_PACKETS newer packets; then the new one runs from its keyframe and a keyframe is asked for", async () => {
    const { send, frames, rec, v } = await connected();
    let seq = stream(send, 101, "H264", 1, 3);
    const before = rec.keyframeRequests;
    send(rtp(105, seq, seq * 3000, true, vp8(true, 1, VP8_DELTA))); // uno suelto de otro códec: todavía nada
    send(rtp(101, seq + 1, (seq + 1) * 3000, true, H264_P));
    expect(v.diag!().codec).toBe("H264");
    expect(rec.keyframeRequests).toBe(before);
    seq = stream(send, 105, "VP8", seq + 2, 3);
    expect(frames.map((f) => f.codec)).toEqual(["H264", "H264", "H264", "VP8", "VP8", "VP8"]);
    expect(frames[3]!.frame).toEqual(VP8_KEY);
    expect(rec.keyframeRequests).toBeGreaterThan(before);
    expect(v.diag!().codec).toBe("VP8");
  });

  test("old packets of the previous codec (resends of a NACK) after switching don't switch back", async () => {
    const { send, frames, v } = await connected();
    stream(send, 101, "H264", 1, 3); // seq 1-3
    const seq = stream(send, 105, "VP8", 4, 3); // seq 4-6: pasa a VP8
    for (const old of [2, 3, 1, 2]) send(rtp(101, old, old * 3000, true, H264_P)); // reenvíos viejos de H264
    stream(send, 105, "VP8", seq, 1);
    expect(v.diag!().codec).toBe("VP8");
    expect(frames.map((f) => f.codec)).toEqual(["H264", "H264", "H264", "VP8", "VP8", "VP8", "VP8"]);
  });

  test("VP9/AV1/H265 by payload type (107/109/103): told once instead of waiting for video forever", async () => {
    for (const [pt, name] of [[107, "VP9"], [109, "AV1"], [103, "H265"]] as const) {
      const { send, frames, unsupported, v } = await connected("H264");
      for (let i = 0; i < 5; i++) send(rtp(pt, i, i * 3000, true, [0x10, 1, 2, 3]));
      await Bun.sleep(5); // el aviso sale fuera del callback de libdatachannel
      expect(unsupported).toEqual([name]);
      expect(frames).toEqual([]);
      expect(v.diag!().codec).toBe(name);
      v.stop();
    }
  });

  test("an unsupported codec in the middle of a stream we were showing is told too (one stray packet is not)", async () => {
    const { send, unsupported } = await connected();
    let seq = stream(send, 105, "VP8", 1, 3);
    send(rtp(107, seq++, 0, true, [0x90, 1, 2])); // uno suelto (sondeo, otra capa)
    seq = stream(send, 105, "VP8", seq, 1);
    await Bun.sleep(5);
    expect(unsupported).toEqual([]);
    for (let i = 0; i < CODEC_CONFIRM_PACKETS; i++) send(rtp(107, seq + i, 0, true, [0x90, 1, 2]));
    await Bun.sleep(5);
    expect(unsupported).toEqual(["VP9"]);
  });

  test("RTX payload types of H264/VP8 that arrive raw, and audio, are not video", async () => {
    const { send, frames, v } = await connected();
    send(rtp(106, 1, 3000, true, [0, 1, 0x10, ...VP8_KEY]));
    send(rtp(102, 2, 3000, true, [0, 1, ...H264_IDR]));
    send(rtp(120, 3, 3000, true, [1, 2, 3]));
    expect(frames).toEqual([]);
    expect(v.diag!()).toMatchObject({ codec: "-", rtpVideo: 0, pt: "102:1,106:1,120:1" });
  });
});

describe("real video through PT 105, decoded", () => {
  /** Rojo puro 320x240 en H264 (access units por AUD) o VP8 (IVF). */
  async function encode(kind: VideoCodec): Promise<Uint8Array[]> {
    const codec = kind === "H264"
      ? ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-bf", "0", "-pix_fmt", "yuv420p", "-x264-params", "aud=1", "-f", "h264"]
      : ["-c:v", "libvpx", "-deadline", "realtime", "-f", "ivf"];
    const ff = spawnClean(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:size=320x240:rate=30", "-frames:v", "6", ...codec, "pipe:1"], { stdout: "pipe" });
    const data = Buffer.from(await new Response(ff.stdout as ReadableStream).arrayBuffer());
    const out: Uint8Array[] = [];
    if (kind === "VP8") {
      for (let o = 32; o + 12 <= data.length; o += 12 + data.readUInt32LE(o)) out.push(data.subarray(o + 12, o + 12 + data.readUInt32LE(o)));
      return out;
    }
    let cur: Uint8Array[] = [];
    for (const nal of splitAnnexB(data)) {
      if ((nal[0]! & 0x1f) === 9 && cur.length) out.push(Buffer.concat(cur.flatMap((n) => [new Uint8Array([0, 0, 0, 1]), n])));
      if ((nal[0]! & 0x1f) === 9) cur = [];
      cur.push(nal);
    }
    if (cur.length) out.push(Buffer.concat(cur.flatMap((n) => [new Uint8Array([0, 0, 0, 1]), n])));
    return out;
  }

  /** Payloads RTP de un cuadro: H264 en NAL simples y FU-A (RFC 6184); VP8 con descriptor de libwebrtc. */
  function payloads(kind: VideoCodec, frame: Uint8Array, pictureId: number): number[][] {
    const MAX = 1000;
    const out: number[][] = [];
    if (kind === "VP8") {
      for (let o = 0; o < frame.length; o += MAX) out.push(vp8(o === 0, pictureId, [...frame.subarray(o, o + MAX)]));
      return out;
    }
    for (const nal of splitAnnexB(frame)) {
      if (nal.length <= MAX) {
        out.push([...nal]);
        continue;
      }
      for (let o = 1; o < nal.length; o += MAX) {
        const fuHeader = (o === 1 ? 0x80 : 0) | (o + MAX >= nal.length ? 0x40 : 0) | (nal[0]! & 0x1f);
        out.push([(nal[0]! & 0xe0) | 28, fuHeader, ...nal.subarray(o, o + MAX)]);
      }
    }
    return out;
  }

  for (const kind of ["H264", "VP8"] as const) {
    test.skipIf(kind === "H264" ? !hasFfmpeg : !hasVpx)(`${kind} sent with PT 105 (op 4 = H264) is decoded as ${kind}`, async () => {
      const source = await encode(kind);
      expect(source.length).toBe(6);
      const { send, frames } = await connected("H264");
      let seq = 500;
      source.forEach((frame, i) => {
        const ps = payloads(kind, frame, i);
        ps.forEach((p, j) => send(rtp(105, seq++, i * 3000, j === ps.length - 1, p)));
      });
      expect(frames.map((f) => f.codec)).toEqual(new Array(6).fill(kind));
      const dec = await createVideoDecoder(frames[0]!.codec!, 160, 160);
      let shown: { width: number; height: number; px: number[] } | null = null;
      for (const f of frames) {
        const out = await dec.decode(new Uint8Array(f.frame), true);
        if (out) shown = { width: out.width, height: out.height, px: [...out.rgba.subarray(0, 4)] };
      }
      dec.close();
      expect(shown).toMatchObject({ width: 160, height: 120 });
      expect(shown!.px[0]!).toBeGreaterThan(200);
      expect(shown!.px[1]!).toBeLessThan(60);
    });
  }
});
