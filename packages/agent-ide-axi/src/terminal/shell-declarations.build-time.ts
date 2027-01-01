import { declarationText } from "pi-agent-documentation";

const textOf = (name: string) =>
  declarationText(new URL(`./${name}.declaration.ts`, import.meta.url));

/** The release build replaces this module with its value: see scripts/build-release-runtime.ts. */
export const shellDeclarations = {
  bash: `${textOf("shell")}\n\n${textOf("bash")}`,
  powershell: `${textOf("shell")}\n\n${textOf("powershell")}`,
};
