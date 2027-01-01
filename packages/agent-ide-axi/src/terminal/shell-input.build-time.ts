import type { bash } from "./bash.declaration.ts";

/** The arguments of `bash` and `powershell` as the input of the tool. It runs in the sandbox. */
function shellInput(...[command, options]: Parameters<typeof bash>): unknown {
  return typeof command === "object" ? command : { ...options, command };
}

/** The release build replaces this module with its value: see scripts/build-release-runtime.ts. */
export const shellInputSource = shellInput.toString();
