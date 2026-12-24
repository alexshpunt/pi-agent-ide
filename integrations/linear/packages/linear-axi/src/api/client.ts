// Serves the old operations of Linear's MCP server from the public GraphQL API.
import { mcpToolFailure } from "#axi/lib/mcp-error.ts";
import { ResourceOperationFailure, resourceOperationFailure } from "#axi/lib/resource-failure.ts";
import {
  asArrayOfUnknown,
  asRecord,
  type InputRecord,
  type McpClientLike,
  type McpResult,
  type McpTool,
  OWN_REFUSAL,
} from "#axi/types.ts";
import { PatchRejected } from "./patch.ts";
import { declinedReply, type ReadHandler } from "./reads.ts";
import { LAST_RESORT, LAST_RESORT_READS, READS, UNPROVEN, WRITES } from "./registry.ts";
import {
  Declined,
  LinearMissingEntity,
  MissingEntity,
  WriteFailed,
  type LinearApi,
} from "./transport.ts";
import { Refused, type WriteHandler } from "./writes.ts";

const reply = (value: unknown): McpResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});
const refusal = (text: string): McpResult => ({ isError: true, content: [{ type: "text", text }] });

/** Failures another path must not be tried after. */
const FINAL = new Set(["AUTH_REQUIRED", "PERMISSION_DENIED", "RATE_LIMITED", "CANCELLED"]);

const dropped = (error: unknown): error is ResourceOperationFailure =>
  error instanceof ResourceOperationFailure && error.reason === "NOT_OFFERED";

export interface LinearApiClientOptions {
  mcp: McpClientLike;
  api: LinearApi;
  /** Whether the selected connection's authorization is accepted by the GraphQL API. */
  usesApi: () => Promise<boolean>;
}

export class LinearApiClient implements McpClientLike {
  private readonly options: LinearApiClientOptions;

  constructor(options: LinearApiClientOptions) {
    this.options = options;
  }

  listTools(): Promise<McpTool[]> {
    return this.options.mcp.listTools();
  }

  async finishAuth(code: string): Promise<void> {
    await this.options.mcp.finishAuth?.(code);
  }

  async logoutAuth(): Promise<{ removed: boolean; tokenConfigured: boolean }> {
    return (await this.options.mcp.logoutAuth?.()) ?? { removed: false, tokenConfigured: false };
  }

  async close(): Promise<void> {
    await this.options.mcp.close?.();
  }

  async callTool(name: string, input: InputRecord): Promise<McpResult> {
    const { mcp } = this.options;
    let read = READS[name];
    let write = WRITES[name];
    let lastResort = LAST_RESORT[name];
    let lastResortRead = LAST_RESORT_READS[name];
    if (!read && !write && !lastResort && !lastResortRead) return mcp.callTool(name, input);
    if (UNPROVEN[name]?.(input)) {
      [write, lastResort] = [undefined, write ?? lastResort];
      [read, lastResortRead] = [undefined, read ?? lastResortRead];
    }
    if (!(await this.options.usesApi())) {
      try {
        return await mcp.callTool(name, input);
      } catch (error) {
        if (!dropped(error)) throw error;
        // The same failure, telling which connection still works.
        throw new ResourceOperationFailure(
          "OPERATION",
          "NOT_OFFERED",
          undefined,
          "not-applied",
          `${name}_sign_in`,
        );
      }
    }
    if (read) return this.read(read, name, input);
    if (write) return this.write(write, name, input);
    try {
      return await mcp.callTool(name, input);
    } catch (error) {
      if (!dropped(error)) throw error;
      if (lastResortRead) return this.read(lastResortRead, name, input, error);
      if (!lastResort) throw error;
      return this.write(lastResort, name, input, error);
    }
  }

  private async read(
    handler: ReadHandler,
    name: string,
    input: InputRecord,
    unsupported?: ResourceOperationFailure,
  ): Promise<McpResult> {
    let failure: unknown;
    try {
      const value = await handler(this.options.api, input);
      if (value !== undefined) return reply(value);
    } catch (error) {
      if (error instanceof MissingEntity) return refusal(JSON.stringify(declinedReply(error)));
      if (unsupported && error instanceof Declined)
        return refusal(JSON.stringify(declinedReply(error)));
      if (FINAL.has(resourceOperationFailure("OPERATION", error).reason)) throw error;
      failure = error;
    }
    // The old operation is already known to be gone.
    if (unsupported) throw failure instanceof Error ? failure : unsupported;
    try {
      return await this.options.mcp.callTool(name, input);
    } catch (error) {
      // With the old operation gone, say why Linear refused the input.
      if (failure instanceof Declined && dropped(error))
        return refusal(JSON.stringify(declinedReply(failure)));
      throw failure !== undefined && dropped(error) ? failure : error;
    }
  }

  private async write(
    handler: WriteHandler,
    name: string,
    input: InputRecord,
    unsupported?: ResourceOperationFailure,
  ): Promise<McpResult> {
    // Whether anything was sent that could have changed Linear, and whether Linear may have saved it.
    const sent = { write: false, saved: false };
    const api: LinearApi = {
      read: (...args) => this.options.api.read(...args),
      write: async (...args) => {
        sent.write = true;
        try {
          const data = await this.options.api.write(...args);
          sent.saved = true;
          return data;
        } catch (error) {
          // A handler can confirm a write of unknown effect by reading it, and then go on.
          if (error instanceof WriteFailed && error.failure.effect === "unknown") sent.saved = true;
          throw error;
        }
      },
    };
    const patchDescription = async (issueId: string, diff: string) => {
      sent.write = true;
      await this.patchDescription(issueId, diff);
      sent.saved = true;
    };
    // A refusal says that nothing changed only when no earlier request of this call may have.
    const refused = (text: string, own?: string): McpResult => ({
      ...refusal(text),
      ...(sent.saved ? {} : { nothingApplied: true }),
      ...(sent.saved || own === undefined ? {} : { [OWN_REFUSAL]: own.replace(/^Error: /u, "") }),
    });
    try {
      const storedDescription = (issueId: string) => this.storedDescription(issueId);
      const value = await handler({ api, patchDescription, storedDescription }, input);
      if (value !== undefined) return reply(value);
    } catch (error) {
      if (error instanceof Refused || error instanceof PatchRejected)
        return refused(error.message, error.message);
      if (error instanceof Declined) {
        const ours = error instanceof MissingEntity && !(error instanceof LinearMissingEntity);
        return refused(JSON.stringify(declinedReply(error)), ours ? error.presentable : undefined);
      }
      if (error instanceof WriteFailed) throw error.failure.error;
      throw sent.write ? error : resourceOperationFailure("OPERATION", error, "not-applied");
    }
    // The input needs the old operation.
    if (unsupported) throw unsupported;
    return this.options.mcp.callTool(name, input);
  }

  private async storedDescription(issueId: string): Promise<string | undefined> {
    try {
      const result = await this.options.mcp.callTool("RetrieveEntities", {
        entities: [{ type: "Issue", id: issueId }],
        selectByType: { Issue: { description: true } },
      });
      if (result.isError) return undefined;
      const data = asRecord(
        result.structuredContent ?? JSON.parse(result.content?.[0]?.text ?? "null"),
      );
      const issue = asRecord(asArrayOfUnknown(data?.entities)?.at(0));
      return typeof issue?.description === "string" ? issue.description : undefined;
    } catch (error) {
      if (dropped(error)) return undefined;
      throw error;
    }
  }

  /** Linear applies the diff to its current content and refuses all of it if a hunk fails. */
  private async patchDescription(issueId: string, diff: string): Promise<void> {
    const result = await this.options.mcp.callTool("UpdateIssue", {
      issue: { id: issueId },
      description: [{ type: "patch", value: diff }],
    });
    if (!result.isError) return;
    if (result.content?.some((item) => item.text?.includes("could not be applied")))
      throw new Refused(
        "Error: Patch failed, nothing was saved. The description changed since it was read; read the issue again and repeat the patch.",
      );
    throw mcpToolFailure("OPERATION", result);
  }
}
