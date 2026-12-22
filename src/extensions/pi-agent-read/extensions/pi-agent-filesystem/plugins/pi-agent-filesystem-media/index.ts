import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { probeMediaMetadata, type MediaProbeStream } from "pi-agent-media";
import {
  connectContentConverter,
  type ContentConversionAttempt,
  type ContentConversionContext,
  type ContentConverter,
  type ContentConverterRegistration,
  type ContentInput,
} from "pi-agent-resource";

const MEDIA_EXTENSIONS = new Set([
  "aac",
  "ac3",
  "aiff",
  "aif",
  "alac",
  "amr",
  "ape",
  "asf",
  "avi",
  "caf",
  "flac",
  "flv",
  "m4a",
  "m4v",
  "mkv",
  "mov",
  "mp3",
  "mp4",
  "mpeg",
  "mpg",
  "oga",
  "ogg",
  "ogv",
  "opus",
  "ts",
  "wav",
  "webm",
  "wma",
  "wmv",
  "3gp",
  "3g2",
]);

function looksLikeMedia(source: string, bytes: Uint8Array): boolean {
  const name = source.split(/[\\/]/u).pop()?.toLowerCase() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot >= 0 && MEDIA_EXTENSIONS.has(name.slice(dot + 1))) return true;
  if (bytes.length < 4) return false;
  const head = Buffer.from(bytes.subarray(0, 16));
  if (head.subarray(4, 8).toString("ascii") === "ftyp") return true;
  if (
    head.subarray(0, 4).toString("ascii") === "RIFF" &&
    head.subarray(8, 12).toString("ascii") === "WAVE"
  )
    return true;
  if (head.subarray(0, 4).toString("ascii") === "OggS") return true;
  if (head.subarray(0, 4).toString("ascii") === "fLaC") return true;
  if (head.subarray(0, 3).toString("ascii") === "ID3") return true;
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return true;
  return false;
}

function finite(value: number | null | undefined, digits = 3): string {
  return value === null || value === undefined ? "unknown" : value.toFixed(digits);
}

function describeStream(stream: MediaProbeStream, kind: "video" | "audio"): string {
  const parts: string[] = [stream.codec ?? "unknown codec"];
  if (kind === "video") {
    if (stream.width != null && stream.height != null)
      parts.push(`${stream.width}x${stream.height}`);
    if (stream.fps != null) parts.push(`${finite(stream.fps, 3)} fps`);
  } else {
    if (stream.channels != null)
      parts.push(`${stream.channels} channel${stream.channels === 1 ? "" : "s"}`);
    if (stream.sampleRate != null) parts.push(`${stream.sampleRate} Hz`);
  }
  if (stream.startSeconds != null && stream.startSeconds !== 0)
    parts.push(`starts at ${finite(stream.startSeconds, 3)}s`);
  if (stream.durationSeconds != null) parts.push(`duration ${finite(stream.durationSeconds, 3)}s`);
  return parts.join(", ");
}

const converter: ContentConverter = {
  id: "media-metadata",
  description: "Audio or video metadata and media tool pointers — no decoding.",
  async tryConvert(
    input: ContentInput,
    context: ContentConversionContext,
  ): Promise<ContentConversionAttempt> {
    if (!looksLikeMedia(input.source, input.bytes)) return { kind: "not-handled" };
    try {
      const metadata = await probeMediaMetadata(input.source, {
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      });
      const lines = [
        `Media file: ${metadata.source}`,
        `Container: ${metadata.container ?? "unknown"}`,
        `Duration: ${metadata.durationSeconds === null ? "unknown" : `${metadata.durationSeconds.toFixed(3)} s`}`,
        `Size: ${metadata.sizeBytes ?? input.bytes.byteLength} bytes`,
      ];
      if (metadata.bitRate !== null)
        lines.push(`Bit rate: ${Math.round(metadata.bitRate / 1000)} kb/s`);
      lines.push(`Video: ${metadata.video ? describeStream(metadata.video, "video") : "none"}`);
      lines.push(`Audio: ${metadata.audio ? describeStream(metadata.audio, "audio") : "none"}`);
      lines.push(
        "This read returns metadata only. Use listen to hear audio or watch to see timestamped frames and hear audio; those tools attach media only on routes that support it.",
      );
      return { kind: "converted", content: [{ type: "text", text: lines.join("\n") }] };
    } catch (error) {
      return { kind: "failed", error };
    }
  },
};

const registration = {
  target: { provider: "filesystem", capability: "read" },
  converter,
  priority: 150,
} satisfies ContentConverterRegistration;

export default async function registerFilesystemMedia(pi: ExtensionAPI): Promise<void> {
  await connectContentConverter(pi, registration);
}
