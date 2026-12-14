/**
 * Qué códec de video llega al mirar. El payload type del RTP (tabla CodecPayloadType de @dank074/discord-video-stream;
 * el RTX de cada uno es el PT siguiente) y el `video_codec` del op 4 son solo pistas: el log de Gon del 2026-12-14
 * trajo todo con PT 105 y un op 4 que decía H264, y no está probado cuál de los dos manda. Entre H264 y VP8 deciden
 * los bytes del payload (`sniffVideoCodec`). Decodificamos H264 y VP8; el resto se avisa.
 */
import { assembleAccessUnit, hasIdr, type FrameFormat } from "./h264";
import { assembleVp8Frame, isVp8Keyframe, parseVp8Descriptor } from "./vp8";

/** Los códecs que se pueden ver. */
export type VideoCodec = "H264" | "VP8";

export const H264_PT = 101;
export const VP8_PT = 105;

/** PT → códec; los RTX (PT + 1) de los que no decodificamos también, por si llegan sin desenvolver. */
const BY_PT = new Map<number, string>([
  [H264_PT, "H264"],
  [103, "H265"],
  [104, "H265"],
  [VP8_PT, "VP8"],
  [107, "VP9"],
  [108, "VP9"],
  [109, "AV1"],
  [110, "AV1"],
]);

/** El códec de un payload type de video. null si no es uno de video (o es el RTX de H264/VP8). */
export function codecOfPt(pt: number): string | null {
  return BY_PT.get(pt) ?? null;
}

/**
 * H264 o VP8 por los bytes del payload RTP (sin descifrar: DAVE deja en claro los encabezados de NAL y el descriptor
 * VP8 es del RTP). null si no se puede saber.
 *   - VP8: libwebrtc siempre manda el descriptor con X=1 (lleva PictureID): primer byte con el bit alto en 1 (0x90,
 *     0x80…). En H264 ese bit es F (forbidden_zero_bit) y va siempre en 0.
 *   - H264: bit F en 0 y un tipo que manda un codificador común: 1-12 (cortes, SEI, SPS, PPS, AUD…), 24 STAP-A, 28
 *     FU-A. Los tipos 13-23 no se cuentan: 0x10-0x17 es justo el comienzo de un VP8 con descriptor mínimo (S=1).
 */
export function sniffVideoCodec(payload: Uint8Array): VideoCodec | null {
  if (payload.length < 2) return null;
  const b0 = payload[0]!;
  if (b0 & 0x80) return parseVp8Descriptor(payload) ? "VP8" : null;
  const type = b0 & 0x1f;
  return (type >= 1 && type <= 12) || type === 24 || type === 28 ? "H264" : null;
}

export function isSupportedCodec(codec: string): codec is VideoCodec {
  return codec === "H264" || codec === "VP8";
}

/** Cómo se arma y se reconoce un cuadro de cada códec. */
export const FRAME_FORMATS: Record<VideoCodec, FrameFormat> = {
  H264: { assemble: assembleAccessUnit, isKeyframe: hasIdr },
  VP8: { assemble: assembleVp8Frame, isKeyframe: isVp8Keyframe },
};

/** ¿El cuadro (ya armado, cifrado o no) es un keyframe? */
export function isKeyframe(codec: VideoCodec, frame: Uint8Array): boolean {
  return FRAME_FORMATS[codec].isKeyframe(frame);
}
