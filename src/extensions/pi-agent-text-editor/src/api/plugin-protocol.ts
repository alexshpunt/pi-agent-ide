import { isResourceResolver, type ResourceResolver } from "pi-agent-resource";
import { Type } from "typebox";
import { Value } from "typebox/value";

import type { TextEditCompletionListener } from "#src/api/edit-completion.ts";
import type { TextMutationGuardRegistration } from "#src/api/mutation-guard.ts";
import type { EditRenderer } from "#src/api/tool-renderer.ts";

export const TEXT_EDITOR_PROTOCOL = "pi-agent-text-editor";

export const TEXT_EDITOR_API_VERSION = 34;

export const TEXT_EDITOR_CORE_READY_EVENT = `${TEXT_EDITOR_PROTOCOL}/core/ready`;

export const TEXT_EDITOR_PLUGIN_REGISTER_EVENT = `${TEXT_EDITOR_PROTOCOL}/plugin/register`;

export interface ResourceResolverRegistration {
  readonly resolver: ResourceResolver;
  readonly priority?: number;
}

export interface TextEditorCoreReady {
  readonly protocol: typeof TEXT_EDITOR_PROTOCOL;
  readonly apiVersion: typeof TEXT_EDITOR_API_VERSION;
}

/** Saves a complete text at the addresses of one scheme, without a look at the present text. */
export interface AddressWriter {
  /** The start of each address, such as `task://`. */
  readonly scheme: string;
  /** Returns the address of a text that it created. */
  write(
    address: string,
    text: string,
    context: { readonly cwd: string; readonly signal?: AbortSignal },
  ): Promise<string | undefined>;
}

export interface TextEditorPluginApi {
  addResolver(registration: ResourceResolverRegistration): void;
  addAddressWriter(writer: AddressWriter): void;
  addMutationGuard(registration: TextMutationGuardRegistration): void;
  /** How the edits of a script look for the person. The last one counts. */
  setEditRenderer(renderer: EditRenderer): void;
  onDidEdit(listener: TextEditCompletionListener): () => void;
}

export interface TextEditorPlugin {
  readonly protocol: typeof TEXT_EDITOR_PROTOCOL;
  readonly apiVersion: typeof TEXT_EDITOR_API_VERSION;
  readonly id: string;
  readonly setup: (api: TextEditorPluginApi) => void | Promise<void>;
}

export interface TextEditorPluginRegistrationRequest {
  readonly plugin: TextEditorPlugin;
  accept(registration: Promise<void>): void;
}

const functionSchema = Type.Function([], Type.Unknown());
const resourceResolverRegistrationSchema = Type.Object({
  resolver: Type.Unknown(),
  priority: Type.Optional(Type.Number()),
});
const textEditorCoreReadySchema = Type.Object({
  protocol: Type.Literal(TEXT_EDITOR_PROTOCOL),
  apiVersion: Type.Literal(TEXT_EDITOR_API_VERSION),
});
const textEditorPluginSchema = Type.Object({
  protocol: Type.Literal(TEXT_EDITOR_PROTOCOL),
  apiVersion: Type.Literal(TEXT_EDITOR_API_VERSION),
  id: Type.String(),
  setup: functionSchema,
});
const textEditorPluginRegistrationRequestSchema = Type.Object({
  plugin: textEditorPluginSchema,
  accept: functionSchema,
});

export function isResourceResolverRegistration(
  value: unknown,
): value is ResourceResolverRegistration {
  if (!Value.Check(resourceResolverRegistrationSchema, value)) {
    return false;
  }

  const registration = value as Record<PropertyKey, unknown>;
  return (
    isResourceResolver(registration.resolver) &&
    (!("priority" in registration) || typeof registration.priority === "number")
  );
}

export function isTextEditorCoreReady(value: unknown): value is TextEditorCoreReady {
  return Value.Check(textEditorCoreReadySchema, value);
}

export function isTextEditorPlugin(value: unknown): value is TextEditorPlugin {
  return Value.Check(textEditorPluginSchema, value);
}

export function isTextEditorPluginRegistrationRequest(
  value: unknown,
): value is TextEditorPluginRegistrationRequest {
  return Value.Check(textEditorPluginRegistrationRequestSchema, value);
}
