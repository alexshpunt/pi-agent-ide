import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { finiteNumber, localFfprobe, mainStreams, readProbe, type FfprobeRun } from "./probe.ts";

const PROBE_TIMEOUT_MS = 15_000;

export interface MediaMetadataOptions {
  readonly signal?: AbortSignal;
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
  readonly container: string | null;
  readonly durationSeconds: number | null;
  readonly video: MediaProbeStream | null;
  readonly audio: MediaProbeStream | null;
}

/** Read container and stream metadata of already acquired bytes without decoding media. */
export async function probeMediaBytes(
  bytes: Uint8Array,
  options: MediaMetadataOptions = {},
): Promise<MediaMetadata> {
  // A file rather than a pipe: ffprobe has to seek to an index at the end of an MP4.
  const directory = await mkdtemp(join(tmpdir(), "pi-agent-media-probe-"));
  try {
    const path = join(directory, "source");
    await writeFile(path, bytes);
    return await probeMediaFile(path, options);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Read container and stream metadata of a local file without loading or decoding it. */
export function probeMediaFile(
  path: string,
  options: MediaMetadataOptions = {},
): Promise<MediaMetadata> {
  return probeMediaWith(localFfprobe(path, "ffprobe", process.env), path, options);
}

/**
 * The same for a file `run` probes, such as one on another machine; `name` is how errors call it.
 * The same deadline applies.
 */
export async function probeMediaWith(
  run: FfprobeRun,
  name: string,
  options: MediaMetadataOptions = {},
): Promise<MediaMetadata> {
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const data = await readProbe(run, name, signal).catch((error: unknown) => {
    // A run can fail its own way when the signal stops it; report why it was stopped.
    signal.throwIfAborted();
    throw error;
  });

  const { video, audio } = mainStreams(data);
  return {
    container: data.format?.format_name ?? null,
    durationSeconds: finiteNumber(data.format?.duration) ?? null,
    video: video
      ? {
          codec: video.codec_name ?? null,
          durationSeconds: finiteNumber(video.duration) ?? null,
          startSeconds: finiteNumber(video.start_time) ?? null,
          width: video.width ?? null,
          height: video.height ?? null,
          fps: parseRate(video.avg_frame_rate) ?? parseRate(video.r_frame_rate),
        }
      : null,
    audio: audio
      ? {
          codec: audio.codec_name ?? null,
          durationSeconds: finiteNumber(audio.duration) ?? null,
          startSeconds: finiteNumber(audio.start_time) ?? null,
          channels: audio.channels ?? null,
          sampleRate: finiteNumber(audio.sample_rate) ?? null,
        }
      : null,
  };
}

/** A rate as ffprobe writes it, such as `30000/1001`; null when unknown. */
function parseRate(value: string | undefined): number | null {
  if (!value) return null;
  const [numerator, denominator] = value.split("/");
  const rate = Number(numerator) / Number(denominator ?? 1);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}
