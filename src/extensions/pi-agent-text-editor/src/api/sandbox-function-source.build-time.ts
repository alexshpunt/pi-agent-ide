import { createSandboxFunction } from "./sandbox-function.ts";

/** The release build replaces this module with its value: see scripts/build-release-runtime.ts. */
export const sandboxFunctionSource = createSandboxFunction.toString();
