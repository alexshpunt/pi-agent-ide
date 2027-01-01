import type * as Photon from "@silvia-odwyer/photon-node";
import type { PhotonImage } from "@silvia-odwyer/photon-node";
import type { ImageTools, ResizedImage } from "pi-agent-image";

import { imageOrientation } from "./image-orientation.ts";

/** The limits of the models for an image in a tool result. Pi uses the same. */
const MAX_SIDE = 2000;
const MAX_BASE64_BYTES = 4.5 * 1024 * 1024;
const JPEG_QUALITIES = [80, 85, 70, 55, 40] as const;
const SHRINK = 0.75;

let tools: Promise<ImageTools> | undefined;

/** The image tools for a program without Pi. */
export function loadImageTools(): Promise<ImageTools> {
  tools ??= import("@silvia-odwyer/photon-node").then(createImageTools);
  return tools;
}

function createImageTools(photon: typeof Photon): ImageTools {
  return {
    async convertToPng(data, mimeType) {
      if (mimeType === "image/png") return { data, mimeType };
      const bytes = Buffer.from(data, "base64");
      return withImage(photon, bytes, (image) => ({
        data: Buffer.from(image.get_bytes()).toString("base64"),
        mimeType: "image/png",
      }));
    },
    async resizeImage(bytes, mimeType) {
      return withImage(photon, bytes, (image) => fitImage(photon, image, bytes, mimeType));
    },
    formatDimensionNote({ wasResized, originalWidth, originalHeight, width, height }) {
      if (!wasResized) return undefined;
      const scale = (originalWidth / width).toFixed(2);
      return `[Image: original ${originalWidth}x${originalHeight}, displayed at ${width}x${height}. Multiply coordinates by ${scale} to map to original image.]`;
    },
  };
}

/** Null when the bytes are not an image that the decoder knows. */
function withImage<T>(
  photon: typeof Photon,
  bytes: Uint8Array,
  use: (image: PhotonImage) => T,
): T | null {
  let image: PhotonImage | undefined;
  try {
    image = upright(photon, photon.PhotonImage.new_from_byteslice(bytes), imageOrientation(bytes));
    return use(image);
  } catch {
    return null;
  } finally {
    image?.free();
  }
}

function fitImage(
  photon: typeof Photon,
  image: PhotonImage,
  bytes: Uint8Array,
  mimeType: string,
): ResizedImage | null {
  const originalWidth = image.get_width();
  const originalHeight = image.get_height();
  const original = { originalWidth, originalHeight };
  const fits = Math.max(originalWidth, originalHeight) <= MAX_SIDE;
  if (fits && Math.ceil(bytes.byteLength / 3) * 4 < MAX_BASE64_BYTES)
    return {
      ...original,
      data: Buffer.from(bytes).toString("base64"),
      mimeType,
      width: originalWidth,
      height: originalHeight,
      wasResized: false,
    };

  let scale = Math.min(1, MAX_SIDE / originalWidth, MAX_SIDE / originalHeight);
  for (;;) {
    const width = Math.max(1, Math.round(originalWidth * scale));
    const height = Math.max(1, Math.round(originalHeight * scale));
    const encoded = encode(photon, image, width, height);
    if (encoded !== undefined) return { ...original, ...encoded, width, height, wasResized: true };
    if (width === 1 && height === 1) return null;
    scale *= SHRINK;
  }
}

/** The smaller of PNG and JPEG, or a JPEG of lower quality when both are too large. */
function encode(
  photon: typeof Photon,
  image: PhotonImage,
  width: number,
  height: number,
): Pick<ResizedImage, "data" | "mimeType"> | undefined {
  const resized = photon.resize(image, width, height, photon.SamplingFilter.Lanczos3);
  try {
    const jpeg = (quality: number): Pick<ResizedImage, "data" | "mimeType"> => ({
      data: Buffer.from(resized.get_bytes_jpeg(quality)).toString("base64"),
      mimeType: "image/jpeg",
    });
    const [quality, ...lower] = JPEG_QUALITIES;
    const png = {
      data: Buffer.from(resized.get_bytes()).toString("base64"),
      mimeType: "image/png",
    };
    const first = jpeg(quality);
    const best = first.data.length < png.data.length ? first : png;
    if (best.data.length < MAX_BASE64_BYTES) return best;
    for (const candidate of lower.map(jpeg))
      if (candidate.data.length < MAX_BASE64_BYTES) return candidate;
    return undefined;
  } finally {
    resized.free();
  }
}

/** Turns the image as its camera held it. Frees the given image when it returns another one. */
function upright(photon: typeof Photon, image: PhotonImage, orientation: number): PhotonImage {
  if (orientation === 3 || orientation === 4) photon.flipv(image);
  if (orientation === 2 || orientation === 3) photon.fliph(image);
  if (orientation < 5) return image;
  const clockwise = orientation === 5 || orientation === 6;
  const turned = quarterTurn(photon, image, clockwise);
  image.free();
  if (orientation === 5 || orientation === 7) photon.fliph(turned);
  return turned;
}

function quarterTurn(photon: typeof Photon, image: PhotonImage, clockwise: boolean): PhotonImage {
  const width = image.get_width();
  const height = image.get_height();
  const from = image.get_raw_pixels();
  const to = new Uint8Array(from.length);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const target = clockwise ? x * height + (height - 1 - y) : (width - 1 - x) * height + y;
      const source = (y * width + x) * 4;
      to.set(from.subarray(source, source + 4), target * 4);
    }
  return new photon.PhotonImage(to, height, width);
}
