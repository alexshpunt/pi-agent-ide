import { declarationText } from "pi-agent-documentation";

/** The release build replaces this module with its value: see scripts/build-release-runtime.ts. */
export const tmuxDeclaration = declarationText(new URL("./tmux.declaration.ts", import.meta.url));
