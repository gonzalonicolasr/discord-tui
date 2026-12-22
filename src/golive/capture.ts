/**
 * Captura de pantalla para Go Live: backend de captura (wf-recorder → grim en loop → nada), lista de
 * monitores de Hyprland y el ffmpeg que saca H264 (NUT por stdout) para `playStream`.
 *
 * Privacidad: nada se escribe a disco; los frames van de proceso a proceso por pipes. Todos los procesos
 * corren con env limpio (`spawnClean`) y sin el token. `stop()` los mata a todos (SIGTERM y, si no
 * salen, SIGKILL): no quedan procesos huérfanos.
 */
import { closeSync, existsSync } from "node:fs";
import { Readable } from "node:stream";

import { log } from "../log/logger";
import { spawnClean } from "../proc/spawn";
import type { StreamQuality } from "../settings/settings";
import { desktopAudioCommand, silenceAudioCommand, startAudioLinker, type AudioLinker } from "./desktop-audio";

export type CaptureBackend = "wf-recorder" | "grim";
export type VideoEncoder = "nvenc" | "vaapi" | "x264";

export interface Monitor {
  /** Nombre de salida de Wayland (`DP-1`); "" = el predeterminado (sin `-o`). */
  name: string;
  width: number;
  height: number;
  focused: boolean;
  /**
   * Nombre para mostrar (`Legion 27-10`): el `model` de hyprctl o, si falta, la `description` sin el serial.
   * Viene de afuera (EDID): solo para mostrar, nunca va a un comando (ahí va `name`, validado con MONITOR_NAME).
   */
  model?: string;
}

export interface Quality {
  width: number;
  height: number;
  fps: number;
  bitrateK: number;
  maxrateK: number;
}

export const QUALITY: Record<StreamQuality, Quality> = {
  "720p30": { width: 1280, height: 720, fps: 30, bitrateK: 2500, maxrateK: 3500 },
  "1080p30": { width: 1920, height: 1080, fps: 30, bitrateK: 4500, maxrateK: 6000 },
};

/** Keyframe cada tantos segundos: el que entra a mirar arranca en el próximo. */
export const KEYFRAME_SECONDS = 2;
/** grim en loop rinde ~10 fps a resolución completa (spike 2026-11-08). */
export const GRIM_FPS = 10;
export const VAAPI_DEVICE = "/dev/dri/renderD128";

/** Lo mínimo de un subproceso de Bun que usamos (inyectable para los tests). */
export interface ProcLike {
  readonly pid: number;
  readonly stdout: ReadableStream<Uint8Array> | number | null | undefined;
  readonly stdin?: { write(chunk: Uint8Array): unknown; flush?(): unknown; end?(): unknown } | number | null | undefined;
  readonly stderr?: ReadableStream<Uint8Array> | number | null | undefined;
  readonly exited: Promise<number>;
  readonly exitCode?: number | null;
  /** Con `fd3: "pipe"` / `fd4: "pipe"`, `stdio[3]` / `stdio[4]` es nuestro extremo (un fd) de ese pipe. */
  readonly stdio?: ReadonlyArray<unknown>;
  kill(signal?: number | NodeJS.Signals): void;
}

export interface SpawnOpts {
  stdin?: "pipe" | "ignore" | ReadableStream<Uint8Array>;
  /** Un número: un fd abierto donde el hijo escribe directo (pw-record → fd 3 de ffmpeg). */
  stdout?: "pipe" | "ignore" | number;
  stderr?: "pipe" | "ignore";
  /** Un pipe extra como fd 3 del hijo (la entrada de audio de ffmpeg). */
  fd3?: "pipe";
  /** Un pipe extra como fd 4 del hijo (la entrada de video de ffmpeg con wf-recorder). */
  fd4?: "pipe";
}

export type SpawnFn = (cmd: string[], opts: SpawnOpts) => ProcLike;

export interface CaptureEnv {
  spawn: SpawnFn;
  which(bin: string): boolean;
  exists(path: string): boolean;
}

export const defaultCaptureEnv: CaptureEnv = {
  spawn: (cmd, opts) => spawnClean(cmd, opts) as unknown as ProcLike,
  which: (bin) => Bun.which(bin) !== null,
  exists: (path) => existsSync(path),
};

const MONITOR_NAME = /^[A-Za-z0-9._-]{1,40}$/;

export function isValidMonitorName(name: string): boolean {
  return name === "" || MONITOR_NAME.test(name);
}

/** Backend de captura: wf-recorder (fluido) → grim en loop (lento) → null (no hay con qué). */
export function pickBackend(which: (bin: string) => boolean): CaptureBackend | null {
  if (which("wf-recorder")) return "wf-recorder";
  if (which("grim")) return "grim";
  return null;
}

/** Largo máximo (en caracteres) del nombre para mostrar de un monitor. */
export const MONITOR_MODEL_MAX = 40;

/** Texto del monitor para mostrar: sin caracteres de control ni de formato (escapes, bidi), espacios juntos, recortado. */
function cleanMonitorText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const clean = raw
    .replace(/[\t\n\v\f\r]/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return [...clean].slice(0, MONITOR_MODEL_MAX).join("").trimEnd();
}

/** `model`; si falta, `description` sin el serial del final; si tampoco, nada. */
function monitorModel(m: { model?: unknown; description?: unknown; serial?: unknown }): string | undefined {
  const model = cleanMonitorText(m.model);
  if (model) return model;
  let description = typeof m.description === "string" ? m.description.trim() : "";
  const serial = typeof m.serial === "string" ? m.serial.trim() : "";
  if (serial && description.endsWith(serial)) description = description.slice(0, -serial.length);
  return cleanMonitorText(description) || undefined;
}

/** `hyprctl monitors -j` → monitores; descarta los raros. */
export function parseHyprMonitors(raw: unknown): Monitor[] {
  if (!Array.isArray(raw)) return [];
  const out: Monitor[] = [];
  for (const m of raw) {
    if (typeof m?.name !== "string" || !MONITOR_NAME.test(m.name)) continue;
    if (m.disabled === true) continue;
    const model = monitorModel(m);
    out.push({
      name: m.name,
      width: typeof m.width === "number" ? m.width : 0,
      height: typeof m.height === "number" ? m.height : 0,
      focused: m.focused === true,
      ...(model ? { model } : {}),
    });
  }
  return out;
}

export const DEFAULT_MONITOR: Monitor = { name: "", width: 0, height: 0, focused: true };

async function readAll(stream: ProcLike["stdout"]): Promise<string> {
  if (!stream || typeof stream === "number") return "";
  return new Response(stream).text();
}

/** Corre `hyprctl … monitors -j`; [] si no contesta o no es la lista. */
async function hyprMonitors(env: CaptureEnv, args: string[], timeoutMs: number): Promise<Monitor[]> {
  try {
    const proc = env.spawn(["hyprctl", ...args, "monitors", "-j"], { stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    const text = await readAll(proc.stdout);
    await proc.exited;
    clearTimeout(timer);
    return parseHyprMonitors(JSON.parse(text));
  } catch {
    return [];
  }
}

/**
 * Monitores de Hyprland; si no hay `hyprctl` (u otra cosa falla), uno solo: el predeterminado.
 * Si Hyprland se reinició, el HYPRLAND_INSTANCE_SIGNATURE heredado (p. ej. de un multiplexor que arrancó antes)
 * apunta a una instancia muerta: se le pregunta a la que está viva (`-i 0`). Sin esto, con más de un monitor
 * wf-recorder sale con "Failed to select output" y no se puede transmitir.
 */
export async function listMonitors(env: CaptureEnv = defaultCaptureEnv, timeoutMs = 2_000): Promise<Monitor[]> {
  if (!env.which("hyprctl")) return [DEFAULT_MONITOR];
  let monitors = await hyprMonitors(env, [], timeoutMs);
  if (monitors.length === 0) monitors = await hyprMonitors(env, ["-i", "0"], timeoutMs);
  return monitors.length > 0 ? monitors : [DEFAULT_MONITOR];
}

/**
 * Comando de wf-recorder: wlr-screencopy sin portal, video crudo yuv420p a 30 fps, NUT por stdout.
 * Siempre con `-D` (sin seguimiento de daño): un frame cada 1/30 s aunque la pantalla no cambie. Sin eso, con la
 * pantalla quieta no sale ningún frame: el 2026-11-17, transmitiendo un monitor casi quieto, hubo hasta 33 s sin
 * un solo cuadro (`golive.stats`, `v_idle_ms`), y a quien abría la transmisión en ese rato Discord le mostraba
 * "No se ha podido iniciar la transmisión (Error 2012)" porque no le llegaba ni un keyframe. Con el audio de la PC
 * además ffmpeg frenaría el audio (su planificador no deja que una entrada se adelante más de 100 ms a la otra).
 */
export function wfRecorderCommand(monitor: string, quality: Pick<Quality, "fps">): string[] {
  return [
    "wf-recorder",
    "-y",
    ...(monitor ? ["-o", monitor] : []),
    "-D",
    "-c",
    "rawvideo",
    "-m",
    "nut",
    "-x",
    "yuv420p",
    "-r",
    String(quality.fps),
    // Sin `-F scale=…`: con video crudo y un filtro, wf-recorder 0.6.0 saca solo el encabezado NUT (probado
    // 2026-11-08). Achica ffmpeg.
    // `pipe:1` y no `/dev/stdout`: los pipes de Bun no se pueden reabrir por path ("avio_open failed").
    "-f",
    "pipe:1",
  ];
}

/** Un frame con grim (PPM por stdout). */
export function grimCommand(monitor: string): string[] {
  return ["grim", "-t", "ppm", ...(monitor ? ["-o", monitor] : []), "-"];
}

/** Achica a la caja de la calidad manteniendo el aspecto (nunca agranda), con lados pares. */
export function scaleFilter(quality: Quality): string {
  return `scale='min(${quality.width},iw)':'min(${quality.height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
}

/** fd de ffmpeg por donde entra el audio de la PC (lo escribe pw-record). */
export const AUDIO_FD = 3;
/**
 * fd de ffmpeg por donde entra el video crudo de wf-recorder (~93 MB/s en 1080p30). Va de proceso a proceso: si
 * pasara por JS (stdin: capture.stdout), Bun lo copia en el hilo principal, el mismo que mezcla el audio de la
 * llamada.
 */
export const VIDEO_FD = 4;

/** Bitrate del Opus del audio de la PC (el mismo default que la librería). */
export const AUDIO_BITRATE_K = 128;

/**
 * Argumentos de ffmpeg: entrada por el fd 4 (wf-recorder) o por stdin (grim), H264 de baja latencia, keyframe
 * (IDR) cada 2 s, NUT por stdout.
 * Con `audio`: además PCM s16 48 kHz estéreo por el fd 3 (de pw-record) → Opus 48 kHz estéreo en el mismo NUT
 * (la librería solo acepta Opus como audio: LibavDemuxer allowedAudioCodec).
 */
export function ffmpegArgs(opts: { backend: CaptureBackend; encoder: VideoEncoder; quality: Quality; audio?: boolean }): string[] {
  const { backend, encoder, quality } = opts;
  const audioIn = opts.audio ? ["-f", "s16le", "-ar", "48000", "-ac", "2", "-i", `pipe:${AUDIO_FD}`] : [];
  const audioOut = opts.audio
    ? [
        "-c:a",
        "libopus",
        "-b:a",
        `${AUDIO_BITRATE_K}k`,
        "-ar",
        "48000",
        "-ac",
        "2",
        // El primer paquete de Opus trae pts negativo (pre-skip del encoder) y el muxer NUT lo rechaza
        // ("Negative pts not supported"); -avoid_negative_ts no alcanza con dos entradas.
        "-bsf:a",
        "setts=ts=TS-STARTPTS",
        // Que el muxer no retenga audio esperando un paquete de video (por defecto, hasta 10 s).
        "-max_interleave_delta",
        "50000",
      ]
    : [];
  const gop = String(quality.fps * KEYFRAME_SECONDS);
  const input =
    backend === "wf-recorder"
      ? ["-fflags", "nobuffer", "-flags", "low_delay", "-probesize", "32768", "-analyzeduration", "0", "-f", "nut", "-i", `pipe:${VIDEO_FD}`]
      : ["-f", "image2pipe", "-c:v", "ppm", "-framerate", String(GRIM_FPS), "-i", "pipe:0"];
  const filters = [scaleFilter(quality), `fps=${quality.fps}`, ...(encoder === "vaapi" ? ["format=nv12", "hwupload"] : ["format=yuv420p"])];
  const codec =
    encoder === "nvenc"
      ? ["-c:v", "h264_nvenc", "-preset", "p1", "-tune", "ll", "-zerolatency", "1", "-rc", "cbr", "-forced-idr", "1"]
      : encoder === "vaapi"
        ? ["-c:v", "h264_vaapi"]
        : ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-forced-idr", "1"];
  return [
    "ffmpeg",
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    ...(encoder === "vaapi" ? ["-vaapi_device", VAAPI_DEVICE] : []),
    ...input,
    ...audioIn,
    ...(opts.audio ? ["-map", "0:v:0", "-map", "1:a:0"] : ["-an"]),
    "-vf",
    filters.join(","),
    ...codec,
    "-b:v",
    `${quality.bitrateK}k`,
    "-maxrate",
    `${quality.maxrateK}k`,
    "-bufsize",
    `${Math.round(quality.bitrateK / 2)}k`,
    "-bf",
    "0",
    "-g",
    gop,
    "-keyint_min",
    gop,
    "-force_key_frames",
    `expr:gte(t,n_forced*${KEYFRAME_SECONDS})`,
    ...audioOut,
    "-flush_packets",
    "1",
    "-f",
    "nut",
    "pipe:1",
  ];
}

/** Prueba un encoder con 1 frame sintético (sin capturar nada). */
export function probeArgs(encoder: Exclude<VideoEncoder, "x264">): string[] {
  const src = ["-f", "lavfi", "-i", "color=c=black:s=256x144:d=0.1"];
  return encoder === "nvenc"
    ? ["ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "error", ...src, "-frames:v", "1", "-c:v", "h264_nvenc", "-f", "null", "-"]
    : [
        "ffmpeg",
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-vaapi_device",
        VAAPI_DEVICE,
        ...src,
        "-vf",
        "format=nv12,hwupload",
        "-frames:v",
        "1",
        "-c:v",
        "h264_vaapi",
        "-f",
        "null",
        "-",
      ];
}

async function probe(env: CaptureEnv, cmd: string[], timeoutMs: number): Promise<boolean> {
  try {
    const proc = env.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    const code = await proc.exited;
    clearTimeout(timer);
    return code === 0;
  } catch {
    return false;
  }
}

let cachedEncoder: Promise<VideoEncoder> | null = null;

/** Encoder por hardware si anda (NVENC, después VAAPI), si no libx264. Se prueba una vez por proceso. */
export function pickEncoder(env: CaptureEnv = defaultCaptureEnv, opts: { cache?: boolean; timeoutMs?: number } = {}): Promise<VideoEncoder> {
  const run = async (): Promise<VideoEncoder> => {
    const timeoutMs = opts.timeoutMs ?? 3_000;
    if (await probe(env, probeArgs("nvenc"), timeoutMs)) return "nvenc";
    if (env.exists(VAAPI_DEVICE) && (await probe(env, probeArgs("vaapi"), timeoutMs))) return "vaapi";
    return "x264";
  };
  if (opts.cache === false) return run();
  cachedEncoder ??= run();
  return cachedEncoder;
}

export interface CaptureHandle {
  /** H264 en NUT, para `playStream(…, { format: "nut" })`. */
  readonly output: Readable;
  /** Resuelve cuando la captura termina sola (no por `stop()`). */
  readonly ended: Promise<void>;
  /**
   * Con audio: true si en los primeros segundos ffmpeg sacó datos (hubo video) y pw-record y ffmpeg siguieron
   * vivos; false si alguno murió o no salió nada a tiempo (el que llama reintenta solo con video). Sin audio:
   * true enseguida.
   */
  readonly audioReady: Promise<boolean>;
  /** Pids vivos de la captura (para tests y diagnóstico). */
  pids(): number[];
  /** Mata todo y espera a que salga. Idempotente. */
  stop(): Promise<void>;
}

const KILL_GRACE_MS = 1_500;
/** Cuánto tienen que durar vivos pw-record y ffmpeg con audio antes de dar la captura por buena. */
export const AUDIO_GRACE_MS = 1_500;
/** Hasta cuándo se espera el primer dato de ffmpeg con audio (si no, no hay video: se reintenta sin audio). */
export const AUDIO_TIMEOUT_MS = 4_000;

async function killAndWait(proc: ProcLike): Promise<void> {
  if (proc.exitCode !== undefined && proc.exitCode !== null) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    // ya había salido
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const forced = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ya había salido
      }
      resolve();
    }, KILL_GRACE_MS);
  });
  await Promise.race([proc.exited.then(() => {}), forced]);
  if (timer) clearTimeout(timer);
  await proc.exited.catch(() => {});
}

/** Lo último que dijo ffmpeg por stderr (sin datos de la cuenta: solo errores de medios), para el log. */
function tailStderr(proc: ProcLike): { text(): string } {
  let tail = "";
  const stream = proc.stderr;
  if (stream && typeof stream !== "number") {
    void (async () => {
      try {
        const decoder = new TextDecoder();
        for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
          tail = (tail + decoder.decode(chunk)).slice(-300);
        }
      } catch {
        // se cerró
      }
    })();
  }
  return { text: () => tail.trim() };
}

/** Un ReadableStream que pasa lo mismo que `source` y avisa con el primer chunk. */
function watchFirstChunk(source: ReadableStream<Uint8Array>, onFirst: () => void): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) return controller.close();
        onFirst();
        controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** true si llega el primer dato y los procesos siguen vivos pasado `graceMs`; false si alguno muere o se pasa el tiempo. */
function audioProbation(opts: { firstOutput: Promise<void>; procs: ProcLike[]; graceMs: number; timeoutMs: number }): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = false;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      timers.forEach(clearTimeout);
      resolve(ok);
    };
    for (const proc of opts.procs) void proc.exited.then(() => finish(false), () => finish(false));
    timers.push(setTimeout(() => finish(false), opts.timeoutMs));
    const grace = new Promise<void>((r) => timers.push(setTimeout(r, opts.graceMs)));
    void Promise.all([opts.firstOutput, grace]).then(() => finish(true));
  });
}

/**
 * Arranca captura → ffmpeg. Con wf-recorder, wf-recorder escribe directo en el fd 4 de ffmpeg (sin pasar por
 * JS); con grim se saca un frame por vez en JS (un proceso `grim` corto por frame) y se escribe en su stdin.
 * Con `audio`, pw-record (ver desktop-audio.ts) escribe directo en el fd 3 de ffmpeg, sin pasar por JS. Si
 * pw-record o wf-recorder no arrancan, tira (y no deja nada vivo): el que llama reintenta sin audio.
 */
export function startCapture(opts: {
  backend: CaptureBackend;
  encoder: VideoEncoder;
  monitor: string;
  quality: Quality;
  env?: CaptureEnv;
  audio?: boolean;
  /** De dónde sale el audio: la PC (pw-record, por defecto) o silencio (prueba `ZCORD_GOLIVE_AUDIO=silence`). */
  audioSource?: "pc" | "silence";
  audioGraceMs?: number;
  audioTimeoutMs?: number;
}): CaptureHandle {
  const env = opts.env ?? defaultCaptureEnv;
  if (!isValidMonitorName(opts.monitor)) throw new Error("monitor inválido");
  let stopping = false;
  let current: ProcLike | null = null;
  const procs: ProcLike[] = [];
  const track = (proc: ProcLike): ProcLike => {
    procs.push(proc);
    void proc.exited.then(
      () => procs.splice(procs.indexOf(proc), 1),
      () => procs.splice(procs.indexOf(proc), 1),
    );
    return proc;
  };

  let capture: ProcLike | null = null;
  let ffmpeg: ProcLike;
  let loop: Promise<void> = Promise.resolve();
  let recorder: ProcLike | null = null;
  let linker: AudioLinker | null = null;
  const audio = opts.audio === true;
  const ffArgs = ffmpegArgs(opts);
  const fd3 = audio ? { fd3: "pipe" as const } : {};
  /** Se cortó la captura de video (wf-recorder salió solo): lo que muera después no es un corte del audio. */
  let videoEnded = false;

  /** Nuestros extremos de los pipes extra de ffmpeg que todavía no se cerraron (cada uno se cierra una sola vez). */
  const ours = new Set<number>();
  const adoptFfmpegFds = (): void => {
    for (const n of [AUDIO_FD, VIDEO_FD]) {
      const fd = ffmpeg.stdio?.[n];
      if (typeof fd === "number") ours.add(fd);
    }
  };
  const release = (fd: number): void => {
    if (!ours.delete(fd)) return;
    try {
      closeSync(fd);
    } catch {
      // ya cerrado
    }
  };

  /**
   * Arranca `cmd` escribiendo directo en el fd `n` de ffmpeg. Después cierra nuestra copia de ese extremo: si
   * quedara abierta, ffmpeg nunca vería el fin de esa entrada. Si no se puede, mata lo que ya arrancó, cierra
   * los extremos que queden y tira.
   */
  const feed = (n: number, cmd: string[]): ProcLike => {
    const fd = ffmpeg.stdio?.[n];
    try {
      if (typeof fd !== "number") throw new Error(`ffmpeg sin fd ${n}`);
      return track(env.spawn(cmd, { stdin: "ignore", stdout: fd, stderr: "ignore" }));
    } catch (error) {
      stopping = true;
      for (const proc of procs) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ya había salido
        }
      }
      for (const other of [...ours]) release(other);
      throw error;
    } finally {
      if (typeof fd === "number") release(fd);
    }
  };

  /** pw-record (o el silencio de prueba) → fd 3 de ffmpeg. Si no se puede, mata lo que ya arrancó y tira. */
  const attachAudio = (): void => {
    if (!audio) return;
    const silence = opts.audioSource === "silence";
    const rec = feed(AUDIO_FD, silence ? silenceAudioCommand() : desktopAudioCommand());
    recorder = rec;
    // Con silencio no hay nada que enlazar: no corre nada de PipeWire.
    if (!silence) linker = startAudioLinker({ env, recorderPid: rec.pid });
    // Sin audio la librería frena el video esperándolo (lo sincroniza contra el audio): mejor cortar.
    void rec.exited.then(
      (code) => {
        if (stopping || videoEnded) return;
        log.warn("golive.audio-ended", { close_code: code });
        try {
          ffmpeg.kill("SIGTERM");
        } catch {
          // ya había salido
        }
      },
      () => {},
    );
  };

  if (opts.backend === "wf-recorder") {
    ffmpeg = track(env.spawn(ffArgs, { stdin: "ignore", stdout: "pipe", stderr: "pipe", ...fd3, fd4: "pipe" }));
    adoptFfmpegFds();
    const video = feed(VIDEO_FD, wfRecorderCommand(opts.monitor, opts.quality));
    capture = video;
    attachAudio();
    // Sin audio, ffmpeg ve el fin del video y termina solo. Con audio no: se queda esperando el audio y la
    // transmisión queda congelada (`ended` no llega nunca). Se corta a mano.
    if (audio) {
      void video.exited.then(
        (code) => {
          if (stopping) return;
          videoEnded = true;
          log.warn("golive.video-ended", { close_code: code });
          for (const proc of [ffmpeg, recorder]) {
            try {
              proc?.kill("SIGTERM");
            } catch {
              // ya había salido
            }
          }
        },
        () => {},
      );
    }
  } else {
    ffmpeg = track(env.spawn(ffArgs, { stdin: "pipe", stdout: "pipe", stderr: "pipe", ...fd3 }));
    adoptFfmpegFds();
    attachAudio();
    const sink = ffmpeg.stdin && typeof ffmpeg.stdin !== "number" ? ffmpeg.stdin : null;
    loop = (async () => {
      let failures = 0;
      while (!stopping && sink) {
        const grim = track(env.spawn(grimCommand(opts.monitor), { stdin: "ignore", stdout: "pipe", stderr: "ignore" }));
        current = grim;
        const frame = new Uint8Array(await new Response(grim.stdout as ReadableStream<Uint8Array>).arrayBuffer().catch(() => new ArrayBuffer(0)));
        const code = await grim.exited.catch(() => 1);
        current = null;
        if (stopping) break;
        if (code !== 0 || frame.byteLength === 0) {
          failures += 1;
          if (failures >= 3) break;
          continue;
        }
        failures = 0;
        try {
          await sink.write(frame);
          await sink.flush?.();
        } catch {
          break;
        }
      }
      try {
        await sink?.end?.();
      } catch {
        // ffmpeg ya había salido
      }
    })();
  }

  const stderr = tailStderr(ffmpeg);
  const ffOut = ffmpeg.stdout && typeof ffmpeg.stdout !== "number" ? ffmpeg.stdout : null;
  let markFirstOutput = (): void => {};
  const firstOutput = new Promise<void>((resolve) => (markFirstOutput = resolve));
  // Con audio se mira el primer dato sin perderlo: el ReadableStream pide un chunk apenas se crea (y lo guarda
  // para el que lea después). Sin audio, como siempre.
  const web = ffOut && audio ? watchFirstChunk(ffOut, markFirstOutput) : ffOut;
  const output = web ? Readable.fromWeb(web as unknown as import("node:stream/web").ReadableStream<Uint8Array>) : Readable.from([]);

  const ended = ffmpeg.exited.then(
    (code) => {
      if (!stopping) log.warn("golive.capture-ended", { mode: opts.backend, close_code: code, msg: stderr.text().slice(0, 160) });
    },
    () => {},
  );

  const audioReady = audio && recorder
    ? audioProbation({
        firstOutput,
        procs: capture ? [recorder, ffmpeg, capture] : [recorder, ffmpeg],
        graceMs: opts.audioGraceMs ?? AUDIO_GRACE_MS,
        timeoutMs: opts.audioTimeoutMs ?? AUDIO_TIMEOUT_MS,
      })
    : Promise.resolve(true);

  let stopped: Promise<void> | null = null;
  return {
    output,
    audioReady,
    ended: ended.then(() => {
      if (stopping) return new Promise<void>(() => {});
    }),
    pids: () => procs.map((p) => p.pid),
    stop(): Promise<void> {
      stopped ??= (async () => {
        stopping = true;
        output.destroy();
        const live = current;
        const rec: ProcLike | null = recorder;
        await Promise.all([
          capture ? killAndWait(capture) : null,
          live ? killAndWait(live) : null,
          rec ? killAndWait(rec) : null,
          killAndWait(ffmpeg),
          linker?.stop(),
        ]);
        await loop;
        // un grim que arrancó justo mientras parábamos
        await Promise.all([...procs].map((p) => killAndWait(p)));
      })();
      return stopped;
    },
  };
}
