import { expect, test } from "vitest";

import { imageOrientation } from "#src/codemode/image-orientation.ts";

/** A TIFF block with one tag, the orientation. */
function tiff(orientation: number, little: boolean): Buffer {
  const bytes = Buffer.alloc(26);
  bytes.write(little ? "II" : "MM", 0, "latin1");
  const write16 = (value: number, at: number) =>
    little ? bytes.writeUInt16LE(value, at) : bytes.writeUInt16BE(value, at);
  write16(42, 2);
  if (little) bytes.writeUInt32LE(8, 4);
  else bytes.writeUInt32BE(8, 4);
  write16(1, 8);
  write16(0x0112, 10);
  write16(3, 12);
  write16(orientation, 18);
  return bytes;
}

function jpeg(data: Buffer): Buffer {
  const exif = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), data]);
  const comment = Buffer.from([0xff, 0xfe, 0, 4, 1, 2]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    comment,
    Buffer.from([0xff, 0xe1, 0, exif.length + 2]),
    exif,
  ]);
}

function webp(data: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(data.length);
  const text = (value: string) => Buffer.from(value, "latin1");
  return Buffer.concat([text("RIFF"), size, text("WEBP"), text("EXIF"), size, data]);
}

test.each([
  ["JPEG, big endian", jpeg(tiff(6, false)), 6],
  ["JPEG, little endian", jpeg(tiff(8, true)), 8],
  ["WebP", webp(tiff(3, true)), 3],
  ["a JPEG without EXIF", Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2]), 1],
  ["a JPEG that ends in its header", jpeg(tiff(6, false)).subarray(0, 25), 1],
  ["other bytes", Buffer.from("text"), 1],
  ["no bytes", Buffer.alloc(0), 1],
])("reads the orientation of %s", (_name, bytes, orientation) => {
  expect(imageOrientation(bytes)).toBe(orientation);
});
