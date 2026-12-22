import { MediaDecodeError } from "./contract.ts";
import { runTool, toolFailure } from "./process.ts";

/** Container formats the tools may open; playlists and other referencing formats are left out. */
export const MEDIA_FORMAT_WHITELIST =
  "aac,ac3,aiff,alac,amr,ape,asf,avi,caf,flac,flv,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mp3,mpeg,mpegts,ogg,wav,wv";

export interface ProbeStream {
  readonly codec_type?: string;
  readonly codec_name?: string;
  readonly width?: number;
  readonly height?: number;
  readonly r_frame_rate?: string;
  readonly avg_frame_rate?: string;
  readonly channels?: number;
  readonly sample_rate?: string;
  readonly start_time?: string;
  readonly duration?: string;
  readonly disposition?: { readonly attached_pic?: number };
}

export interface ProbeData {
  readonly format?: {
    readonly format_name?: string;
    readonly start_time?: string;
    readonly duration?: string;
  };
  readonly streams?: readonly ProbeStream[];
}

/**
 * Runs `ffprobe` where the file is. `args` gets the path the file has there. The run stops when
 * `signal` aborts and may reject or report a non-zero `code` when `ffprobe` fails.
 */
export type FfprobeRun = (
  args: (path: string) => readonly string[],
  options: { readonly signal: AbortSignal; readonly maxStdoutBytes: number },
) => Promise<{ readonly stdout: Uint8Array; readonly stderr: string; readonly code: number }>;

const probeArgs = (path: string): readonly string[] => [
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
  path,
];

/** Container and stream facts of the file `run` probes; `name` is how errors call it. */
export async function readProbe(
  run: FfprobeRun,
  name: string,
  signal: AbortSignal,
): Promise<ProbeData> {
  const result = await run(probeArgs, { signal, maxStdoutBytes: 8 * 1024 * 1024 });
  if (result.code !== 0) throw toolFailure("ffprobe", `code ${result.code}`, result.stderr);
  try {
    return JSON.parse(Buffer.from(result.stdout).toString("utf8")) as ProbeData;
  } catch (error) {
    throw new MediaDecodeError(
      `ffprobe returned invalid JSON for ${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Runs `ffprobe` on this machine for a local path. */
export function localFfprobe(
  path: string,
  ffprobePath: string,
  env: NodeJS.ProcessEnv,
): FfprobeRun {
  return (args, options) =>
    runTool(ffprobePath, args(path), { ...options, env, toolLabel: "ffprobe" });
}

/** Container and stream facts of a local file, without decoding it. */
export function runFfprobe(
  path: string,
  options: {
    readonly ffprobePath: string;
    readonly env: NodeJS.ProcessEnv;
    readonly signal: AbortSignal;
  },
): Promise<ProbeData> {
  return readProbe(localFfprobe(path, options.ffprobePath, options.env), path, options.signal);
}

/** The first audio stream and the first video stream that is not a cover picture. */
export function mainStreams(data: ProbeData): {
  video: ProbeStream | undefined;
  audio: ProbeStream | undefined;
} {
  const streams = data.streams ?? [];
  return {
    video: streams.find(
      (stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1,
    ),
    audio: streams.find((stream) => stream.codec_type === "audio"),
  };
}

export function finiteNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
