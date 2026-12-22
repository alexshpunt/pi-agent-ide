import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { MediaDecodeError, MediaSourceError } from "./contract.ts";
import { runTool } from "./process.ts";

const MEDIA_FORMAT_WHITELIST =
  "aac,ac3,aiff,alac,amr,ape,asf,avi,caf,flac,flv,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mp3,mpeg,mpegts,ogg,wav,wv";

export interface MediaMetadataOptions {
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  readonly ffprobePath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface MediaProbeStream {
  readonly codec: string | null;
  readonly durationSeconds: number | null;
  readonly startSeconds: number | null;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly fps?: number | null;
  readonly channels?: number | null;
  readonly sampleRate?: number | null;
}

export interface MediaMetadata {
  readonly source: string;
  readonly container: string | null;
  readonly durationSeconds: number | null;
  readonly startSeconds: number;
  readonly sizeBytes: number | null;
  readonly bitRate: number | null;
  readonly video: MediaProbeStream | null;
  readonly audio: MediaProbeStream | null;
}

interface ProbeStreamData {
  readonly codec_type?: string;
  readonly codec_name?: string;
  readonly width?: number;
  readonly height?: number;
  readonly r_frame_rate?: string;
  readonly avg_frame_rate?: string;
  readonly channels?: number;
  readonly sample_rate?: string;
  readonly duration?: string;
  readonly start_time?: string;
  readonly disposition?: { readonly attached_pic?: number };
}
interface ProbeData {
  readonly format?: {
    readonly format_name?: string;
    readonly duration?: string;
    readonly start_time?: string;
    readonly size?: string;
    readonly bit_rate?: string;
  };
  readonly streams?: readonly ProbeStreamData[];
}

/** Read container and stream metadata without decoding frames or audio. */
export async function probeMediaMetadata(
  source: string,
  options: MediaMetadataOptions = {},
): Promise<MediaMetadata> {
  const cwd = options.cwd ?? process.cwd();
  const sourcePath = source.startsWith("~/")
    ? join(homedir(), source.slice(2))
    : resolve(cwd, source);
  let info;
  try {
    info = await stat(sourcePath);
  } catch (error) {
    throw new MediaSourceError(`Media source does not exist: ${sourcePath}`, { cause: error });
  }
  if (!info.isFile()) throw new MediaSourceError(`Expected a regular media file: ${sourcePath}`);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const result = await runTool(
    options.ffprobePath ?? "ffprobe",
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
      env: options.env ?? process.env,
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
  const streams = data.streams ?? [];
  const videoStream = streams.find(
    (stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1,
  );
  const audioStream = streams.find((stream) => stream.codec_type === "audio");
  return {
    source: sourcePath,
    container: data.format?.format_name ?? null,
    durationSeconds: finite(data.format?.duration),
    startSeconds: finite(data.format?.start_time) ?? 0,
    sizeBytes: finite(data.format?.size) ?? info.size,
    bitRate: finite(data.format?.bit_rate),
    video: videoStream
      ? {
          codec: videoStream.codec_name ?? null,
          durationSeconds: finite(videoStream.duration),
          startSeconds: finite(videoStream.start_time),
          width: videoStream.width ?? null,
          height: videoStream.height ?? null,
          fps: parseRate(videoStream.avg_frame_rate) ?? parseRate(videoStream.r_frame_rate),
        }
      : null,
    audio: audioStream
      ? {
          codec: audioStream.codec_name ?? null,
          durationSeconds: finite(audioStream.duration),
          startSeconds: finite(audioStream.start_time),
          channels: audioStream.channels ?? null,
          sampleRate: finite(audioStream.sample_rate),
        }
      : null,
  };
}

function finite(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function parseRate(value: string | undefined): number | null {
  if (!value) return null;
  const [numerator, denominator] = value.split("/");
  const top = Number(numerator);
  const bottom = denominator === undefined ? 1 : Number(denominator);
  if (!Number.isFinite(top) || !Number.isFinite(bottom) || bottom === 0) return null;
  const rate = top / bottom;
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}
