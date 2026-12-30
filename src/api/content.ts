import {
  createImageContentConverter as createConverter,
  type LoadImageTools,
} from "pi-agent-image";
import type { ContentConverter } from "pi-agent-resource";

import { loadPiImageTools } from "#src/images/pi-image-tools.ts";

/** The converter of images for plugins and isolated workers. It keeps the bytes of the input. */
export function createImageContentConverter(
  loadTools: LoadImageTools = loadPiImageTools,
): ContentConverter {
  return createConverter(loadTools);
}
