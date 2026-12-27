import { createSandboxLsp } from "./sandbox-lsp.ts";

/** The release build replaces this module with its value: see scripts/build-release-runtime.ts. */
export const sandboxLspSource = createSandboxLsp.toString();
