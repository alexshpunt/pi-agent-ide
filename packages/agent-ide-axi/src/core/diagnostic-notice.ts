import type { Host } from "agent-ide-host";

import type { IdeDiagnosticResult } from "#src/api/plugin-protocol.ts";
import type { DiagnosticNotification } from "./diagnostic-store.ts";

/** How many errors of other files one message names. */
const MAX_AFFECTED_LINES = 10;

export const DIAGNOSTIC_ENTRY_TYPE = "ide-diagnostic-summary";

/** Display-only counts. Provider messages and source excerpts stay out of this entry. */
export interface DiagnosticEntryData {
  readonly filePath: string;
  readonly sources: readonly {
    readonly source: string;
    readonly status: IdeDiagnosticResult["status"];
    readonly counts: Readonly<Record<"error" | "warning" | "info" | "hint", number>>;
  }[];
}

/** One persisted UI summary owned by one visible execution, or explicitly left unowned. */
export interface DiagnosticEntryBatch {
  readonly files: readonly DiagnosticEntryData[];
  readonly parentToolCallId?: string;
}

/**
 * Send one buffered delivery: the new errors to the agent, and the counts of all findings to the
 * chat. An error asks for work, so it wakes an idle agent. During a run it is steered.
 */
export function sendDiagnostics(
  host: Pick<Host, "sendMessage" | "appendEntry">,
  notifications: readonly DiagnosticNotification[],
): void {
  const errorsIn = (isAffected: boolean) =>
    notifications
      .filter((item) => (item.isAffected ?? false) === isAffected)
      .flatMap((item) => (item.text === "" ? [] : item.text.split("\n")));
  const own = errorsIn(false);
  const affected = errorsIn(true);
  const hidden = affected.length - MAX_AFFECTED_LINES;
  const parts = [
    ...(own.length > 0 ? ["New errors after your edit:", ...own] : []),
    ...(affected.length > 0
      ? [
          "Errors in other files that use what you changed (some can be older than your edit):",
          ...affected.slice(0, MAX_AFFECTED_LINES),
          ...(hidden > 0 ? [`${hidden} more`] : []),
        ]
      : []),
  ];
  if (parts.length > 0)
    host.sendMessage(
      { customType: "ide-diagnostics", display: false, content: parts.join("\n") },
      { triggerTurn: true, deliverAs: "steer" },
    );
  for (const group of diagnosticEntryGroups(notifications)) {
    host.appendEntry(DIAGNOSTIC_ENTRY_TYPE, group);
  }
}

/** Split a buffered delivery by real execution ownership without copying private findings. */
export function diagnosticEntryGroups(
  notifications: readonly DiagnosticNotification[],
): DiagnosticEntryBatch[] {
  const groups = new Map<string | undefined, DiagnosticEntryData[]>();
  for (const notification of notifications) {
    const owner = notification.parentToolCallId;
    const files = groups.get(owner) ?? [];
    files.push(diagnosticEntryData(notification));
    groups.set(owner, files);
  }
  return [...groups].map(([parentToolCallId, files]) => ({
    files,
    ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
  }));
}
/** Derive visible data from the exact report delivered to the model. */
export function diagnosticEntryData(notification: DiagnosticNotification): DiagnosticEntryData {
  return {
    filePath: notification.filePath,
    sources: notification.results.map((result) => {
      const counts = { error: 0, warning: 0, info: 0, hint: 0 };
      for (const item of result.diagnostics) counts[item.severity]++;
      return { source: result.source, status: result.status, counts };
    }),
  };
}
