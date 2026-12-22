import {
  probeMediaBytes,
  probeMediaFile,
  probeMediaWith,
  type FfprobeRun,
  type MediaMetadata,
  type MediaMetadataOptions,
  type MediaProbeStream,
} from "pi-agent-media";
import type {
  ContentConversionAttempt,
  ContentConversionContext,
  ContentConverter,
  ContentRemoteFile,
} from "pi-agent-resource";

import type { MediaToolSupport } from "./capabilities.ts";
import { seconds } from "./payload.ts";

export interface MediaRouteSupport {
  readonly route: string;
  readonly support: MediaToolSupport;
}

/**
 * `read` of an audio or video file answers with metadata, so a model never gets its bytes as text.
 * Files are recognised by content only: a name such as `.ts` says nothing about it.
 */
export function createMediaMetadataConverter(current: () => MediaRouteSupport): ContentConverter {
  const answer = async (
    source: string,
    sizeBytes: number,
    probe: (options: MediaMetadataOptions) => Promise<MediaMetadata | string>,
    context: ContentConversionContext,
  ): Promise<ContentConversionAttempt> => {
    const lines = [`Media file: ${source}`];
    try {
      const metadata = await probe(context.signal === undefined ? {} : { signal: context.signal });
      // A string says why there is nothing to describe.
      if (typeof metadata === "string") lines.push(metadata);
      else lines.push(...describe(metadata, sizeBytes, current()));
    } catch (error) {
      context.signal?.throwIfAborted();
      const reason = error instanceof Error ? error.message : String(error);
      lines.push(`${sizeBytes} bytes. Metadata unavailable: ${reason}`);
    }
    return { kind: "converted", content: [{ type: "text", text: lines.join("\n") }] };
  };

  return {
    id: "media-metadata",
    description: "Audio or video metadata; listen and watch deliver the content.",
    async tryConvert(input, context) {
      if (!isAudioOrVideo(input.bytes)) return { kind: "not-handled" };
      return answer(
        input.source,
        input.bytes.byteLength,
        (options) => probeMediaBytes(input.bytes, options),
        context,
      );
    },
    async tryConvertFile(file, context) {
      if (!isAudioOrVideo(file.head)) return { kind: "not-handled" };
      return answer(
        file.source,
        file.size,
        (options) => probeMediaFile(file.path, options),
        context,
      );
    },
    async tryConvertRemoteFile(file, context) {
      const type = mediaTypeOf(file.head);
      if (type === undefined) return { kind: "not-handled" };
      return answer(
        file.source,
        file.size,
        async (options) => {
          try {
            return await probeMediaWith(remoteFfprobe(file), file.source, options);
          } catch (error) {
            if (!(error instanceof NoRemoteFfprobe)) throw error;
            return `${type}, ${file.size} bytes. ffprobe is missing on ${file.machine}.`;
          }
        },
        context,
      );
    },
  };
}

class NoRemoteFfprobe extends Error {}

function remoteFfprobe(file: ContentRemoteFile): FfprobeRun {
  return async (args, options) => {
    const result = await file.run("ffprobe", args, {
      signal: options.signal,
      maxBytes: options.maxStdoutBytes,
    });
    if (result === undefined) throw new NoRemoteFfprobe();
    return {
      stdout: result.stdout,
      stderr: Buffer.from(result.stderr).toString("utf8"),
      code: result.exitCode,
    };
  };
}

const IMAGE_BRANDS = new Set([
  "avif",
  "avis",
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "mif1",
  "msf1",
  "crx ",
]);
const ASF_HEADER = "3026b2758e66cf11";

export function isAudioOrVideo(bytes: Uint8Array): boolean {
  return mediaTypeOf(bytes) !== undefined;
}

/** The media type of an audio or video file, from its first bytes. */
function mediaTypeOf(bytes: Uint8Array): string | undefined {
  if (bytes.length < 12) return undefined;
  const head = Buffer.from(bytes.subarray(0, 12));
  const tag = head.toString("latin1");
  if (tag.slice(4, 8) === "ftyp") {
    const brand = tag.slice(8, 12);
    if (IMAGE_BRANDS.has(brand)) return undefined;
    if (brand === "M4A ") return "audio/mp4";
    return brand === "qt  " ? "video/quicktime" : "video/mp4";
  }
  if (tag.startsWith("RIFF")) {
    if (tag.slice(8) === "WAVE") return "audio/wav";
    return tag.slice(8) === "AVI " ? "video/x-msvideo" : undefined;
  }
  if (tag.startsWith("FORM"))
    return tag.slice(8) === "AIFF" || tag.slice(8) === "AIFC" ? "audio/aiff" : undefined;
  // The first FLAC block is STREAMINFO, type 0; its top bit only says whether it is also the last.
  if (tag.startsWith("fLaC")) return ((head[4] ?? 0xff) & 0x7f) === 0 ? "audio/flac" : undefined;
  if (tag.startsWith("OggS\u0000")) return "audio/ogg";
  // Matroska and WebM share the EBML header.
  if (tag.startsWith("\u001a\u0045\u00df\u00a3")) return "video/x-matroska";
  if (tag.startsWith("FLV\u0001")) return "video/x-flv";
  if (tag.startsWith("caff\u0000\u0001")) return "audio/x-caf";
  if (tag.startsWith("#!AMR")) return "audio/amr";
  if (head.subarray(0, 8).toString("hex") === ASF_HEADER) return "video/x-ms-asf";
  if (tag.startsWith("ID3"))
    return (head[3] ?? 0xff) <= 4 && head[4] === 0 ? "audio/mpeg" : undefined;
  // A GIF also starts with G, and the image converter must keep it.
  if (tag.startsWith("GIF8")) return undefined;
  // MPEG audio and ADTS AAC frame headers.
  if (head[0] === 0xff) {
    if ([0xfb, 0xfa, 0xf3, 0xf2].includes(head[1] ?? 0)) return "audio/mpeg";
    if (head[1] === 0xf1 || head[1] === 0xf9) return "audio/aac";
  }
  return isTransportStream(bytes) ? "video/mp2t" : undefined;
}

/** MPEG-TS has only a sync byte, the letter G, so also require it to look binary. */
function isTransportStream(bytes: Uint8Array): boolean {
  return (
    bytes.length > 376 &&
    bytes[0] === 0x47 &&
    bytes[188] === 0x47 &&
    bytes[376] === 0x47 &&
    bytes.subarray(0, 376).includes(0)
  );
}

function describe(
  metadata: MediaMetadata,
  sizeBytes: number,
  current: MediaRouteSupport,
): string[] {
  const facts = [metadata.container ?? "unknown container"];
  if (metadata.durationSeconds !== null) facts.push(seconds(metadata.durationSeconds));
  facts.push(`${sizeBytes} bytes`);
  const { video, audio } = metadata;
  const { route, support } = current;
  const lines = [
    facts.join(", "),
    `Video: ${video ? stream(video) : "none"}`,
    `Audio: ${audio ? stream(audio) : "none"}`,
  ];
  lines.push("This read returns metadata only.");
  if (video)
    lines.push(
      support.watch
        ? "Use watch to see timestamped frames with the sound."
        : `Frames not delivered: ${route} cannot receive images from a tool result.`,
    );
  if (audio)
    lines.push(
      support.listen
        ? "Use listen to hear the sound."
        : `Audio not delivered: ${route} cannot receive audio from a tool result.`,
    );
  return lines;
}

function stream(value: MediaProbeStream): string {
  const parts = [value.codec ?? "unknown codec"];
  if (value.width != null && value.height != null) parts.push(`${value.width}x${value.height}`);
  if (value.fps != null) parts.push(`${Number(value.fps.toFixed(3))} fps`);
  if (value.channels != null) parts.push(`${value.channels} channels`);
  if (value.sampleRate != null) parts.push(`${value.sampleRate} Hz`);
  if (value.startSeconds) parts.push(`starts at ${seconds(value.startSeconds)}`);
  if (value.durationSeconds != null) parts.push(seconds(value.durationSeconds));
  return parts.join(", ");
}
