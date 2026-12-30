import { createSandboxEdit } from "./sandbox-edit.ts";

/** The release build replaces this module with its value: see scripts/build-release-runtime.ts. */
export const sandboxEditSource = createSandboxEdit.toString();
