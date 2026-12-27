import { createHash } from "node:crypto";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";
import path from "node:path";
import type {
  MessageEndEvent,
  MessageEndEventResult,
  ExtensionAPI,
  ExtensionHandler,
  ToolCallEvent,
  ToolCallEventResult,
  AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import {
  connectResultImages,
  connectResultTargets,
  ResourceError,
  retainFileTextWindows,
  resultValueId,
  resultValueReference,
  TempResourceStore,
  normalizeStructuredArguments,
  ideToolTimeoutMs,
  runWithToolDeadline,
  reportToolEffect,
} from "pi-agent-resource";
import { editingSelectorFields } from "pi-agent-text-editor/api/text-selector-fields";
import { connectReadPlugin } from "pi-agent-read/api/connect-plugin";
import { assertToolCallArgumentsNotBlocked } from "pi-agent-text-editor/api/tool-call-interceptor";
import { READ_PROTOCOL, READ_API_VERSION } from "pi-agent-read/api/plugin-protocol";
import { limitIdeOutput } from "./output-limits.ts";
import { nullableValueSchema, scriptValueOf } from "./script-values/index.ts";
import type { ImageBlock } from "./script-values/read.ts";
import { batchOperations, CodemodeCallLedger, fileEffects } from "./script-values/failures.ts";
import { fileReceipts } from "./script-values/file-receipts.ts";
import { envelopePattern, resultReference } from "./script-values/result-reference.ts";

/** Longest source label in the Codemode failure block. */
const maxLabelLength = 200;
const editors = new Set([
  "write",
  "replace",
  "insert",
  "delete",
  "copy",
  "move",
  "undo",
  "edit",
  "stage",
  "unstage",
]);

const sourceFields: Record<string, readonly string[]> = {
  read: ["path"],
  outline: ["path"],
  search: ["path"],
  ast_search: ["path"],
  lsp_search: ["path"],
  file_search: ["path"],
  replace: ["path"],
  insert: ["path"],
  delete: ["path"],
  write: ["path"],
  copy: ["path", "target"],
  move: ["path", "target"],
  undo: ["file"],
  diff: ["before", "after"],
};

/** What a failed call of a tool without source fields names in the Codemode failure block. */
const labelFields: Record<string, readonly string[]> = {
  bash: ["command"],
  powershell: ["command"],
  remote_bash: ["command"],
  remote_powershell: ["command"],
  debug: ["program"],
  stage: ["file"],
  unstage: ["file"],
};

/** The sources a call names, as its title shows them; enveloped results become `RESULT#<uuid>`. */
function sourceLabel(name: string, input: Record<string, unknown>): string | undefined {
  const labels = (field: unknown): string[] => {
    if (Array.isArray(field)) return field.flatMap(labels);
    const id = resultValueId(field);
    if (id !== undefined) return labels(id);
    if (field !== null && typeof field === "object" && "path" in field) return labels(field.path);
    if (typeof field !== "string" || field === "") return [];
    // One line per entry: a multi-line command is shown on one line.
    const label = resultReference(field) ?? field.replaceAll(/\s+/gu, " ");
    return [label.length > maxLabelLength ? `${label.slice(0, maxLabelLength)}…` : label];
  };
  // Tools that other modules register through the IDE, such as provider edits, name `path`.
  const fields = labelFields[name] ?? sourceFields[name] ?? ["path"];
  // Several sources of one field, such as a path list, are a list; a target follows an arrow.
  const shown = fields
    .map((field) => labels(input[field]).join(", "))
    .filter((label) => label !== "");
  return shown.length === 0 ? undefined : shown.join(" → ");
}
/** A local path inside the workspace relative to it, as scripts usually name it. */
function displayPath(source: string, cwd: string): string {
  const root = cwd.endsWith(path.sep) ? cwd : cwd + path.sep;
  return source.startsWith(root) && source.length > root.length
    ? source.slice(root.length)
    : source;
}
async function boundEditorBatchReceipts(details: unknown, save: (text: string) => Promise<string>) {
  if (
    typeof details !== "object" ||
    details === null ||
    !("editorBatches" in details) ||
    !("editorBatchResults" in details)
  )
    return undefined;
  const { editorBatches, editorBatchResults, ...rest } = details;
  const receipts = JSON.stringify({ editorBatches, editorBatchResults });
  if (Buffer.byteLength(receipts) <= 24 * 1024) return undefined;
  // A disk failure must not change the outcome of already committed edits.
  const fullOutput = await save(receipts).catch(() => undefined);
  return {
    ...rest,
    editorBatchReceipts: {
      truncated: true,
      ...(fullOutput === undefined ? {} : { fullOutput }),
    },
  };
}
/** Keep tool records private while strings carry registered composition references. */
export function createIdeTextResults(
  pi: ExtensionAPI,
  options: { readonly resourceOutput?: boolean; readonly promptSection?: string } = {},
) {
  const store = connectResultTargets(pi);
  const resultImages = connectResultImages(pi);
  const names = new Set<string>();
  const schemas = new Map<string, () => TSchema>();
  const outputs = new TempResourceStore();
  const saveFullOutput = (text: string) =>
    options.resourceOutput ? outputs.save(text) : outputs.saveFile(text);
  const contextErrors = new Map<
    string,
    { source: string; content: Promise<AgentToolResult<unknown>["content"]> }
  >();
  const signature = (content: AgentToolResult<unknown>["content"]) =>
    createHash("sha256").update(JSON.stringify(content)).digest("hex");
  const limitError = async (id: string, content: AgentToolResult<unknown>["content"]) => {
    const source = signature(content);
    const cached = contextErrors.get(id);
    if (cached && (cached.source === source || signature(await cached.content) === source))
      return cached.content;
    const limited = limitIdeOutput(content, "", saveFullOutput).then((output) => [
      {
        type: "text" as const,
        text: output.text + (output.notices.length ? `\n\n${output.notices.join("\n")}` : ""),
      },
      ...output.images,
    ]);
    contextErrors.set(id, { source, content: limited });
    return limited;
  };
  // Read core owns deferred registration and reports setup failures.
  void connectReadPlugin(pi, {
    protocol: READ_PROTOCOL,
    apiVersion: READ_API_VERSION,
    id: "ide-output-retention",
    setup(api) {
      api.setOutputSaver(saveFullOutput);
      if (options.resourceOutput)
        api.addResolver({
          priority: -1000,
          resolver: {
            id: "ide-output-retention",
            async tryResolve(source, context) {
              const result = await outputs.resolver.tryResolve(source, context);
              return result.kind === "failed" ? { kind: "not-handled" } : result;
            },
          },
        });
    },
  });
  pi.on("session_shutdown", () => outputs.dispose());
  const on: ExtensionAPI["on"] = (event, handler) => {
    // The SDK overloads describe event/handler pairs; forwarding keeps the original pair.
    if (event === "message_end") {
      const messageHandler = handler as ExtensionHandler<MessageEndEvent, MessageEndEventResult>;
      return pi.on("message_end", async (messageEvent, context) => {
        const result = await messageHandler(messageEvent, context);
        const message = result?.message ?? messageEvent.message;
        if (
          message.role !== "toolResult" ||
          !message.isError ||
          !names.has(message.toolName) ||
          message.content.some(
            (block) => block.type === "text" && block.text.startsWith("<system-result"),
          )
        )
          return result;
        return {
          ...result,
          message: { ...message, content: await limitError(message.toolCallId, message.content) },
        };
      });
    }
    const toolCallHandler = handler as ExtensionHandler<ToolCallEvent, ToolCallEventResult>;
    if (event !== "tool_call") return pi.on(event as "tool_call", toolCallHandler);
    return pi.on("tool_call", async (call, context) => {
      const ide = names.has(call.toolName);
      // A refused IDE call runs no further IDE hooks, as if the refusal had blocked it.
      if (ide && refusals.has(call.toolCallId)) return;
      const result = await toolCallHandler(call, context);
      if (!result?.block || !ide || result.terminate === true) return result;
      // Refuse in execution instead of blocking: a refused call is a failed IDE call, which
      // resolves to null in Codemode. Pi rejects blocked calls before any tool runs.
      const limited = await limitIdeOutput(
        [{ type: "text", text: result.reason ?? "Tool execution was blocked" }],
        "",
        saveFullOutput,
      );
      refusals.set(call.toolCallId, {
        ...refusals.get(call.toolCallId),
        reason: limited.text + (limited.notices.length ? `\n\n${limited.notices.join("\n")}` : ""),
      });
      return;
    });
  };
  const refusals = new Map<
    string,
    {
      reason: string;
      details?: { code: string; effect: "not-applied" | "applied" | "unknown" };
    }
  >();
  const labels = new Map<string, string | undefined>();
  const ledger = new CodemodeCallLedger();
  /**
   * Nested IDE calls whose script value is null: failed calls, and edits that select no text.
   * Their value becomes null when their execution ends.
   */
  const nullNested = new Set<string>();
  const pendingFailureText = new Map<
    string,
    { parent: string; original: string; reason: string; filtered: boolean }
  >();
  const parents = new Map<string, string>();
  const searchWarnings = new Map<string, string[]>();
  const receipts = new Map<string, string[]>();
  const images = new Map<string, ImageBlock[]>();
  /** Forget the calls of the last agent run. */
  const clearCalls = () => {
    refusals.clear();
    labels.clear();
    ledger.clear();
    nullNested.clear();
    pendingFailureText.clear();
    searchWarnings.clear();
    receipts.clear();
  };
  const clear = () => {
    parents.clear();
    images.clear();
    contextErrors.clear();
    clearCalls();
  };
  pi.on("session_start", clear);
  pi.on("session_shutdown", clear);
  pi.on("agent_end", clearCalls);
  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections[options.promptSection ?? "ide_results"] =
      "Direct IDE calls return readable text; the system-result reference is not file content. Pass an unchanged result or its UUID to compose tools. Codemode calls return the inline value types. Text Read values hold exactly the requested text without notices; bytes are base64 and directory names end with /. Search match lists hold every found match with whole text and a one-based line; AST captures are keyed by metavariable name without $. An id selects its result, match or capture; pass that value or its RESULT# id to a source or selector parameter. A result selects only its returned ranges, not surrounding preview context. Sources without selections have no id. A false complete means incomplete coverage, so an empty list proves nothing. A broadened Search keeps the original matches empty and places hints in fallback; refine the query before editing them. LSP calls put references in matches and whole caller/callee declarations in incoming/outgoing. Diff is complete, or empty for equal sources. Edits return the id of verified output text or null when no text is selected; filesystem/text delete returns null. A failed IDE call normally resolves to null and the script continues; a multi-source Read keeps its array with null at failed sources, and a provider action keeps its receipt. Terminal exit_code is absent while running; a nonzero exit is a value, not a tool failure. Check the Codemode result's failed calls and effects before retrying. Pi can still reject invalid or blocked calls. Omit optional arguments rather than passing null. Store/load retains values in the session; references cannot be reused across sessions.";
  });
  pi.on("tool_execution_start", (event) => {
    if (event.parentToolCallId !== undefined)
      parents.set(event.toolCallId, parents.get(event.parentToolCallId) ?? event.parentToolCallId);
  });
  pi.on("tool_execution_end", (event) => {
    const pending = pendingFailureText.get(event.toolCallId);
    pendingFailureText.delete(event.toolCallId);
    const result: unknown = event.result;
    if (
      pending &&
      result !== null &&
      typeof result === "object" &&
      "content" in result &&
      Array.isArray(result.content)
    ) {
      const content: unknown[] = result.content;
      const finalText = content
        .filter(
          (block: unknown): block is { type: "text"; text: string } =>
            block !== null &&
            typeof block === "object" &&
            "type" in block &&
            block.type === "text" &&
            "text" in block &&
            typeof block.text === "string",
        )
        .map((block: { text: string }) => block.text)
        .join("\n")
        .replace(envelopePattern, "");
      if (finalText !== pending.original) {
        const position = pending.original ? finalText.indexOf(pending.original) : -1;
        const unique = position >= 0 && position === finalText.lastIndexOf(pending.original);
        const reason = pending.filtered
          ? unique
            ? finalText.slice(0, position) +
              pending.reason +
              finalText.slice(position + pending.original.length)
            : pending.reason
          : finalText;
        ledger.updateReason(pending.parent, event.toolCallId, reason);
      }
    }
    if (!nullNested.delete(event.toolCallId)) return;
    // Pi drops a null structuredContent that a tool_result hook returns, because the agent loop
    // merges it with `??`. It hands this same result object to the calling script after the
    // event, so the null value is set here.
    if (result !== null && typeof result === "object")
      Object.assign(result, { structuredContent: null });
  });
  on("tool_call", (event, context) => {
    if (!names.has(event.toolName)) return;
    const schema = schemas.get(event.toolName)?.();
    const normalized = schema
      ? normalizeStructuredArguments(event.input, schema, {
          cwd: context.cwd,
          sourceFields: [...(sourceFields[event.toolName] ?? []), "path"],
          resolveSource: (value) => store.source(value, context.cwd, true),
        })
      : event.input;
    labels.set(event.toolCallId, sourceLabel(event.toolName, normalized));
    const input: Record<string, unknown> = { ...normalized };
    try {
      for (const field of sourceFields[event.toolName] ?? []) {
        const value = input[field];
        if (value === undefined) continue;
        if (
          event.toolName === "diff" &&
          resultValueId(value) === undefined &&
          value !== null &&
          typeof value === "object" &&
          "path" in value
        ) {
          input[field] = { ...value, path: store.source(value.path, context.cwd, true) };
        } else if (event.toolName === "read") {
          // A source whose result selects several ranges reads as one selection; an array path
          // reads each of its sources on its own.
          const readSource = (item: unknown) => {
            const source = store.source(item, context.cwd, true);
            // Validate the issued value first, but let Read resolve its public ID. Replacing it
            // with a private mutation target would attribute a later refusal to an unseen ID.
            if (
              Array.isArray(source) ||
              (typeof source === "string" && source.startsWith("RESULT#"))
            ) {
              const value = resultValueId(item) ?? item;
              if (typeof value === "string" && !value.startsWith("SEARCH#"))
                return (
                  resultReference(value) ??
                  (value.startsWith("RESULT#") ? value : `RESULT#${value}`)
                );
            }
            if (!Array.isArray(source)) return source;
            const selected = store.resolve(source, context.cwd);
            return store.register(selected.targets, context.cwd, selected.complete);
          };
          input[field] = Array.isArray(value) ? value.map(readSource) : readSource(value);
        } else {
          input[field] = store.source(
            value,
            context.cwd,
            ["write", "insert", "delete"].includes(event.toolName) ? "live" : false,
          );
        }
      }
      for (const field of editingSelectorFields(event.toolName))
        if (input[field] !== undefined)
          input[field] = resultValueReference(store, input[field], context.cwd);
      for (const field of ["text", "content"]) {
        const value = input[field];
        if (
          typeof value === "string" &&
          (value.trimStart().startsWith("<system-result") ||
            /<system-result\b[^>]*><uuid>[a-f\d-]{36}<\/uuid><\/system-result>/iu.test(value))
        ) {
          return {
            block: true,
            reason: "A system result reference is not file content. Do not insert it into a file.",
          };
        }
      }
      Object.assign(event.input, input);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (error instanceof ResourceError)
        refusals.set(event.toolCallId, {
          reason,
          details: { code: error.code, effect: error.effect },
        });
      return { block: true, reason };
    }
  });
  const registerTool: ExtensionAPI["registerTool"] = (definition) => {
    names.add(definition.name);
    schemas.set(definition.name, () => definition.parameters);
    const publicDefinition = {} as typeof definition;
    const descriptors = Object.getOwnPropertyDescriptors(definition);
    // Pi validates before tool_call hooks. Prepare both direct and nested calls before that
    // boundary, retaining each tool's own compatibility rules and its live schema getter.
    const prepareArguments = (args: unknown): unknown => {
      // The guard binds the finalized argument object before preparation. JSON decoding can
      // clone it, so preserve an early refusal before passing a different object to the tool.
      assertToolCallArgumentsNotBlocked(pi.events, args);
      const normalized = normalizeStructuredArguments(args, definition.parameters);
      return definition.prepareArguments ? definition.prepareArguments(normalized) : normalized;
    };
    descriptors.prepareArguments = {
      // Preparation is intentionally permissive; Pi validates the returned object next.
      value: prepareArguments as NonNullable<typeof definition.prepareArguments>,
      enumerable: true,
      configurable: true,
      writable: true,
    };
    // Scripts get the tool's declared value, or null when the call failed. Private records stay hidden.
    descriptors.outputSchema = {
      value: nullableValueSchema(scriptValueOf(definition.name)),
      enumerable: true,
      configurable: true,
      writable: true,
    };
    const execute: typeof definition.execute = async (...args) => {
      const refusal = refusals.get(args[0]);
      if (refusal !== undefined) {
        refusals.delete(args[0]);
        return {
          content: [{ type: "text", text: refusal.reason }],
          details: (refusal.details ?? {}) as never,
          isError: true,
        };
      }
      // A Read issued by another tool, such as a Codemode script, returns its whole text there.
      const limitText = !(["read", "outline"].includes(definition.name) && parents.has(args[0]));
      const run = async (signal: AbortSignal | undefined) => {
        const result = await definition
          .execute(args[0], args[1], signal, args[3], args[4])
          .catch(async (error: unknown) => {
            const limited = await limitIdeOutput(
              [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
              "",
              saveFullOutput,
            );
            if (limited.notices.length === 0) throw error;
            throw new Error(limited.text + `\n\n${limited.notices.join("\n")}`, { cause: error });
          });
        // Retention can itself block. Preserve an authoritative receipt already returned by the editor.
        const record = result.structuredContent;
        const data: unknown =
          typeof record === "object" && record !== null && "data" in record
            ? record.data
            : undefined;
        if (
          typeof data === "object" &&
          data !== null &&
          "effect" in data &&
          (data.effect === "applied" || data.effect === "unknown" || data.effect === "not-applied")
        )
          reportToolEffect(data.effect);
        const limited = await limitIdeOutput(
          result.content,
          outputNotices(result.details),
          saveFullOutput,
          { limitText },
        );
        const block = {
          type: "text" as const,
          text:
            limited.text +
            limited.metadataSuffix +
            (limited.notices.length ? `\n\n${limited.notices.join("\n")}` : ""),
        };
        return {
          ...result,
          content: [
            limited.textTruncated ? block : retainFileTextWindows(result.content, block),
            ...limited.images,
          ],
        };
      };
      const target = labels.get(args[0]) ?? sourceLabel(definition.name, args[1]) ?? args[4].cwd;
      // Herdr's mailbox can wait 70 seconds for delivery confirmation. Leave time for that
      // response instead of reporting a generic write timeout while the request is still live.
      const budget =
        definition.name === "write" && target.startsWith("herdr:")
          ? 120_000
          : ideToolTimeoutMs(definition.name);
      if (budget === undefined) return run(args[2]);
      return (await runWithToolDeadline(
        definition.name,
        target,
        budget,
        args[2],
        editors.has(definition.name) || definition.annotations?.readOnlyHint === false
          ? "unknown"
          : undefined,
        run,
      )) as Awaited<ReturnType<typeof definition.execute>>;
    };
    descriptors.execute = { value: execute, enumerable: true, configurable: true, writable: true };
    const render = definition.renderCall;
    if (render) {
      const renderCall: typeof render = (args, theme, context) =>
        render(displaySources(definition.name, args), theme, context);
      descriptors.renderCall = {
        value: renderCall,
        enumerable: true,
        configurable: true,
        writable: true,
      };
    }
    const renderResult = definition.renderResult;
    if (renderResult) {
      const renderer: typeof renderResult = (result, options, theme, context) =>
        renderResult(
          {
            ...result,
            content: result.content.map((block) =>
              block.type === "text"
                ? {
                    ...block,
                    text: block.text.replace(envelopePattern, ""),
                  }
                : block,
            ),
          },
          options,
          theme,
          context,
        );
      descriptors.renderResult = {
        value: renderer,
        enumerable: true,
        configurable: true,
        writable: true,
      };
    }
    Object.defineProperties(publicDefinition, descriptors);
    pi.registerTool(publicDefinition);
  };
  const finalize = () => {
    // Validation can skip tool hooks, and later guards can replace an already bounded reason.
    // Limit the actual unpublished error at the provider boundary; keep saved records unchanged.
    pi.on("context", async (event) => ({
      messages: await Promise.all(
        event.messages.map(async (message) => {
          if (
            message.role !== "toolResult" ||
            !message.isError ||
            !names.has(message.toolName) ||
            message.content.some(
              (block) => block.type === "text" && block.text.startsWith("<system-result"),
            )
          )
            return message;
          return {
            ...message,
            content: await limitError(message.toolCallId, message.content),
          };
        }),
      ),
    }));
    pi.on("tool_result", async (event, context) => {
      if (event.toolName === "codemode") {
        store.refreshAll();
        // A script that showed a nested image with image() must not receive it a second time.
        const shown = new Set(
          event.content.flatMap((block) => (block.type === "image" ? [block.data] : [])),
        );
        const generated = (images.get(event.toolCallId) ?? []).filter(
          (block) => !shown.has(block.data),
        );
        images.delete(event.toolCallId);
        for (const [child, parent] of parents)
          if (parent === event.toolCallId) parents.delete(child);
        const metadata = event.content.filter(
          (block) => block.type === "text" && block.text.startsWith("\n\n---\n\n# Guide:"),
        );
        ledger.recordBatch(
          event.toolCallId,
          batchOperations(event.details, (source) => displayPath(source, context.cwd)),
        );
        const failures = ledger.take(event.toolCallId);
        // Nested rendering and failure reporting have consumed the full edit receipts.
        // Keep small receipts inline and retain larger ones locally instead of repeating them in RPC.
        const details = await boundEditorBatchReceipts(event.details, saveFullOutput);
        const warnings = searchWarnings.get(event.toolCallId) ?? [];
        searchWarnings.delete(event.toolCallId);
        const confirmations = receipts.get(event.toolCallId) ?? [];
        receipts.delete(event.toolCallId);
        const content = event.content.filter((block) => !metadata.includes(block));
        const confirmationBlock = confirmations.length
          ? await limitIdeOutput(
              [{ type: "text", text: confirmations.join("\n") }],
              "",
              saveFullOutput,
            )
          : undefined;
        const limited = await limitIdeOutput(
          [
            ...content,
            ...generated,
            ...(warnings.length
              ? [{ type: "text" as const, text: `\n\n${warnings.join("\n")}` }]
              : []),
          ],
          "",
          saveFullOutput,
        );
        // Whether the script completed or threw, the result ends with its failed IDE calls, after
        // any guides, within its own output limit.
        const block =
          failures === undefined
            ? undefined
            : await limitIdeOutput([{ type: "text", text: failures }], "", saveFullOutput);
        return {
          ...(details === undefined ? {} : { details }),
          content: [
            ...(limited.textTruncated
              ? [{ type: "text" as const, text: limited.text }]
              : [
                  ...content.filter((block) => block.type === "text"),
                  ...(warnings.length
                    ? [{ type: "text" as const, text: `\n\n${warnings.join("\n")}` }]
                    : []),
                ]),
            ...limited.images,
            ...(limited.notices.length
              ? [{ type: "text" as const, text: `\n\n${limited.notices.join("\n")}` }]
              : []),
            ...metadata,
            ...(confirmationBlock === undefined
              ? []
              : [
                  {
                    type: "text" as const,
                    text: `\n\n${confirmationBlock.text}${confirmationBlock.notices.length ? `\n\n${confirmationBlock.notices.join("\n")}` : ""}`,
                  },
                ]),
            ...(block === undefined
              ? []
              : [
                  {
                    type: "text" as const,
                    text: `\n\n${block.text}${block.notices.length ? `\n\n${block.notices.join("\n")}` : ""}`,
                  },
                ]),
          ],
        };
      }
      if (!names.has(event.toolName)) return;
      const original = event.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      const record = event.structuredContent;
      const outcome =
        record !== null && typeof record === "object" && "data" in record
          ? record
          : { status: event.isError ? "error" : "success", data: record };
      const data = outcome.data;
      const targetUnavailable =
        data !== null &&
        typeof data === "object" &&
        "effect" in data &&
        data.effect === "applied" &&
        "targetUnavailable" in data &&
        typeof data.targetUnavailable === "string"
          ? data.targetUnavailable
          : undefined;
      // A tool that already states the reason, such as Copy of a binary file, needs no second notice.
      const readable =
        targetUnavailable === undefined || original.includes(targetUnavailable)
          ? original
          : `${original}\n\nThis result has no verified text selection: ${targetUnavailable}\nRead/Search the file before the next edit; do not repeat the applied edit.`;
      const resources = resultResources(outcome);
      // An edit that changed only some files, or whose effect is unknown, failed as a whole.
      const failed = event.isError || outcome.status === "error" || outcome.status === "partial";
      const shown = store.publish(outcome, readable, context.cwd, resources);
      resultImages.keep(
        shown,
        context.cwd,
        event.toolName === "read" && !failed
          ? event.content.filter((block): block is ImageBlock => block.type === "image")
          : [],
      );
      const parent = parents.get(event.toolCallId);
      parents.delete(event.toolCallId);
      const valueInput = {
        shown,
        outcome,
        content: event.content,
        details: event.details,
        cwd: context.cwd,
        script: parent !== undefined,
        publish: (part: unknown, text: string) =>
          resultReference(store.publish(part, text, context.cwd, resultResources(part))),
      };
      const scriptValue = scriptValueOf(event.toolName);
      // An error that scripts receive as a value, such as a non-zero exit code, is not a failure.
      let scriptFailed: boolean;
      let projected: JsonValue | undefined;
      let failureReason: string | undefined;
      try {
        scriptFailed = failed && scriptValue.succeeded?.(valueInput) !== true;
        projected = scriptFailed
          ? scriptValue.failed?.(valueInput)
          : scriptValue.project(valueInput);
        if (scriptFailed && parent !== undefined)
          failureReason = scriptValue.failureReason?.(valueInput);
      } catch (error) {
        const label = labels.get(event.toolCallId);
        labels.delete(event.toolCallId);
        // Pi leaves direct calls unchanged when a result hook throws.
        if (parent === undefined) return undefined;
        const reason = error instanceof Error ? error.message : String(error);
        ledger.record(
          parent,
          {
            id: event.toolCallId,
            tool: event.toolName,
            ...(label === undefined ? {} : { source: label }),
          },
          { reason, ...fileEffects(outcome, (source) => displayPath(source, context.cwd)) },
        );
        nullNested.add(event.toolCallId);
        return { content: [{ type: "text" as const, text: reason }] };
      }
      // A value that is the readable text stays off the record: Pi gives scripts the text then,
      // and direct results keep their shape.
      const value = projected === shown ? undefined : projected;
      const label = labels.get(event.toolCallId);
      labels.delete(event.toolCallId);
      // Error text carries no envelope: a failed result selects nothing to compose with.
      const reason = readable.replace(envelopePattern, "");
      if (parent !== undefined) {
        if (!scriptFailed) {
          const completed = fileReceipts(event.toolName, outcome, event.details, (source) =>
            displayPath(source, context.cwd),
          );
          if (completed.length)
            receipts.set(parent, [...(receipts.get(parent) ?? []), ...completed]);
        }
        if (
          event.toolName === "search" &&
          !scriptFailed &&
          data !== null &&
          typeof data === "object"
        ) {
          const notices =
            "notices" in data && Array.isArray(data.notices)
              ? data.notices.filter((notice): notice is string => typeof notice === "string")
              : [];
          const warning =
            "editWarning" in data && typeof data.editWarning === "string" ? [data.editWarning] : [];
          searchWarnings.set(parent, [
            ...new Set([...(searchWarnings.get(parent) ?? []), ...notices, ...warning]),
          ]);
        }
        const generated = event.content.filter((block) => block.type === "image");
        if (generated.length) images.set(parent, [...(images.get(parent) ?? []), ...generated]);
        ledger.record(
          parent,
          {
            id: event.toolCallId,
            tool: event.toolName,
            ...(label === undefined ? {} : { source: label }),
          },
          scriptFailed
            ? {
                reason: failureReason ?? reason,
                ...fileEffects(outcome, (source) => displayPath(source, context.cwd)),
              }
            : undefined,
        );
        // Later provider hooks can add recovery text. A multi-path Read's reason deliberately
        // excludes successful paths, so preserve that filter when retaining surrounding text.
        if (scriptFailed)
          pendingFailureText.set(event.toolCallId, {
            parent,
            original: reason,
            reason: failureReason ?? reason,
            filtered: failureReason !== undefined,
          });
        if (value === null || (scriptFailed && value === undefined))
          nullNested.add(event.toolCallId);
      }
      const block = { type: "text" as const, text: failed ? reason : shown };
      return {
        content: [
          parent === undefined && !failed ? retainFileTextWindows(event.content, block) : block,
          ...event.content.filter((block) => block.type !== "text"),
        ],
        // Keep private records hidden; only the declared public script value survives. A direct
        // result is the text its edit id refers to, so it keeps its readable shape without the id.
        ...(value !== undefined &&
          value !== null &&
          (parent !== undefined || value !== resultReference(shown)) && {
            structuredContent: value,
          }),
      };
    });
  };
  return { api: { ...pi, on, registerTool }, finalize };
}

/** Read range notices belong to metadata, including reads spanning several resources. */
function outputNotices(details: unknown): string[] {
  if (details === null || typeof details !== "object") return [];
  const notices =
    "outputNotice" in details && typeof details.outputNotice === "string"
      ? [details.outputNotice]
      : [];
  if ("resources" in details && Array.isArray(details.resources)) {
    const resources: unknown[] = details.resources;
    for (const result of resources) {
      if (result !== null && typeof result === "object" && "details" in result)
        notices.push(...outputNotices(result.details));
    }
  }
  return notices;
}
/** Keep opaque result bodies out of user-facing tool titles without changing execution inputs. */
function displaySources<Args extends Record<string, unknown>>(name: string, args: Args): Args {
  const label = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(label);
    const id = resultValueId(value);
    if (id !== undefined) return id;
    if (value !== null && typeof value === "object" && "path" in value)
      return { ...value, path: label(value.path) };
    if (typeof value !== "string") return value;
    return resultReference(value) ?? value;
  };
  const shown = { ...args };
  for (const field of sourceFields[name] ?? [])
    if (args[field] !== undefined) Object.assign(shown, { [field]: label(args[field]) });
  return shown;
}

function resultResources(outcome: unknown): string[] {
  if (outcome === null || typeof outcome !== "object" || !("data" in outcome)) return [];
  const data = outcome.data;
  if (data === null || typeof data !== "object") return [];
  if ("resources" in data && Array.isArray(data.resources)) {
    const resources: unknown[] = data.resources;
    return resources.flatMap((resource) => resultResources({ data: resource }));
  }
  if ("files" in data && Array.isArray(data.files)) {
    const files: unknown[] = data.files;
    return files.flatMap((file) =>
      file !== null &&
      typeof file === "object" &&
      "source" in file &&
      typeof file.source === "string" &&
      /^(?:shell|debug):/u.test(file.source)
        ? [file.source]
        : [],
    );
  }
  return "source" in data && typeof data.source === "string" ? [data.source] : [];
}
