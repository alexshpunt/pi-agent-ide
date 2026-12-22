import { MediaDecodeError } from "./contract.ts";
import { runTool } from "./process.ts";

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

/** Container and stream facts of a local file, without decoding it. */
export async function runFfprobe(
  path: string,
  options: {
    readonly ffprobePath: string;
    readonly env: NodeJS.ProcessEnv;
    readonly signal: AbortSignal;
  },
): Promise<ProbeData> {
  const result = await runTool(
    options.ffprobePath,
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
      path,
    ],
    {
      signal: options.signal,
      env: options.env,
      toolLabel: "ffprobe",
      maxStdoutBytes: 8 * 1024 * 1024,
    },
  );
  try {
    return JSON.parse(Buffer.from(result.stdout).toString("utf8")) as ProbeData;
  } catch (error) {
    throw new MediaDecodeError(
      `ffprobe returned invalid JSON for ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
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
