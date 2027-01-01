import type { ImageTools } from "pi-agent-image";

// Loading the Pi package takes seconds in a process that does not have it yet, such as a worker.
let tools: Promise<ImageTools> | undefined;

/** The image tools of Pi. */
export function loadPiImageTools(): Promise<ImageTools> {
  tools ??= import("@earendil-works/pi-coding-agent");
  return tools;
}
