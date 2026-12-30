import { detectSupportedImageMimeType } from "pi-agent-image";

interface Signature {
  readonly type: string;
  readonly offset?: number;
  readonly bytes: string;
}

/** The first match wins. */
const signatures: readonly Signature[] = [
  { type: "application/pdf", bytes: "%PDF-" },
  { type: "application/zip", bytes: "PK\u0003\u0004" },
  { type: "application/gzip", bytes: "\u001f\u008b" },
  { type: "application/zstd", bytes: "\u0028\u00b5\u002f\u00fd" },
  { type: "application/x-xz", bytes: "\u00fd7zXZ" },
  { type: "application/x-7z-compressed", bytes: "7z\u00bc\u00af" },
  { type: "application/vnd.sqlite3", bytes: "SQLite format 3" },
  { type: "application/x-elf", bytes: "\u007fELF" },
  { type: "application/vnd.microsoft.portable-executable", bytes: "MZ" },
  { type: "application/wasm", bytes: "\u0000asm" },
  { type: "audio/mp4", offset: 4, bytes: "ftypM4A" },
  { type: "video/quicktime", offset: 4, bytes: "ftypqt" },
  { type: "video/mp4", offset: 4, bytes: "ftyp" },
  { type: "video/webm", bytes: "\u001aE\u00df\u00a3" },
  { type: "video/x-msvideo", offset: 8, bytes: "AVI " },
  { type: "audio/wav", offset: 8, bytes: "WAVE" },
  { type: "audio/flac", bytes: "fLaC" },
  { type: "audio/ogg", bytes: "OggS" },
  { type: "audio/mpeg", bytes: "ID3" },
  { type: "audio/mpeg", bytes: "\u00ff\u00fb" },
];

/** The type of a file that is no text, from its first bytes and not from its name. */
export function binaryType(head: Uint8Array): string {
  const image = detectSupportedImageMimeType(head);
  if (image !== null) return image;
  const start = Buffer.from(head.subarray(0, 32)).toString("latin1");
  return (
    signatures.find(({ offset = 0, bytes }) => start.startsWith(bytes, offset))?.type ??
    "application/octet-stream"
  );
}
