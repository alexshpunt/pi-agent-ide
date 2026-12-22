import {
  probeMediaBytes,
  probeMediaFile,
  type MediaMetadata,
  type MediaMetadataOptions,
  type MediaProbeStream,
} from "pi-agent-media";
import type {
  ContentConversionAttempt,
  ContentConversionContext,
  ContentConverter,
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
    probe: (options: MediaMetadataOptions) => Promise<MediaMetadata>,
    context: ContentConversionContext,
  ): Promise<ContentConversionAttempt> => {
    const lines = [`Media file: ${source}`];
    try {
      const metadata = await probe(context.signal === undefined ? {} : { signal: context.signal });
      lines.push(...describe(metadata, sizeBytes, current()));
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
  if (bytes.length < 12) return false;
  const head = Buffer.from(bytes.subarray(0, 12));
  const tag = head.toString("latin1");
  if (tag.slice(4, 8) === "ftyp") return !IMAGE_BRANDS.has(tag.slice(8, 12));
  if (tag.startsWith("RIFF")) return tag.slice(8) === "WAVE" || tag.slice(8) === "AVI ";
  if (tag.startsWith("FORM")) return tag.slice(8) === "AIFF" || tag.slice(8) === "AIFC";
  // The first FLAC block is STREAMINFO, type 0; its top bit only says whether it is also the last.
  if (tag.startsWith("fLaC")) return ((head[4] ?? 0xff) & 0x7f) === 0;
  if (
    tag.startsWith("OggS\u0000") ||
    tag.startsWith("\u001a\u0045\u00df\u00a3") ||
    tag.startsWith("FLV\u0001") ||
    tag.startsWith("caff\u0000\u0001") ||
    tag.startsWith("#!AMR") ||
    head.subarray(0, 8).toString("hex") === ASF_HEADER
  )
    return true;
  if (tag.startsWith("ID3")) return (head[3] ?? 0xff) <= 4 && head[4] === 0;
  // A GIF also starts with G, and the image converter must keep it.
  if (tag.startsWith("GIF8")) return false;
  // MPEG audio and ADTS AAC frame headers.
  if (head[0] === 0xff && [0xfb, 0xfa, 0xf3, 0xf2, 0xf1, 0xf9].includes(head[1] ?? 0)) return true;
  return isTransportStream(bytes);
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
