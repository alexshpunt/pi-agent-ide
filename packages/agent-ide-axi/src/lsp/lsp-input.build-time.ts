import type { lsp } from "./lsp.declaration.ts";

/** The arguments of `lsp` as the input of the tool. It runs in the Codemode sandbox. */
function lspInput(...[method, params]: Parameters<typeof lsp>): unknown {
  return typeof method === "object" ? method : { method, params };
}

/** The release build replaces this module with its value: see scripts/build-release-runtime.ts. */
export const lspInputSource = lspInput.toString();
