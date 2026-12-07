import { fileURLToPath } from "node:url";

/** A shell command that runs one of the support programs with this node (POSIX shells). */
export function programCommand(
  program: "unicode-program.ts" | "numbered-program.ts",
  ...args: readonly (string | number)[]
): string {
  const file = fileURLToPath(new URL(program, import.meta.url));
  return [`'${process.execPath}'`, "--no-warnings", `'${file}'`, ...args.map(String)].join(" ");
}
