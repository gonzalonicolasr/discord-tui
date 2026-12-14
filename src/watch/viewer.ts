/**
 * Conexión de ESPECTADOR al servidor de stream de Discord (ver la transmisión de otro). @dank074/discord-video-stream
 * 7.0.0 solo transmite: su SDP remota es `a=inactive` y nunca lee los tracks. Reusamos su `StreamConnection`
 * (WS, heartbeat, resume y todo el MLS/DAVE) y le cambiamos tres cosas (spike 2026-11-08, docs/protocol-notes.md
 * "Ver transmisiones"):
 *   - setProtocols: la PeerConnection propia (audio mid 0 + video mid 1, como la librería) y un solo op 1; las
 *     renegociaciones locales no se le mandan a Discord.
 *   - handleProtocolAck: guarda ICE/DTLS del server y arma la SDP remota `a=sendonly`.
 *   - op 12 VIDEO del server (SSRCs de quien transmite): renegocia SOLO localmente con `a=ssrc:` (libdatachannel
 *     tira el RTP de un SSRC que no está en la SDP cuando hay más de un m-line) y manda op 15 MEDIA_SINK_WANTS.
 * Ata la versión exacta de la librería (usa campos privados: `_webRtcWrapper`, `_daveProtocolVersion`).
 */
import { randomUUID } from "node:crypto";

import { noResumeAfterStop } from "../golive/shim";
import { negotiatedOf } from "../golive/stats";
import { FRAME_FORMATS, H264_PT, VP8_PT, codecOfPt, isSupportedCodec, sniffVideoCodec, type VideoCodec } from "./codec";
import { H264Depacketizer, RtpH264Stats, parseRtp, type RtpPacket } from "./h264";
import { NackTracker, nackPacket } from "./nack";

const DAVE_MAGIC = 0xfafa;
/** Cuánto espera un cuadro incompleto sus reenvíos (NACK/RTX) antes de tirarlo y pedir un keyframe. */
export const FRAME_WAIT_MS = 450;
/** Cada cuánto se revisan los NACK pendientes y los cuadros que ya esperaron demasiado. */
const NACK_TICK_MS = 40;
/** Paquetes nuevos seguidos del mismo códec que hacen falta para elegirlo, cambiarlo o avisar que no se puede ver. */
export const CODEC_CONFIRM_PACKETS = 3;
/** Si los bytes no dicen el códec (VP8 con descriptor mínimo), después de estos paquetes se sigue al payload type. */
export const CODEC_FALLBACK_PACKETS = 30;

const seqDiff = (a: number, b: number): number => ((a - b + 0x8000) & 0xffff) - 0x8000;

export interface ViewerParams {
  guildId: string | null;
  channelId: string;
  meId: string;
  streamerId: string;
  sessionId: string;
  rtcServerId: string;
  streamKey: string;
  endpoint: string;
  token: string;
}

export interface ViewerEvents {
  /** Cuadro ya descifrado: access unit H264 (Annex-B) o cuadro VP8, según `codec` (H264 si no viene). */
  onFrame(frame: Uint8Array, codec?: VideoCodec): void;
  /** WS del stream cerrado por Discord (código de cierre). */
  onClose(code: number): void;
  /** El que transmite usa un códec que no decodificamos (op 4, o el payload type del RTP que llega). */
  onUnsupportedCodec(codec: string): void;
}

export interface ViewerConnection {
  /** Pide un keyframe (PLI): al empezar a mirar de nuevo o después de una pérdida. */
  requestKeyframe(): void;
  stats(): { packets: number; frames: number; dropped: number; daveFailures: number };
  /** Diagnóstico (solo números y estados, nada de contenido) para el log mientras se mira. */
  diag?(): Record<string, unknown>;
  stop(): void;
}

/** Lo que usamos de la librería: su StreamConnection (se carga a pedido, como el shim de Go Live). */
export interface ViewerLib {
  StreamConnection: new (...args: any[]) => any;
  nodeDataChannel: { PeerConnection: new (...args: any[]) => any; Audio: new (...args: any[]) => any; Video: new (...args: any[]) => any; RtcpReceivingSession: new () => any };
  davey: { MediaType: { VIDEO: number } };
}

export async function loadViewerLib(): Promise<ViewerLib> {
  process.env.DEBUG_LEVEL = "OFF"; // como loadGoLiveLib: el logger de la librería ensucia la TUI
  const mod: any = await import("@dank074/discord-video-stream");
  const ndc: any = await import("@lng2004/node-datachannel");
  const davey: any = await import("@snazzah/davey");
  return {
    StreamConnection: mod.StreamConnection,
    nodeDataChannel: { PeerConnection: ndc.PeerConnection, Audio: ndc.Audio, Video: ndc.Video, RtcpReceivingSession: ndc.RtcpReceivingSession },
    davey: { MediaType: { VIDEO: davey.MediaType?.VIDEO ?? 1 } },
  };
}

interface RemoteInfo {
  ip: string;
  port: string;
  ufrag: string;
  pwd: string;
  fingerprint: string;
  candidate: string;
}

/** SDP remota "del server" hecha a mano (como la librería), pero mandando hacia nosotros y con los SSRC conocidos. */
/** RTCP PLI (RFC 4585, PT 206 FMT 1): pide un keyframe del SSRC `media`. */
export function pliPacket(sender: number, media: number): Buffer {
  const b = Buffer.alloc(12);
  b[0] = 0x81;
  b[1] = 206;
  b.writeUInt16BE(2, 2);
  b.writeUInt32BE(sender >>> 0, 4);
  b.writeUInt32BE(media >>> 0, 8);
  return b;
}

export function viewerRemoteSdp(r: RemoteInfo, ssrcs: { audio: number | null; video: number | null; rtx: number | null }): string {
  const common = [r.ip, "a=setup:passive", "%MID%", "a=sendonly", r.ufrag, r.pwd, r.fingerprint, r.candidate, "a=rtcp-mux"];
  const audio = [
    `m=audio ${r.port} UDP/TLS/RTP/SAVPF 120`,
    ...common.map((l) => (l === "%MID%" ? "a=mid:0" : l)),
    "a=rtpmap:120 opus/48000/2",
    "a=fmtp:120 minptime=10;useinbandfec=1;usedtx=1",
    ...(ssrcs.audio ? [`a=ssrc:${ssrcs.audio} cname:stream`] : []),
    "a=ice-lite",
  ];
  const video = [
    `m=video ${r.port} UDP/TLS/RTP/SAVPF ${H264_PT} ${H264_PT + 1} ${VP8_PT} ${VP8_PT + 1}`,
    ...common.map((l) => (l === "%MID%" ? "a=mid:1" : l)),
    `a=rtpmap:${H264_PT} H264/90000`,
    `a=fmtp:${H264_PT} level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f`,
    `a=rtpmap:${H264_PT + 1} rtx/90000`,
    `a=fmtp:${H264_PT + 1} apt=${H264_PT}`,
    `a=rtcp-fb:${H264_PT} nack pli`,
    `a=rtcp-fb:${H264_PT} ccm fir`,
    // VP8: lo que llega si el que transmite manda VP8 (el SFU no transcodifica), con su RTX.
    `a=rtpmap:${VP8_PT} VP8/90000`,
    `a=rtpmap:${VP8_PT + 1} rtx/90000`,
    `a=fmtp:${VP8_PT + 1} apt=${VP8_PT}`,
    `a=rtcp-fb:${VP8_PT} nack pli`,
    `a=rtcp-fb:${VP8_PT} ccm fir`,
    ...(ssrcs.video ? [`a=ssrc:${ssrcs.video} cname:stream`] : []),
    ...(ssrcs.rtx ? [`a=ssrc:${ssrcs.rtx} cname:stream`] : []),
    "a=ice-lite",
  ];
  return [...audio, ...video].filter(Boolean).join("\n");
}

export function parseRemoteInfo(sdp: string): RemoteInfo {
  const r: RemoteInfo = { ip: "", port: "", ufrag: "", pwd: "", fingerprint: "", candidate: "" };
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("c=")) r.ip = line;
    else if (line.startsWith("a=rtcp:")) r.port = line.split(":")[1]!.trim();
    else if (line.startsWith("a=ice-ufrag")) r.ufrag = line;
    else if (line.startsWith("a=ice-pwd")) r.pwd = line;
    else if (line.startsWith("a=fingerprint")) r.fingerprint = line;
    else if (line.startsWith("a=candidate") && !r.candidate) r.candidate = line;
  }
  if (!r.port) r.port = r.candidate.split(" ")[5] ?? "9";
  return r;
}

/** Busca, en un op 12 VIDEO, los SSRC de quien transmite. */
export function streamerSsrcs(d: any, streamerId: string, meId: string): { audio: number | null; video: number | null; rtx: number | null } | null {
  if (!d || d.user_id === meId || (d.user_id !== undefined && d.user_id !== streamerId)) return null;
  const stream = Array.isArray(d.streams) ? d.streams.find((s: any) => s && s.ssrc && s.active !== false) ?? d.streams[0] : null;
  const video = Number(stream?.ssrc ?? d.video_ssrc) || null;
  if (!video) return null;
  const rtx = Number(stream?.rtx_ssrc) || video + 1;
  return { audio: Number(d.audio_ssrc) || null, video, rtx };
}

export function createViewerConnection(lib: ViewerLib, p: ViewerParams, events: ViewerEvents): ViewerConnection {
  const { PeerConnection, Audio, Video, RtcpReceivingSession } = lib.nodeDataChannel;
  const stats = { packets: 0, frames: 0, dropped: 0, daveFailures: 0 };
  const diag = { unsupported: "", ops: new Set<number>(), op12: 0, rtpVideo: 0, rtpOther: 0, rtpOtherSsrc: new Set<number>(), passthroughDrop: 0, notReadyDrop: 0, encrypted: 0, clear: 0, lastPt: -1, pli: 0, pliOk: 0, pliOwn: 0, wants: 0, nackPkts: 0, nackSent: 0, recovered: 0, stray: 0, late: 0 };
  let ownSsrc = 0;
  /** Lo que llega por RTP del video que miramos (histograma de NAL, tamaños, saltos) y payload types vistos. */
  const rx = new RtpH264Stats();
  const pts = new Map<number, number>();
  let negotiated = "-";
  // Referencias vivas: Bun junta con el GC los Track/PeerConnection sin referencia JS (spike de Go Live).
  let pc: any = null;
  let videoTrack: any = null;
  let audioTrack: any = null;
  let remote: RemoteInfo | null = null;
  let ssrcs = { audio: null as number | null, video: null as number | null, rtx: null as number | null };
  let stopped = false;
  let conn: any;

  /** Códec del video que llega (por los bytes del payload, ver codec.ts); null hasta decidirlo. */
  let codec: VideoCodec | null = null;
  /** Número de secuencia más nuevo del video (para no cambiar de códec por un reenvío viejo). */
  let newestSeq: number | null = null;
  /**
   * Paquetes que todavía no son del códec en uso (sin códec: los primeros; con códec: los de otro, nuevos y seguidos)
   * y cuántos dicen cada códec. Se vacía con un paquete del códec en uso.
   */
  let held: Array<{ pkt: RtpPacket; resent: boolean }> = [];
  let votes = new Map<string, number>();
  let depack = new H264Depacketizer(() => keyframe(), FRAME_WAIT_MS);
  /** Faltantes del video que miramos: se piden con NACK (RFC 4585) por el mismo camino que el PLI propio. */
  const nack = new NackTracker();
  const nackTimer = setInterval(() => {
    if (stopped) return;
    sendNacks();
    deliver(depack.tick());
  }, NACK_TICK_MS);
  (nackTimer as { unref?: () => void }).unref?.();
  /**
   * Si el SFU no atiende el NACK (muchos pedidos y casi ninguna respuesta en la ventana creíble), la espera solo
   * congela la imagen: se apaga sola y el visor vuelve a lo de antes (tirar el cuadro y pedir keyframe, sin NACK).
   */
  let nackOff = false;
  function sendNacks(): void {
    if (nackOff) return;
    if (nack.useless) {
      nackOff = true;
      depack.waitMs = 0;
      return;
    }
    try {
      // Antes de due(), que anota el intento: sin SSRC o con el track cerrado no se gasta ninguno. Con el track
      // cerrado libdatachannel aborta el proceso (ver keyframe()).
      if (!ownSsrc || !ssrcs.video || !videoTrack?.isOpen()) return;
      const seqs = nack.due();
      if (seqs.length && videoTrack.sendMessageBinary(nackPacket(ownSsrc, ssrcs.video, seqs))) {
        diag.nackPkts++;
        diag.nackSent += seqs.length;
      }
    } catch {
      // track cerrado
    }
  }
  function keyframe(): void {
    try {
      // Con el track cerrado libdatachannel tira std::runtime_error desde su hilo y aborta el proceso entero.
      if (videoTrack?.isOpen()) {
        diag.pli++;
        if (videoTrack.requestKeyframe()) diag.pliOk++;
        // requestKeyframe() de libdatachannel manda un FIR (PT 206 FMT 4), no un PLI, y con el SSRC del que transmite
        // como remitente; el SFU puede descartarlo. Va además un PLI con nuestro SSRC (op 2) como remitente.
        // [sin verificar cuál de los dos sirve]
        if (ownSsrc && ssrcs.video && videoTrack.sendMessageBinary(pliPacket(ownSsrc, ssrcs.video))) diag.pliOwn++;
      }
    } catch {
      // track cerrado
    }
    refreshWants();
  }

  /**
   * Plan B para conseguir un keyframe: bajar a 0 y volver a 100 la calidad pedida de ese video (op 15). Cuando
   * vuelve a suscribirse, el SFU le pide un keyframe al que transmite (así arrancó bien la primera vez). Como mucho
   * cada 3 s. [sin verificar]
   */
  let lastWants = 0;
  /** Último keyframe recibido (al conectar cuenta como reciente: se espera el primero un rato). */
  let lastKeyframeAt = Date.now();
  const WANTS_AFTER_MS = 4000;
  function refreshWants(): void {
    const video = ssrcs.video;
    if (!conn || !video || stopped || Date.now() - lastWants < 3000) return;
    // Cortar y volver a pedir el video lo pausa un instante (se ve como un parpadeo): solo si el PLI no alcanzó,
    // o sea si hace rato que no llega ningún keyframe.
    if (Date.now() - lastKeyframeAt < WANTS_AFTER_MS) return;
    lastWants = Date.now();
    diag.wants++;
    try {
      conn.sendOpcode(15, { any: 100, [video]: 0 });
    } catch {
      return;
    }
    const t = setTimeout(() => {
      if (!stopped && ssrcs.video === video) {
        try {
          conn.sendOpcode(15, { any: 100, [video]: 100 });
        } catch {
          // ws cerrado
        }
      }
    }, 200);
    (t as { unref?: () => void }).unref?.();
  }

  function applyRemote(renegotiate: boolean): void {
    if (!pc || !remote) return;
    if (renegotiate) pc.setLocalDescription(); // oferta local nueva; no sale por el WS (ver setProtocols)
    pc.setRemoteDescription(viewerRemoteSdp(remote, ssrcs), "answer");
  }

  let keyframesSeen = 0;
  function onRtp(msg: Buffer): void {
    if (stopped) return;
    const pkt = parseRtp(msg);
    if (!pkt) return;
    stats.packets++;
    diag.lastPt = pkt.payloadType;
    if (pts.size < 8 || pts.has(pkt.payloadType)) pts.set(pkt.payloadType, (pts.get(pkt.payloadType) ?? 0) + 1);
    // RTX (RFC 4588, PT 102/106 del SSRC rtx del op 12): libdatachannel ya lo desenvuelve y lo entrega acá como el
    // paquete original (PT 101/105, SSRC del video, su número de secuencia); un PT 102/106 crudo no llega nunca
    // (tests/watch/viewer-nack.test.ts, viewer-vp8.test.ts). Igual que un reenvío con el mismo SSRC y secuencia.
    const name = codecOfPt(pkt.payloadType);
    if (!name) return;
    if (ssrcs.video && pkt.ssrc !== ssrcs.video) {
      diag.rtpOther++;
      if (diag.rtpOtherSsrc.size < 4) diag.rtpOtherSsrc.add(pkt.ssrc);
      return;
    }
    diag.rtpVideo++;
    const fresh = newestSeq === null || seqDiff(pkt.sequence, newestSeq) > 0;
    if (fresh) newestSeq = pkt.sequence;
    // El tracker sabe si este número faltaba: llegó como respuesta creíble al NACK, demasiado pronto después de
    // pedirlo (el original demorado) o desordenado antes de pedirlo.
    const filled = nack.received(pkt.sequence);
    if (filled === "resent") diag.recovered++;
    else if (filled === "stray") diag.stray++;
    else if (filled === "late") diag.late++;
    // Los que tapan un hueco no cuentan como saltos de secuencia en rx/win. El histograma de NAL se junta con
    // cualquier PT: fbit/nal muestran en watch.diag qué llega de verdad (VP8 con X=1 cuenta en fbit).
    else rx.observe(pkt);
    const resent = filled === "resent";
    // H264/VP8 por los bytes; si no lo dicen, el códec en uso. VP9/AV1/H265 solo por el PT.
    const kind = isSupportedCodec(name) ? (sniffVideoCodec(pkt.payload) ?? codec) : name;
    if (codec !== null && kind === codec) {
      held = [];
      votes.clear();
      deliver(depack.push(pkt, resent));
      return;
    }
    // De otro códec y viejo (p. ej. el reenvío de un NACK de antes del cambio): no cambia nada.
    if (codec !== null && !fresh) return;
    if (held.length < CODEC_FALLBACK_PACKETS) held.push({ pkt, resent });
    if (kind !== null) votes.set(kind, (votes.get(kind) ?? 0) + 1);
    const confirmed = [...votes.entries()].find(([, n]) => n >= CODEC_CONFIRM_PACKETS)?.[0];
    if (confirmed) {
      if (isSupportedCodec(confirmed)) useCodec(confirmed);
      else unsupported(confirmed);
    } else if (codec === null && held.length >= CODEC_FALLBACK_PACKETS && isSupportedCodec(name)) {
      // Los bytes no lo dicen: se sigue al PT del paquete, que es lo que vino con el video (el op 4 del log de Gon
      // decía H264 y el PT 105).
      useCodec(name);
    }
  }

  /**
   * VP9/AV1/H265: no hay cómo verlo. Se avisa una vez, al principio o en medio de la transmisión, en vez de quedarse
   * en "esperando el video…" o con la imagen congelada.
   */
  function unsupported(name: string): void {
    held = [];
    votes.clear();
    if (diag.unsupported) return;
    diag.unsupported = name;
    // Fuera del callback de libdatachannel: el aviso corta la conexión (cierra la PeerConnection).
    const t = setTimeout(() => !stopped && events.onUnsupportedCodec(name), 0);
    (t as { unref?: () => void }).unref?.();
  }

  /**
   * Elige el códec (o lo cambia: el que transmite cambió de códec). Depacketizer nuevo (sus contadores del diag vuelven
   * a 0), se olvidan los NACK pendientes del anterior y se le pasan los paquetes que esperaban la decisión. Al
   * cambiar, se pide un keyframe.
   */
  function useCodec(next: VideoCodec): void {
    const changed = codec !== null;
    codec = next;
    depack = new H264Depacketizer(() => keyframe(), nackOff ? 0 : FRAME_WAIT_MS, undefined, FRAME_FORMATS[next]);
    keyframesSeen = 0;
    nack.clear();
    const replay = held;
    held = [];
    votes.clear();
    for (const h of replay) {
      if (!isSupportedCodec(codecOfPt(h.pkt.payloadType) ?? "")) continue; // un VP9/AV1/H265 suelto
      const sniffed = sniffVideoCodec(h.pkt.payload);
      if (sniffed === null || sniffed === next) deliver(depack.push(h.pkt, h.resent));
    }
    if (changed) keyframe();
  }

  function deliver(aus: Uint8Array[]): void {
    if (depack.keyframes !== keyframesSeen) {
      keyframesSeen = depack.keyframes;
      lastKeyframeAt = Date.now();
    }
    for (const au of aus) {
      const plain = decrypt(au);
      if (!plain) continue;
      stats.frames++;
      events.onFrame(plain, codec ?? "H264");
    }
    stats.dropped = depack.dropped;
  }

  function decrypt(au: Uint8Array): Uint8Array | null {
    const encrypted = au.length > 2 && ((au[au.length - 2]! << 8) | au[au.length - 1]!) === DAVE_MAGIC;
    const session = conn.daveSession;
    if (encrypted) diag.encrypted++;
    else diag.clear++;
    if (!encrypted) {
      // Sin DAVE (o en una transición) el cuadro viene en claro; con DAVE listo, solo si el decryptor lo permite.
      if (!conn.daveReady || !session) return au;
      try {
        if (session.canPassthrough(p.streamerId)) return au;
        diag.passthroughDrop++;
        return null;
      } catch {
        diag.passthroughDrop++;
        return null;
      }
    }
    if (!conn.daveReady || !session) {
      diag.notReadyDrop++;
      return null;
    }
    try {
      return session.decrypt(p.streamerId, lib.davey.MediaType.VIDEO, Buffer.from(au.buffer, au.byteOffset, au.byteLength));
    } catch {
      stats.daveFailures++;
      return null;
    }
  }

  class Viewer extends (lib.StreamConnection as new (...args: any[]) => any) {
    async setProtocols(): Promise<void> {
      pc = new PeerConnection("", { iceServers: ["stun:stun.l.google.com:19302"] });
      const a = new Audio("0", "SendRecv");
      a.addOpusCodec(120);
      const v = new Video("1", "SendRecv");
      v.addH264Codec(H264_PT);
      v.addRTXCodec(H264_PT + 1, H264_PT, 90_000);
      v.addVP8Codec(VP8_PT);
      v.addRTXCodec(VP8_PT + 1, VP8_PT, 90_000);
      audioTrack = pc.addTrack(a);
      videoTrack = pc.addTrack(v);
      // RR y PLI (requestKeyframe) los arma libdatachannel; el RTP pasa igual al onMessage.
      videoTrack.setMediaHandler(new RtcpReceivingSession());
      videoTrack.onMessage(onRtp);
      audioTrack.onMessage(() => {}); // audio del stream: sin implementar (ver docs)
      (this as any)._webRtcWrapper = { webRtcConn: pc, initWebRtc: () => pc, close: () => pc?.close(), ready: false };
      let sent = false;
      pc.onLocalDescription((sdp: string) => {
        if (sent) return;
        sent = true;
        const codecs = [
          { name: "opus", type: "audio", priority: 1000, payload_type: 120 },
          { name: "H264", type: "video", priority: 1000, payload_type: H264_PT, rtx_payload_type: H264_PT + 1, encode: false, decode: true },
          // También VP8 (después de H264): igual llega si el que transmite lo usa, y así Discord sabe que lo vemos.
          { name: "VP8", type: "video", priority: 2000, payload_type: VP8_PT, rtx_payload_type: VP8_PT + 1, encode: false, decode: true },
        ];
        this.sendOpcode(1, { protocol: "webrtc", codecs, data: sdp, sdp, rtc_connection_id: randomUUID() });
      });
      pc.setLocalDescription();
      return new Promise((resolve) => this.once("select_protocol_ack", () => resolve()));
    }

    async handleProtocolAck(d: any): Promise<void> {
      if (!d || !("sdp" in d)) throw new Error("Only WebRTC connections are allowed");
      (this as any)._daveProtocolVersion = d.dave_protocol_version;
      negotiated = negotiatedOf(d);
      this.initDave();
      if (typeof d.video_codec === "string" && !isSupportedCodec(d.video_codec)) events.onUnsupportedCodec(d.video_codec);
      remote = parseRemoteInfo(d.sdp);
      applyRemote(false);
      this.emit("select_protocol_ack");
    }

    // Un espectador no transmite: nada de op 12 propio ni speaking.
    setVideoAttributes(): void {}

    setupEvents(): void {
      super.setupEvents();
      this.ws?.addEventListener("message", (e: MessageEvent) => {
        if (typeof e.data !== "string") return;
        let msg: any;
        try {
          msg = JSON.parse(e.data);
        } catch {
          return;
        }
        if (typeof msg.op === "number") diag.ops.add(msg.op);
        if (msg.op === 2) {
          if (typeof msg.d?.ssrc === "number") ownSsrc = msg.d.ssrc;
          this.sendOpcode(15, { any: 100 });
        }
        if (msg.op !== 12) return;
        diag.op12++;
        const found = streamerSsrcs(msg.d, p.streamerId, p.meId);
        if (!found || found.video === ssrcs.video) return;
        ssrcs = found;
        applyRemote(true);
        this.sendOpcode(15, { any: 100, [found.video!]: 100 });
        keyframe();
      });
      this.ws?.addEventListener("close", (e: CloseEvent) => {
        if (!stopped) events.onClose(e.code);
      });
    }
  }

  conn = new Viewer(null, p.guildId, p.meId, p.channelId, () => {});
  noResumeAfterStop(conn); // al dejar de mirar, la librería no reabre el WS con op 7 RESUME
  conn.serverId = p.rtcServerId;
  conn.streamKey = p.streamKey;
  conn.setSession(p.sessionId);
  conn.setTokens(p.endpoint, p.token);

  return {
    requestKeyframe: keyframe,
    stats: () => ({ ...stats }),
    diag: () => {
      let pcState = "?";
      let trackOpen = false;
      try {
        pcState = pc ? `${pc.state()}/${pc.iceState?.() ?? "?"}/${pc.gatheringState?.() ?? "?"}` : "sin-pc";
        trackOpen = videoTrack?.isOpen() === true;
      } catch {
        // estado no disponible
      }
      return {
        ops: [...diag.ops].sort((a, b) => a - b).join(","),
        op12: diag.op12,
        pc: pcState,
        track: trackOpen,
        dave: `${conn?.daveReady ? "lista" : "no"}/v${(conn as any)?._daveProtocolVersion ?? "?"}`,
        ssrcVideo: ssrcs.video,
        // códec del RTP que llega (por su PT; "-" sin video todavía), o el que no se puede ver
        codec: codec ?? (diag.unsupported || "-"),
        rtp: stats.packets,
        rtpVideo: diag.rtpVideo,
        rtpOther: diag.rtpOther,
        otherSsrc: [...diag.rtpOtherSsrc].join(","),
        lastPt: diag.lastPt,
        frames: stats.frames,
        clear: diag.clear,
        encrypted: diag.encrypted,
        daveFail: stats.daveFailures,
        drop: `${diag.notReadyDrop}/${diag.passthroughDrop}/${stats.dropped}`,
        // Si Discord atiende el NACK: nackPkts paquetes NACK, nackSent números pedidos (con reintentos), nackAsked
        // números distintos pedidos; recovered los que llegaron en la ventana creíble de reenvío (RESEND_MIN_MS o más
        // después del 1.er pedido) y rspMs su demora mín/mediana/máx desde ese pedido; stray los que llegaron antes
        // de esa ventana (originales demorados); late los desordenados antes de pedirlos; saved cuadros completados
        // gracias a un recuperado; nackOff = se apagaron la espera y el NACK porque el SFU no responde.
        nackPkts: diag.nackPkts,
        nackSent: diag.nackSent,
        nackAsked: nack.asked,
        recovered: diag.recovered,
        rspMs: nack.delaySummary(),
        stray: diag.stray,
        late: diag.late,
        nackOff,
        saved: depack.recovered,
        // Cuadros tirados: n, paquetes que tenían / que faltaban, en cuántos faltaba principio/medio/final y cuántos
        // de los que faltaban llegaron después de tirarlos.
        lost: depack.lost,
        idr: depack.keyframes,
        conceal: depack.concealed,
        // pedidos de keyframe; de cada uno sale el FIR de libdatachannel (requestKeyframe) y nuestro PLI
        kfReq: diag.pli,
        fir: diag.pliOk,
        pli: diag.pliOwn,
        wants: diag.wants,
        neg: negotiated,
        pt: [...pts.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v}`).join(","),
        rx: rx.summary(),
        win: rx.window(),
      };
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(nackTimer);
      try {
        conn.stop();
      } catch {
        // ya cerrado
      }
      try {
        pc?.close();
      } catch {
        // ya cerrado
      }
    },
  };
}
