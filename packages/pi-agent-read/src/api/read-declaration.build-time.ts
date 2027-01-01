import { declarationText } from "pi-agent-documentation";

/** The release build replaces this module with its value: see scripts/build-release-runtime.ts. */
export const readDeclaration = declarationText(new URL("./read.declaration.ts", import.meta.url));
