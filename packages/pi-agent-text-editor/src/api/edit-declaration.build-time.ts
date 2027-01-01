import { declarationText } from "pi-agent-documentation";

/** The release build replaces this module with its value: see scripts/build-release-runtime.ts. */
export const editDeclaration = declarationText(new URL("./edit.declaration.ts", import.meta.url));
