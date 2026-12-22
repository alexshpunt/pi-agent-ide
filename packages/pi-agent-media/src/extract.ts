import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { WebAcquisitionLimitError, acquireWebBytes } from "pi-agent-web/api/acquire";

import {
  MediaDecodeError,
  MediaDecodeTimeoutError,
  MediaDownloadLimitError,
  MediaDownloadTimeoutError,
  MediaOutputLimitError,
  MediaSourceError,
  type MediaAudioClip,
  type MediaCoverage,
  type MediaExtraction,
  type MediaExtractionOptions,
  type MediaFrame,
  type MediaGap,
  type MediaGapReason,
  type MediaRequest,
} from "./contract.ts";
import { runTool } from "./process.ts";

const DEFAULT_MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_DECODE_TIME_MS = 45_000;
const DEFAULT_MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_DURATION_SECONDS = 300;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const MIN_MP3_BYTES = 400;
const EPSILON = 1e-6;

const MEDIA_FORMAT_WHITELIST =
  "aac,ac3,aiff,alac,amr,ape,asf,avi,caf,flac,flv,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mp3,mpeg,mpegts,ogg,wav,wv";
const DEFAULT_MAX_FRAME_EDGE = 512;

interface Settings {
  readonly cwd: string;
  readonly signal?: AbortSignal;
  readonly maxDownloadBytes: number;
  readonly maxDecodeTimeMs: number;
  readonly maxOutputBytes: number;
  readonly maxDurationSeconds: number;
  readonly maxFrames: number | undefined;
  readonly maxFrameEdge: number;
  readonly downloadTimeoutMs: number;
  readonly tempDirectory: string;
  readonly ffmpegPath: string;
  readonly ffprobePath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetch?: typeof globalThis.fetch;
}

interface StreamTiming {
  readonly startSeconds: number;
  readonly endSeconds: number | undefined;
}

interface MediaProbe {
  readonly formatStartSeconds: number;
  readonly fileEndSeconds: number | undefined;
  readonly video: StreamTiming | undefined;
  readonly audio: StreamTiming | undefined;
}

interface ProbeStream {
  readonly codec_type?: string;
  readonly start_time?: string;
  readonly duration?: string;
  readonly disposition?: { readonly attached_pic?: number };
}

interface ProbeData {
  readonly format?: { readonly start_time?: string; readonly duration?: string };
  readonly streams?: readonly ProbeStream[];
}

/** Extract frames and audio of one interval from a local file or direct HTTP(S) URL. */
export async function extractMedia(
  request: MediaRequest,
  options: MediaExtractionOptions = {},
): Promise<MediaExtraction> {
  validateRequest(request);
  const settings = resolveSettings(options);
  const tempRoot = settings.tempDirectory;
  await mkdir(tempRoot, { recursive: true });
  const tempDir = await mkdtemp(join(tempRoot, "pi-agent-media-"));

  let deadline: DecodeDeadline | undefined;
  try {
    settings.signal?.throwIfAborted();
    const sourcePath = await resolveSource(request.source, settings, tempDir);
    deadline = createDecodeDeadline(settings.signal, settings.maxDecodeTimeMs);

    const probe = await probeMedia(sourcePath, settings, deadline.signal);
    const effectiveDuration = Math.min(request.durationSeconds, settings.maxDurationSeconds);
    const budgetTruncated = effectiveDuration < request.durationSeconds - EPSILON;
    const effectiveEnd = request.startSeconds + effectiveDuration;
    const sampling = sampleRate(request, effectiveEnd, probe, settings.maxFrames);
    const expectedFrameCount =
      sampling === null
        ? 0
        : Math.min(
            settings.maxFrames ?? Number.POSITIVE_INFINITY,
            Math.max(0, Math.ceil(effectiveDuration * sampling - 1e-9)),
          );
    const gaps: MediaGap[] = [];
    const addGap = (media: MediaGap["media"], reason: MediaGapReason): void => {
      if (!gaps.some((gap) => gap.media === media && gap.reason === reason)) {
        gaps.push({ media, reason });
      }
    };

    if (probe.video === undefined) addGap("frames", "no video track");
    if (probe.audio === undefined) addGap("audio", "no audio track");

    let frames: MediaFrame[] = [];
    if (sampling === null) {
      // Frames were not requested.
    } else if (probe.video !== undefined) {
      const framesDir = join(tempDir, "frames");
      await mkdir(framesDir, { recursive: true });
      frames = await decodeFrames({
        sourcePath,
        probe,
        requestStart: request.startSeconds,
        effectiveDuration,
        fps: sampling,
        expectedFrameCount,
        framesDir,
        settings,
        signal: deadline.signal,
      });
      const videoEnd = probe.video.endSeconds ?? probe.fileEndSeconds;
      if (probe.video.startSeconds > request.startSeconds + EPSILON) {
        addGap("frames", "stream starts later");
      }
      if (videoEnd !== undefined && effectiveEnd > videoEnd + EPSILON) {
        addGap("frames", "end of file");
      }
      if (budgetTruncated) addGap("frames", "budget");
    }

    let audio: MediaAudioClip | null = null;
    if (probe.audio !== undefined) {
      const audioEnd = probe.audio.endSeconds ?? probe.fileEndSeconds;
      const overlapStart = Math.max(request.startSeconds, probe.audio.startSeconds);
      const overlapEnd = Math.min(effectiveEnd, audioEnd ?? effectiveEnd);
      if (overlapEnd > overlapStart + EPSILON) {
        const framesBytes = frames.reduce((sum, frame) => sum + frame.bytes.length, 0);
        const remainingOutputBytes = settings.maxOutputBytes - framesBytes;
        if (remainingOutputBytes <= 0) {
          throw new MediaOutputLimitError(settings.maxOutputBytes);
        }
        audio = await decodeAudio({
          sourcePath,
          formatStartSeconds: probe.formatStartSeconds,
          requestStart: request.startSeconds,
          effectiveDuration,
          audibleStartSeconds: overlapStart,
          audibleEndSeconds: overlapEnd,
          remainingOutputBytes,
          settings,
          signal: deadline.signal,
        });
        if (audio === null) addGap("audio", "too short");
      }
      if (probe.audio.startSeconds > request.startSeconds + EPSILON) {
        addGap("audio", "stream starts later");
      }
      if (audioEnd !== undefined && effectiveEnd > audioEnd + EPSILON) {
        addGap("audio", "end of file");
      }
      if (budgetTruncated) addGap("audio", "budget");
      if (audio === null && overlapEnd <= overlapStart + EPSILON) {
        if (audioEnd !== undefined && request.startSeconds >= audioEnd - EPSILON) {
          addGap("audio", "end of file");
        }
      }
    }

    const framesBytes = frames.reduce((sum, frame) => sum + frame.bytes.length, 0);
    const totalBytes = framesBytes + (audio?.bytes.length ?? 0);
    if (totalBytes > settings.maxOutputBytes) {
      throw new MediaOutputLimitError(settings.maxOutputBytes);
    }

    const coverage = buildCoverage(request, frames, audio, gaps, {
      expectedFrameCount,
      fps: sampling,
      fileSeconds: probe.fileEndSeconds ?? null,
    });
    return {
      request: {
        source: request.source,
        startSeconds: request.startSeconds,
        durationSeconds: request.durationSeconds,
        ...(request.fps !== undefined && { fps: request.fps }),
      },
      frames,
      audio,
      coverage,
    };
  } finally {
    deadline?.dispose();
    await rm(tempDir, { recursive: true, force: true });
  }
}

/** Null when frames are not requested. */
function sampleRate(
  request: MediaRequest,
  effectiveEnd: number,
  probe: MediaProbe,
  maxFrames: number | undefined,
): number | null {
  if (request.fps === undefined) return null;
  if (maxFrames === undefined) return request.fps;
  const videoEnd = probe.video?.endSeconds ?? probe.fileEndSeconds ?? effectiveEnd;
  const videoStart = Math.max(request.startSeconds, probe.video?.startSeconds ?? 0);
  const sampled = Math.min(effectiveEnd, videoEnd) - videoStart;
  if (sampled * request.fps <= maxFrames + EPSILON) return request.fps;
  return maxFrames / sampled;
}

function validateRequest(request: MediaRequest): void {
  if (typeof request.source !== "string" || request.source.trim().length === 0) {
    throw new MediaSourceError("Media source must be a non-empty path or URL");
  }
  if (!Number.isFinite(request.startSeconds) || request.startSeconds < 0) {
    throw new RangeError("startSeconds must be a non-negative finite number");
  }
  if (!Number.isFinite(request.durationSeconds) || request.durationSeconds <= 0) {
    throw new RangeError("durationSeconds must be a positive finite number");
  }
  if (request.fps !== undefined && (!Number.isFinite(request.fps) || request.fps <= 0)) {
    throw new RangeError("fps must be a positive finite number when provided");
  }
}

function resolveSettings(options: MediaExtractionOptions): Settings {
  const positive = (value: number, name: string): number => {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`${name} must be a positive finite number`);
    }
    return value;
  };
  return {
    cwd: options.cwd ?? process.cwd(),
    ...(options.signal !== undefined && { signal: options.signal }),
    maxDownloadBytes: positive(
      options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES,
      "maxDownloadBytes",
    ),
    maxDecodeTimeMs: positive(
      options.maxDecodeTimeMs ?? DEFAULT_MAX_DECODE_TIME_MS,
      "maxDecodeTimeMs",
    ),
    maxOutputBytes: positive(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, "maxOutputBytes"),
    maxDurationSeconds: positive(
      options.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS,
      "maxDurationSeconds",
    ),
    maxFrames:
      options.maxFrames === undefined ? undefined : positive(options.maxFrames, "maxFrames"),
    maxFrameEdge: positive(options.maxFrameEdge ?? DEFAULT_MAX_FRAME_EDGE, "maxFrameEdge"),
    downloadTimeoutMs: positive(
      options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS,
      "downloadTimeoutMs",
    ),
    tempDirectory: options.tempDirectory ?? tmpdir(),
    ffmpegPath: options.ffmpegPath ?? "ffmpeg",
    ffprobePath: options.ffprobePath ?? "ffprobe",
    env: options.env ?? process.env,
    ...(options.fetch !== undefined && { fetch: options.fetch }),
  };
}

async function resolveSource(source: string, settings: Settings, tempDir: string): Promise<string> {
  if (/^https?:\/\//iu.test(source)) {
    let acquired;
    try {
      acquired = await acquireWebBytes(source, {
        ...(settings.signal !== undefined && { signal: settings.signal }),
        timeoutMs: settings.downloadTimeoutMs,
        maxBytes: settings.maxDownloadBytes,
        ...(settings.fetch !== undefined && { fetch: settings.fetch }),
      });
    } catch (error) {
      if (error instanceof WebAcquisitionLimitError) {
        throw new MediaDownloadLimitError(settings.maxDownloadBytes);
      }
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new MediaDownloadTimeoutError(settings.downloadTimeoutMs);
      }
      throw error;
    }
    settings.signal?.throwIfAborted();
    const path = join(tempDir, "source");
    await writeFile(path, acquired.bytes);
    settings.signal?.throwIfAborted();
    return path;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(source)) {
    throw new MediaSourceError(
      `Unsupported media source: ${source}. Use a local path or a direct HTTP(S) URL.`,
    );
  }
  const path = source.startsWith("~/")
    ? join(homedir(), source.slice(2))
    : resolve(settings.cwd, source);
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    throw new MediaSourceError(`Media source does not exist: ${path}`, { cause: error });
  }
  if (!info.isFile()) throw new MediaSourceError(`Expected a regular media file: ${path}`);
  return path;
}

async function probeMedia(
  sourcePath: string,
  settings: Settings,
  signal: AbortSignal,
): Promise<MediaProbe> {
  const result = await runTool(
    settings.ffprobePath,
    [
      "-v",
      "error",
      "-hide_banner",
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      MEDIA_FORMAT_WHITELIST,
      "-of",
      "json",
      "-show_format",
      "-show_streams",
      sourcePath,
    ],
    {
      signal,
      env: settings.env,
      toolLabel: "ffprobe",
      maxStdoutBytes: 8 * 1024 * 1024,
    },
  );
  let data: ProbeData;
  try {
    data = JSON.parse(Buffer.from(result.stdout).toString("utf8")) as ProbeData;
  } catch (error) {
    throw new MediaDecodeError(
      `ffprobe returned invalid JSON for ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const formatStartSeconds = finiteNumber(data.format?.start_time) ?? 0;
  const formatDuration = finiteNumber(data.format?.duration);
  const streams = data.streams ?? [];
  const videoStream = streams.find(
    (stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1,
  );
  const audioStream = streams.find((stream) => stream.codec_type === "audio");
  const video =
    videoStream === undefined
      ? undefined
      : relativeTiming(videoStream, formatStartSeconds, formatDuration);
  const audio =
    audioStream === undefined
      ? undefined
      : relativeTiming(audioStream, formatStartSeconds, formatDuration);
  const ends = [formatDuration, video?.endSeconds, audio?.endSeconds].filter(
    (value): value is number => value !== undefined && Number.isFinite(value),
  );
  const fileEndSeconds = ends.length > 0 ? Math.max(...ends) : undefined;
  return { formatStartSeconds, fileEndSeconds, video, audio };
}

function relativeTiming(
  stream: ProbeStream,
  formatStartSeconds: number,
  fallbackEnd: number | undefined,
): StreamTiming {
  const absoluteStart = finiteNumber(stream.start_time);
  const startSeconds = absoluteStart === undefined ? 0 : absoluteStart - formatStartSeconds;
  const duration = finiteNumber(stream.duration);
  const endSeconds = duration !== undefined ? startSeconds + duration : fallbackEnd;
  return { startSeconds, endSeconds };
}

interface DecodeFramesInput {
  readonly sourcePath: string;
  readonly probe: MediaProbe;
  readonly requestStart: number;
  readonly effectiveDuration: number;
  readonly fps: number;
  readonly expectedFrameCount: number;
  readonly framesDir: string;
  readonly settings: Settings;
  readonly signal: AbortSignal;
}

async function decodeFrames(input: DecodeFramesInput): Promise<MediaFrame[]> {
  if (input.expectedFrameCount === 0) return [];
  const edge = Math.floor(input.settings.maxFrameEdge);
  const frameScale =
    `scale='min(${edge},iw)':'min(${edge},ih)':` +
    "force_original_aspect_ratio=decrease:force_divisible_by=2";
  const absStart = input.probe.formatStartSeconds + input.requestStart;
  const absEnd = absStart + input.effectiveDuration;
  const start = fixed(absStart);
  const end = fixed(absEnd);
  const fps = fixed(input.fps);
  // Select the first source frame at or after each sampling grid time without
  // changing PTS, so showinfo reports the real frame PTS rather than the grid.
  const select =
    `select='if(isnan(prev_selected_t),gte(t,${start}),` +
    `gte(t,${start}+(floor((prev_selected_t-${start})*${fps}+0.000001)+1)/${fps}))` +
    `*lt(t,${end})'`;
  const { stderr } = await runTool(
    input.settings.ffmpegPath,
    [
      "-nostdin",
      "-hide_banner",
      "-nostats",
      "-v",
      "info",
      "-y",
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      MEDIA_FORMAT_WHITELIST,
      "-ss",
      fixed(input.requestStart),
      "-t",
      fixed(input.effectiveDuration),
      "-copyts",
      "-i",
      input.sourcePath,
      "-map",
      "0:V:0",
      "-vf",
      `${select},${frameScale},showinfo`,
      "-frames:v",
      String(input.expectedFrameCount),
      "-fps_mode",
      "passthrough",
      "-map_metadata",
      "-1",
      "-q:v",
      "4",
      join(input.framesDir, "%05d.jpg"),
    ],
    {
      signal: input.signal,
      env: input.settings.env,
      toolLabel: "ffmpeg",
    },
  );
  const files = (await readdir(input.framesDir)).filter((name) => name.endsWith(".jpg")).sort();
  const ptsTimes = parseShowinfoPts(stderr);
  if (ptsTimes.length !== files.length) {
    throw new MediaDecodeError(
      `ffmpeg returned ${files.length} frames but reported ${ptsTimes.length} frame timestamps`,
    );
  }

  const frames: MediaFrame[] = [];
  let bytesTotal = 0;
  for (const [index, file] of files.entries()) {
    const bytes = new Uint8Array(await readFile(join(input.framesDir, file)));
    bytesTotal += bytes.length;
    if (bytesTotal > input.settings.maxOutputBytes) {
      throw new MediaOutputLimitError(input.settings.maxOutputBytes);
    }
    const ptsTime = ptsTimes[index];
    if (ptsTime === undefined) {
      throw new MediaDecodeError(`ffmpeg did not report a timestamp for frame ${index}`);
    }
    const ptsSeconds = ptsTime - input.probe.formatStartSeconds;
    const sampleIndex = Math.max(
      0,
      Math.floor((ptsSeconds - input.requestStart) * input.fps + EPSILON),
    );
    const sampleTimeSeconds = input.requestStart + sampleIndex / input.fps;
    frames.push({
      index,
      sampleTimeSeconds,
      ptsSeconds,
      ptsOffsetSeconds: ptsSeconds - sampleTimeSeconds,
      mediaType: "image/jpeg",
      bytes,
    });
  }
  return frames;
}

function parseShowinfoPts(stderr: string): number[] {
  const values: number[] = [];
  const pattern = /\[Parsed_showinfo[^\]]*\]\s+n:\s*\d+\s+pts:\s*-?\d+\s+pts_time:([^\s]+)/gu;
  for (const match of stderr.matchAll(pattern)) {
    const value = Number(match[1]);
    if (!Number.isFinite(value)) {
      throw new MediaDecodeError(`ffmpeg reported an invalid frame timestamp: ${match[1]}`);
    }
    values.push(value);
  }
  return values;
}

interface DecodeAudioInput {
  readonly sourcePath: string;
  readonly formatStartSeconds: number;
  readonly requestStart: number;
  readonly effectiveDuration: number;
  readonly audibleStartSeconds: number;
  readonly audibleEndSeconds: number;
  readonly remainingOutputBytes: number;
  readonly settings: Settings;
  readonly signal: AbortSignal;
}

async function decodeAudio(input: DecodeAudioInput): Promise<MediaAudioClip | null> {
  const clipStartSeconds = input.requestStart;
  const clipEndSeconds = input.audibleEndSeconds;
  const clipDurationSeconds = clipEndSeconds - clipStartSeconds;
  if (clipDurationSeconds <= EPSILON) return null;

  const absStart = input.formatStartSeconds + input.requestStart;
  const filter =
    `asetpts=PTS-${fixed(absStart)}/TB,` +
    `atrim=start=0:end=${fixed(clipDurationSeconds)},` +
    "aresample=async=1:first_pts=0";
  const result = await runTool(
    input.settings.ffmpegPath,
    [
      "-nostdin",
      "-hide_banner",
      "-nostats",
      "-v",
      "error",
      "-y",
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      MEDIA_FORMAT_WHITELIST,
      "-ss",
      fixed(input.requestStart),
      "-t",
      fixed(input.effectiveDuration),
      "-copyts",
      "-i",
      input.sourcePath,
      "-map",
      "0:a:0",
      "-map_metadata",
      "-1",
      "-af",
      filter,
      "-ac",
      "2",
      "-ar",
      "44100",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      "-f",
      "mp3",
      "pipe:1",
    ],
    {
      signal: input.signal,
      env: input.settings.env,
      toolLabel: "ffmpeg",
      maxStdoutBytes: input.remainingOutputBytes,
      stdoutLimitBytes: input.settings.maxOutputBytes,
    },
  );
  if (result.stdout.length < MIN_MP3_BYTES) return null;
  const audibleStartSeconds =
    input.audibleStartSeconds < clipEndSeconds ? input.audibleStartSeconds : null;
  return {
    mediaType: "audio/mpeg",
    bytes: result.stdout,
    startSeconds: clipStartSeconds,
    endSeconds: clipEndSeconds,
    durationSeconds: clipDurationSeconds,
    audibleStartSeconds,
    audibleEndSeconds: clipEndSeconds,
  };
}

function buildCoverage(
  request: MediaRequest,
  frames: readonly MediaFrame[],
  audio: MediaAudioClip | null,
  gaps: readonly MediaGap[],
  sampled: { expectedFrameCount: number; fps: number | null; fileSeconds: number | null },
): MediaCoverage {
  const starts: number[] = [];
  const ends: number[] = [];
  const firstFrame = frames[0];
  const lastFrame = frames.at(-1);
  if (firstFrame !== undefined && lastFrame !== undefined) {
    starts.push(firstFrame.sampleTimeSeconds);
    ends.push(lastFrame.sampleTimeSeconds);
  }
  if (audio !== null) {
    starts.push(audio.startSeconds);
    ends.push(audio.endSeconds);
  }
  return {
    requested: {
      source: request.source,
      startSeconds: request.startSeconds,
      durationSeconds: request.durationSeconds,
      fps: request.fps ?? null,
    },
    decoded: {
      startSeconds: starts.length > 0 ? Math.min(...starts) : null,
      endSeconds: ends.length > 0 ? Math.max(...ends) : null,
      frameCount: frames.length,
      expectedFrameCount: sampled.expectedFrameCount,
      fps: sampled.fps,
      fileSeconds: sampled.fileSeconds,
      audioSeconds: audio?.durationSeconds ?? 0,
      audioStartSeconds: audio?.audibleStartSeconds ?? null,
      audioEndSeconds: audio?.audibleEndSeconds ?? null,
    },
    gaps,
  };
}

interface DecodeDeadline {
  readonly signal: AbortSignal;
  dispose(): void;
}

function createDecodeDeadline(parent: AbortSignal | undefined, timeoutMs: number): DecodeDeadline {
  const controller = new AbortController();
  const abortFromParent = (): void => {
    controller.abort(
      parent?.reason instanceof Error
        ? parent.reason
        : new DOMException("The operation was aborted", "AbortError"),
    );
  };
  const timer = setTimeout(() => {
    controller.abort(new MediaDecodeTimeoutError(timeoutMs));
  }, timeoutMs);
  timer.unref();

  if (parent?.aborted === true) abortFromParent();
  else parent?.addEventListener("abort", abortFromParent, { once: true });

  return {
    signal: controller.signal,
    dispose(): void {
      clearTimeout(timer);
      parent?.removeEventListener("abort", abortFromParent);
    },
  };
}

function finiteNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function fixed(value: number): string {
  const text = value.toFixed(9);
  return text.replace(/\.?0+$/u, "") || "0";
}
