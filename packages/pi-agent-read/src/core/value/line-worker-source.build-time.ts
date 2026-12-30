import { goThroughLines } from "./line-worker.ts";

/** The release build replaces this module with its value: see scripts/build-release-runtime.ts. */
export const lineWorkerSource = goThroughLines.toString();
