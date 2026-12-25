import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Read only checkpoints written by this extension and understood by this version. */
export function secondaryState(entry: unknown, field: string): unknown {
  if (!entry || typeof entry !== "object") return undefined;
  const item = entry as { type?: unknown; customType?: unknown; data?: unknown };
  if (item.type !== "custom" || item.customType !== "pi-compact:checkpoint") return undefined;
  if (!item.data || typeof item.data !== "object") return undefined;
  const data = item.data as { version?: unknown; owner?: unknown; state?: unknown };
  if (data.version !== 1 || data.owner !== "herdr" || !data.state || typeof data.state !== "object")
    return undefined;
  return (data.state as Record<string, unknown>)[field];
}

export function branchState(ctx: ExtensionContext, field: string): unknown {
  return ctx.sessionManager
    .getBranch()
    .map((entry) => secondaryState(entry, field))
    .findLast((state) => state !== undefined);
}

export function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}
