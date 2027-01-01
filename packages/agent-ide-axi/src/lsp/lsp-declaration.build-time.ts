import { declarationText } from "pi-agent-documentation";

/** The release build replaces this module with its value: see scripts/build-release-runtime.ts. */
export const lspDeclaration = declarationText(new URL("./lsp.declaration.ts", import.meta.url));
