import { isResourceResolver, type ResourceResolver } from "pi-agent-resource";
import { Type } from "typebox";
import { Value } from "typebox/value";

export interface ResourceResolverRegistration {
  readonly resolver: ResourceResolver;
  /** Resolvers with a lower number come first. */
  readonly priority?: number;
  /** One address of this source. The description of `read` shows it to the model, and names no source without it. */
  readonly example?: string | undefined;
  /** The address whose text shows all forms of the addresses, such as `github:`. */
  readonly help?: string;
}

export interface ReadGuardEvent {
  /** The source as the script wrote it: a path or an address. */
  readonly requestedSource: string;
  /** The Resource behind it, such as the absolute path of a file. */
  readonly resourceSource: string;
  readonly resolvedBy: string;
  readonly cwd: string;
  readonly signal?: AbortSignal;
}

export type ReadGuardOutcome =
  | { readonly kind: "accepted" }
  | { readonly kind: "rejected"; readonly reason: string };

/** Decides about a resolved Resource before its content is read. An error rejects the read. */
export interface ReadGuardRegistration {
  readonly id: string;
  readonly guard: (event: ReadGuardEvent) => ReadGuardOutcome | Promise<ReadGuardOutcome>;
}

/** One successful `read`. */
export interface ReadCompletionEvent {
  readonly toolCallId: string;
  readonly cwd: string;
  /** The source as the script wrote it: a path or an address. */
  readonly requestedSource: string;
  /** The Resource that was read, such as the absolute path of a file. */
  readonly resourceSource: string;
  readonly resolvedBy: string;
  /** The script got the whole value, and not only elements that `filter` and `map` selected. */
  readonly complete: boolean;
}

export type ReadCompletionListener = (event: ReadCompletionEvent) => void | Promise<void>;

/** What a plugin adds to `read`. It takes effect when the setup of the plugin succeeded. */
export interface ReadPluginApi {
  addResolver(registration: ResourceResolverRegistration): void;
  addResourceGuard(registration: ReadGuardRegistration): void;
  /** Observes successful reads. A listener cannot change the value, and its errors are ignored. */
  onDidRead(listener: ReadCompletionListener): void;
}

export const READ_PROTOCOL = "pi-agent-read";

export const READ_API_VERSION = 16;

export const READ_CORE_READY_EVENT = `${READ_PROTOCOL}/core/ready`;

export const READ_PLUGIN_REGISTER_EVENT = `${READ_PROTOCOL}/plugin/register`;

export interface ReadCoreReady {
  readonly protocol: typeof READ_PROTOCOL;
  readonly apiVersion: typeof READ_API_VERSION;
}

export interface ReadPlugin {
  readonly protocol: typeof READ_PROTOCOL;
  readonly apiVersion: typeof READ_API_VERSION;
  readonly id: string;
  readonly setup: (api: ReadPluginApi) => void | Promise<void>;
}

export interface ReadPluginRegistrationRequest {
  readonly plugin: ReadPlugin;
  accept(registration: Promise<void>): void;
}

const functionSchema = Type.Function([], Type.Unknown());
const readCoreReadySchema = Type.Object({
  protocol: Type.Literal(READ_PROTOCOL),
  apiVersion: Type.Literal(READ_API_VERSION),
});
const readPluginSchema = Type.Object({
  protocol: Type.Literal(READ_PROTOCOL),
  apiVersion: Type.Literal(READ_API_VERSION),
  id: Type.String({ minLength: 1 }),
  setup: functionSchema,
});
const readPluginRegistrationRequestSchema = Type.Object({
  plugin: readPluginSchema,
  accept: functionSchema,
});
const resolverRegistrationSchema = Type.Object({
  resolver: Type.Unknown(),
  priority: Type.Optional(Type.Number()),
  example: Type.Optional(Type.String()),
  help: Type.Optional(Type.String()),
});

export function isReadCoreReady(value: unknown): value is ReadCoreReady {
  return Value.Check(readCoreReadySchema, value);
}

export function isReadPlugin(value: unknown): value is ReadPlugin {
  return Value.Check(readPluginSchema, value);
}

export function isReadPluginRegistrationRequest(
  value: unknown,
): value is ReadPluginRegistrationRequest {
  return Value.Check(readPluginRegistrationRequestSchema, value);
}

export function isResourceResolverRegistration(
  value: unknown,
): value is ResourceResolverRegistration {
  return Value.Check(resolverRegistrationSchema, value) && isResourceResolver(value.resolver);
}
