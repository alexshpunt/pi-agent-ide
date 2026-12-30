import { createSandboxRead } from "./script-read.ts";

/** The release build replaces this module with its value: see scripts/build-release-runtime.ts. */
export const sandboxReadSource = createSandboxRead.toString();
