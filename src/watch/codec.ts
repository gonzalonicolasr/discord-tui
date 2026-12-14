/**
 * Qué códec de video llega al mirar, por el payload type del RTP (tabla CodecPayloadType de
 * @dank074/discord-video-stream; el RTX de cada uno es el PT siguiente). El SFU de Discord no transcodifica: manda lo
 * que manda el que transmite, diga lo que diga el op 4. Decodificamos H264 y VP8; el resto se avisa.
 */
import { assembleAccessUnit, hasIdr, type FrameFormat } from "./h264";
import { assembleVp8Frame, isVp8Keyframe } from "./vp8";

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
