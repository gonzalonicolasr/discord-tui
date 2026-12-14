/**
 * RTP → cuadros VP8 para ver transmisiones (RFC 7741). Discord no transcodifica: si el que transmite manda VP8
 * (PT 105 de la librería), llega VP8 aunque el op 4 diga H264 (log de Gon del 2026-12-14: todo el RTP con PT 105).
 *
 * Cada paquete trae un descriptor (1 a 6 bytes) y después un pedazo del cuadro: se le saca el descriptor y se
 * concatenan en orden. El cuadro empieza en el paquete con S=1 y PID=0, y termina en el del marker (eso, y los
 * huecos de secuencia, lo maneja el depacketizer común de h264.ts). DAVE cifra el cuadro VP8 entero ya armado y deja
 * en claro los primeros bytes (10 en un keyframe, 1 en los demás, verificado con davey): el bit P del primer byte
 * se lee igual cifrado.
 */

export interface Vp8Descriptor {
  /** Arranca una partición (bit S). */
  partitionStart: boolean;
  /** Índice de partición (PID); el cuadro empieza en S=1 con PID 0. */
  pid: number;
  /** PictureID (7 o 15 bits) si viene (bit I). */
  pictureId: number | null;
  /** Bytes del descriptor: el cuadro VP8 empieza ahí. */
  size: number;
}

/** Lee el descriptor de payload VP8 (RFC 7741 §4.2). null si está truncado. */
export function parseVp8Descriptor(p: Uint8Array): Vp8Descriptor | null {
  if (p.length < 1) return null;
  const b0 = p[0]!;
  let o = 1;
  let pictureId: number | null = null;
  if (b0 & 0x80) {
    // X: viene el byte de extensiones |I|L|T|K|RSV|
    if (p.length < 2) return null;
    const x = p[1]!;
    o = 2;
    if (x & 0x80) {
      // I: PictureID, 7 bits o 15 con M
      if (p.length < o + 1) return null;
      if (p[o]! & 0x80) {
        if (p.length < o + 2) return null;
        pictureId = ((p[o]! & 0x7f) << 8) | p[o + 1]!;
        o += 2;
      } else {
        pictureId = p[o]!;
        o += 1;
      }
    }
    if (x & 0x40) o += 1; // L: TL0PICIDX
    if (x & 0x30) o += 1; // T o K: |TID|Y|KEYIDX|
    if (p.length < o) return null;
  }
  return { partitionStart: (b0 & 0x10) !== 0, pid: b0 & 0x07, pictureId, size: o };
}

/**
 * Arma un cuadro VP8 desde los payloads de un cuadro (en orden). null si le falta el comienzo (el primer paquete no
 * es S=1/PID 0), si un descriptor está roto o si mezcla PictureIDs distintos.
 */
export function assembleVp8Frame(payloads: Uint8Array[]): Uint8Array | null {
  const parts: Uint8Array[] = [];
  let pictureId: number | null | undefined;
  for (const p of payloads) {
    if (p.length === 0) continue; // solo padding
    const d = parseVp8Descriptor(p);
    if (!d) return null;
    if (parts.length === 0 && !(d.partitionStart && d.pid === 0)) return null;
    if (pictureId === undefined) pictureId = d.pictureId;
    else if (d.pictureId !== null && pictureId !== null && d.pictureId !== pictureId) return null;
    parts.push(p.subarray(d.size));
  }
  const frame = Buffer.concat(parts);
  return frame.length > 0 ? frame : null;
}

/**
 * ¿Es un keyframe? Bit P (0 = keyframe) del primer byte del encabezado VP8 y el código de inicio 9d 01 2a que trae
 * todo keyframe después de los 3 bytes del encabezado (RFC 6386 §9.1). Mira solo lo que DAVE deja en claro.
 */
export function isVp8Keyframe(frame: Uint8Array): boolean {
  return frame.length >= 6 && (frame[0]! & 0x01) === 0 && frame[3] === 0x9d && frame[4] === 0x01 && frame[5] === 0x2a;
}
