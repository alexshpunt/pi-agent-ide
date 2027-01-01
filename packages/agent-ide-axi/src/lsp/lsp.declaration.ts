/** Sends a request of the Language Server Protocol. Servers and open documents are managed for you. Positions start at 0, and uri can be a path. edit(change) applies a WorkspaceEdit that this returns. */
export declare function lsp(method: string, params?: unknown): Promise<any>;
