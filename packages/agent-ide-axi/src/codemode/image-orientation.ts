const ORIENTATION_TAG = 0x0112;
const EXIF_HEADER = "Exif\0\0";

/** The EXIF orientation of a JPEG or WebP image: 1 to 8, where 1 is upright. */
export function imageOrientation(bytes: Uint8Array): number {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    const start = view.readUInt16BE(0) === 0xffd8 ? jpegTiff(view) : webpTiff(view);
    return start === undefined ? 1 : tiffOrientation(view.subarray(start));
  } catch (error) {
    // A cut or wrong header: the image itself can still be good.
    if (error instanceof RangeError) return 1;
    throw error;
  }
}

function jpegTiff(view: Buffer): number | undefined {
  let offset = 2;
  while (offset < view.length - 1 && view[offset] === 0xff) {
    const marker = view[offset + 1];
    if (marker === 0xff) {
      offset++;
      continue;
    }
    if (marker === 0xe1 && hasExifHeader(view, offset + 4)) return offset + 10;
    offset += 2 + view.readUInt16BE(offset + 2);
  }
  return undefined;
}

function webpTiff(view: Buffer): number | undefined {
  if (view.toString("latin1", 0, 4) !== "RIFF" || view.toString("latin1", 8, 12) !== "WEBP")
    return undefined;
  let offset = 12;
  while (offset + 8 <= view.length) {
    const start = offset + 8;
    if (view.toString("latin1", offset, offset + 4) === "EXIF")
      return hasExifHeader(view, start) ? start + EXIF_HEADER.length : start;
    const size = view.readUInt32LE(offset + 4);
    offset = start + size + (size % 2);
  }
  return undefined;
}

function hasExifHeader(view: Buffer, offset: number): boolean {
  return view.toString("latin1", offset, offset + EXIF_HEADER.length) === EXIF_HEADER;
}

function tiffOrientation(tiff: Buffer): number {
  const little = tiff.readUInt16BE(0) === 0x4949;
  const read16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const directory = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  const count = read16(directory);
  for (let index = 0; index < count; index++) {
    const entry = directory + 2 + index * 12;
    if (read16(entry) !== ORIENTATION_TAG) continue;
    const value = read16(entry + 8);
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}
