export { LspClient } from "./client.ts";

export { requestDiagnostics } from "./diagnostics.ts";

export {
  findDocumentSymbol,
  findWorkspaceSymbol,
  requestDocumentSymbols,
  requestWorkspaceSymbols,
  symbolKindName,
} from "./symbols.ts";

export { requestRename, workspaceEditEntries } from "./rename.ts";

export type { LspWorkspaceEdit } from "./rename.ts";

export type { LspWorkspaceSymbol } from "./symbols.ts";

export { createLspCompiler } from "./lsp-compiler.ts";

export { LspManager } from "./manager.ts";

export type { LspPushDiagnosticsEvent } from "./manager.ts";

export { LspServerRegistry } from "./registry.ts";

export type {
  DiagnosticSeverity,
  LanguageEntry,
  LspDiagnostic,
  LspPosition,
  LspRange,
  LspTextEdit,
  ResolvedServer,
  ServerCapability,
  ServerConfig,
} from "./types.ts";

export { DiagnosticSeverity as LspSeverity } from "./types.ts";

export type { LspDocumentSymbol } from "./symbols.ts";
