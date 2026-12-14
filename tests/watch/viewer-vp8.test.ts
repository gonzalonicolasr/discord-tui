/**
 * Ver una transmisión VP8 sin Discord: cuadros VP8 reales (ffmpeg + libvpx) empaquetados acá como los manda libwebrtc
 * (RFC 7741 con PictureID de 15 bits, TL0PICIDX y TID) → servidor de stream falso → NUESTRA conexión de espectador,
 * todo por libdatachannel real (SRTP sobre UDP en 127.0.0.1). Como en el log de Gon del 2026-12-14, el op 4 dice H264
 * pero el RTP llega con PT 105: el visor tiene que elegir VP8 por el PT. El "SFU" tira paquetes de los keyframes y
 * contesta los NACK con RTX (RFC 4588, PT 106, SSRC rtx del op 12) a los 20 ms: prueba que libdatachannel desenvuelve
 * también el RTX de VP8 (al onMessage llega PT 105 con el SSRC del video).
 *
 * El emisor no es el de Go Live (como en viewer.test.ts) porque @dank074/discord-video-stream 7.0.0 no puede mandar
 * VP8 con este node-datachannel: arma `new VP8RtpPacketizer(config)` y el binding pide 2 parámetros.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import { spawnClean } from "../../src/proc/spawn";
import { isKeyframe, type VideoCodec } from "../../src/watch/codec";
import { createVideoDecoder } from "../../src/watch/decode";
import { createViewerConnection, loadViewerLib, type ViewerConnection } from "../../src/watch/viewer";
import { isVp8Keyframe } from "../../src/watch/vp8";
import { startFakeStreamServer, type FakeStreamServer } from "../fakes/fake-stream-server";

const GUILD = "111111111111111111";
const CHANNEL = "222222222222222222";
const STREAMER = "333333333333333333";
const ME = "555555555555555555";
const RTC = "444444444444444445";
const KEY = `guild:${GUILD}:${CHANNEL}:${STREAMER}`;
// El server falso le da 1000 al primero que conecta (acá el que mira) y le declara 1001/1002 en su SDP: así su
// libdatachannel le pasa al test el RTCP (NACK) del que mira sobre ese video.
const VIDEO_SSRC = 1001;
const RTX_SSRC = 1002;
const RTT_MS = 20;
const MAX_PAYLOAD = 1100;
const hasVpx = Bun.which("ffmpeg") !== null && Bun.spawnSync(["ffmpeg", "-hide_banner", "-encoders"]).stdout.toString().includes("libvpx");

/** Cuadros VP8 de libvpx (contenedor IVF: 32 bytes de cabecera y 12 por cuadro). */
async function vp8Frames(): Promise<Uint8Array[]> {
  const ff = spawnClean(
    ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-frames:v", "60",
      "-c:v", "libvpx", "-deadline", "realtime", "-b:v", "3M", "-g", "15", "-keyint_min", "15", "-f", "ivf", "pipe:1"],
    { stdout: "pipe" },
  );
  const ivf = Buffer.from(await new Response(ff.stdout as ReadableStream).arrayBuffer());
  const out: Uint8Array[] = [];
  for (let o = 32; o + 12 <= ivf.length; ) {
    const size = ivf.readUInt32LE(o);
    out.push(ivf.subarray(o + 12, o + 12 + size));
    o += 12 + size;
  }
  return out;
}

/** RTP VP8 como libwebrtc: descriptor X|S|PID, I|L|T, PictureID de 15 bits, TL0PICIDX, TID. */
function packetize(frame: Uint8Array, seq: number, ts: number, pictureId: number): Buffer[] {
  const out: Buffer[] = [];
  for (let o = 0; o < frame.length; o += MAX_PAYLOAD) {
    const chunk = frame.subarray(o, o + MAX_PAYLOAD);
    const hdr = Buffer.alloc(12);
    hdr[0] = 0x80;
    hdr[1] = (o + MAX_PAYLOAD >= frame.length ? 0x80 : 0) | 105;
    hdr.writeUInt16BE((seq + out.length) & 0xffff, 2);
    hdr.writeUInt32BE(ts >>> 0, 4);
    hdr.writeUInt32BE(VIDEO_SSRC, 8);
    const desc = Buffer.from([0x80 | (o === 0 ? 0x10 : 0), 0xe0, 0x80 | ((pictureId >> 8) & 0x7f), pictureId & 0xff, 7, 0x20]);
    out.push(Buffer.concat([hdr, desc, chunk]));
  }
  return out;
}

let server: FakeStreamServer;
let viewer: ViewerConnection | null = null;
const frames: Array<{ frame: Uint8Array; codec: VideoCodec | undefined }> = [];
const unsupported: string[] = [];
let decoded = 0;
let decodedSize = "";
const sent = new Map<number, Buffer>();
const dropped = new Set<number>();
let rtxSent = 0;
let rtxSeq = 0;
let nackPackets = 0;
let diag: Record<string, any> = {};
const tlsBefore = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

beforeAll(async () => {
  if (!hasVpx) return;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; // certificado propio del server falso; se restaura al final
  const source = await vp8Frames();
  server = startFakeStreamServer({
    relay: true,
    dave: 0,
    streamerId: STREAMER,
    onViewerPacket: (m) => {
      // Generic NACK (205/1) sobre el video: se contesta con RTX PT 106 desde el SSRC rtx
      for (let o = 0; o + 4 <= m.length && m[o]! >> 6 === 2; o += (m.readUInt16BE(o + 2) + 1) * 4) {
        if (m[o + 1] !== 205 || (m[o]! & 31) !== 1 || m.readUInt32BE(o + 8) !== VIDEO_SSRC) continue;
        nackPackets++;
        const end = o + (m.readUInt16BE(o + 2) + 1) * 4;
        for (let f = o + 12; f + 4 <= end; f += 4) {
          const pid = m.readUInt16BE(f);
          const blp = m.readUInt16BE(f + 2);
          const seqs = [pid, ...Array.from({ length: 16 }, (_, b) => (blp & (1 << b) ? (pid + b + 1) & 0xffff : -1)).filter((x) => x >= 0)];
          for (const seq of seqs) {
            const orig = sent.get(seq);
            if (!orig) continue;
            const hdr = Buffer.from(orig.subarray(0, 12));
            hdr[1] = (hdr[1]! & 0x80) | 106;
            hdr.writeUInt16BE(rtxSeq++ & 0xffff, 2);
            hdr.writeUInt32BE(RTX_SSRC, 8);
            const osn = Buffer.alloc(2);
            osn.writeUInt16BE(seq);
            const rtx = Buffer.concat([hdr, osn, orig.subarray(12)]);
            setTimeout(() => {
              if (server.sendToViewers(rtx)) rtxSent++;
            }, RTT_MS);
          }
        }
      }
    },
  });

  const vlib = await loadViewerLib();
  const decoder = await createVideoDecoder("VP8", 320, 180);
  let chain: Promise<void> = Promise.resolve();
  viewer = createViewerConnection(
    vlib,
    { guildId: GUILD, channelId: CHANNEL, meId: ME, streamerId: STREAMER, sessionId: "viewer-session", rtcServerId: RTC, streamKey: KEY, endpoint: server.endpoint, token: "stream-token" },
    {
      onFrame: (frame, codec) => {
        frames.push({ frame, codec });
        chain = chain.then(async () => {
          const f = await decoder.decode(frame, true);
          if (f) {
            decoded++;
            decodedSize = `${f.width}x${f.height}`;
          }
        });
      },
      onClose: () => {},
      onUnsupportedCodec: (c) => unsupported.push(c),
    },
  );
  for (let i = 0; i < 200 && viewer.diag!().track !== true; i++) await Bun.sleep(20);
  // El op 12 VIDEO de quien transmite (como el que manda Discord), y se espera la renegociación local.
  server.sendOp(12, { user_id: STREAMER, audio_ssrc: 1000, video_ssrc: VIDEO_SSRC, streams: [{ type: "video", rid: "100", ssrc: VIDEO_SSRC, rtx_ssrc: RTX_SSRC, active: true, quality: 100 }] });
  for (let i = 0; i < 100 && viewer.diag!().ssrcVideo !== VIDEO_SSRC; i++) await Bun.sleep(20);
  await Bun.sleep(100);

  // 30 cuadros por segundo, en loop, hasta salvar dos keyframes con reenvíos (tope 15 s).
  let seq = 100;
  let pictureId = 300;
  for (let n = 0; n < 450; n++) {
    const frame = source[n % source.length]!;
    const pkts = packetize(frame, seq, n * 3000, pictureId++ & 0x7fff);
    const key = isVp8Keyframe(frame);
    pkts.forEach((p, i) => {
      const s = (seq + i) & 0xffff;
      sent.set(s, p);
      // Pérdida en el medio de cada keyframe y el del marker (que el NACK tiene que recuperar)
      if (key && (i === 5 || i === 6 || i === pkts.length - 1)) dropped.add(s);
      else server.sendToViewers(p);
    });
    seq += pkts.length;
    await Bun.sleep(33);
    if (n % 15 === 0 && (viewer.diag!() as any).saved >= 2 && frames.length > 20) break;
  }
  await Bun.sleep(200);
  diag = viewer.diag!();
  await chain;
  decoder.close();
}, 40_000);

afterAll(() => {
  if (!hasVpx) return;
  viewer?.stop();
  server.stop();
  if (tlsBefore === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  else process.env.NODE_TLS_REJECT_UNAUTHORIZED = tlsBefore;
});

test.skipIf(!hasVpx)("the op 4 says H264 and PT 105 arrives with VP8 bytes: the viewer picks VP8 and hands VP8 frames that start on a keyframe", () => {
  expect(diag.neg).toBe("H264/opus/v0/?");
  expect(diag.codec).toBe("VP8");
  expect(String(diag.pt)).toMatch(/^105:\d+$/); // ni un PT 106 crudo
  expect(diag.rtpVideo).toBeGreaterThan(100);
  expect(unsupported).toEqual([]);
  expect(frames.length).toBeGreaterThan(20);
  expect(frames.every((f) => f.codec === "VP8")).toBe(true);
  expect(isKeyframe("VP8", frames[0]!.frame)).toBe(true);
  expect(diag.idr).toBeGreaterThanOrEqual(2);
});

test.skipIf(!hasVpx)("the VP8 frames decode to RGBA fit to the box", () => {
  expect(decoded).toBeGreaterThan(20);
  expect(decodedSize).toBe("320x180");
});

test.skipIf(!hasVpx)("lost keyframe packets are NACKed and libdatachannel unwraps the VP8 RTX (PT 106) so the keyframes complete", () => {
  expect(dropped.size).toBeGreaterThan(0);
  expect(nackPackets).toBeGreaterThan(0);
  expect(rtxSent).toBeGreaterThan(0);
  expect(diag.rtpOther).toBe(0); // ni el SSRC rtx
  expect(diag.recovered).toBeGreaterThan(0);
  expect(diag.saved).toBeGreaterThanOrEqual(2); // keyframes salvados por un reenvío
  expect(diag.nackOff).toBe(false);
  expect(diag.lost.n).toBe(0);
  const rx = diag.rx as Record<string, unknown>;
  expect(rx.nal).toBe("");
  expect(rx.fbit).toBe(rx.n); // VP8 de libwebrtc: el descriptor con X=1 pone el "bit F" en todos (así se ve en el diag)
  expect(JSON.stringify(diag).length).toBeLessThan(1200); // watch.ts corta la línea del log en 1200
});
