/**
 * El visor elige el códec por el payload type del RTP que llega (no por el op 4: el SFU de Discord no transcodifica),
 * y avisa los que no puede ver. Con una librería falsa (StreamConnection, PeerConnection y Track de mentira): sin red.
 */
import { afterEach, describe, expect, test } from "bun:test";

import type { VideoCodec } from "../../src/watch/codec";
import { createViewerConnection, viewerRemoteSdp, type ViewerConnection, type ViewerLib } from "../../src/watch/viewer";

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

describe("picking the codec by payload type", () => {
  test("op 4 says H264 but PT 105 arrives (Gon's log of 2026-12-14): VP8 frames come out tagged VP8, and watch.diag says so", async () => {
    const { send, frames, unsupported, v } = await connected("H264");
    expect(v.diag!().codec).toBe("-");
    send(rtp(105, 10, 3000, false, [0x90, 0x80, 0x05, ...VP8_KEY.slice(0, 6)]));
    send(rtp(105, 11, 3000, true, [0x80, 0x80, 0x05, ...VP8_KEY.slice(6)]));
    send(rtp(105, 12, 6000, true, [0x90, 0x80, 0x06, ...VP8_DELTA]));
    expect(frames).toEqual([
      { frame: VP8_KEY, codec: "VP8" },
      { frame: VP8_DELTA, codec: "VP8" },
    ]);
    const d = v.diag!() as Record<string, any>;
    expect(d).toMatchObject({ codec: "VP8", rtpVideo: 3, idr: 1, pt: "105:3" });
    expect(d.rx.nal).toBe(""); // en VP8 no se cuentan tipos de NAL
    await Bun.sleep(5);
    expect(unsupported).toEqual([]);
  });

  test("H264 (PT 101) keeps working as before, tagged H264", async () => {
    const { send, frames, v } = await connected();
    send(rtp(101, 1, 3000, true, H264_IDR));
    expect(frames).toEqual([{ frame: [0, 0, 0, 1, ...H264_IDR], codec: "H264" }]);
    expect(v.diag!().codec).toBe("H264");
  });

  test("if the streamer switches codec mid-stream, the new one is used from its keyframe and a keyframe is asked for", async () => {
    const { send, frames, rec, v } = await connected();
    send(rtp(101, 1, 3000, true, H264_IDR));
    const before = rec.keyframeRequests;
    send(rtp(105, 2, 6000, true, [0x10, ...VP8_DELTA])); // delta: espera el keyframe
    send(rtp(105, 3, 9000, true, [0x10, ...VP8_KEY]));
    expect(frames.map((f) => f.codec)).toEqual(["H264", "VP8"]);
    expect(frames[1]!.frame).toEqual(VP8_KEY);
    expect(rec.keyframeRequests).toBeGreaterThan(before);
    expect(v.diag!().codec).toBe("VP8");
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

  test("an unsupported PT after video we can show (another layer, a probe) doesn't stop the watch", async () => {
    const { send, unsupported } = await connected();
    send(rtp(105, 1, 3000, true, [0x10, ...VP8_KEY]));
    send(rtp(107, 2, 6000, true, [0x10, 1, 2]));
    await Bun.sleep(5);
    expect(unsupported).toEqual([]);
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
