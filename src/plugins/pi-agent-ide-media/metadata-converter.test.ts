import { expect, test } from "vitest";

import { isAudioOrVideo } from "./src/metadata-converter.ts";

/** Bytes that carry the sync byte of a transport stream at every packet boundary, and NULs. */
function syncedAtPackets(start: string): Uint8Array {
  const bytes = Buffer.alloc(400);
  for (const offset of [0, 188, 376]) bytes.write("G", offset);
  bytes.write(start);
  return bytes;
}

test("a GIF is not taken for a transport stream, which also starts with G", () => {
  expect(isAudioOrVideo(syncedAtPackets("G"))).toBe(true);
  expect(isAudioOrVideo(syncedAtPackets("GIF89a"))).toBe(false);
});
