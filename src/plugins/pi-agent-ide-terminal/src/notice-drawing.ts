import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Container } from "@earendil-works/pi-tui";
import type { TerminalSessionSnapshot } from "agent-ide-axi/terminal/types";

import { renderTerminalResult } from "#src/plugins/pi-agent-ide-terminal/src/renderer.ts";

/** The look of the notices about background commands. */
export function registerNoticeDrawing(
  pi: Pick<ExtensionAPI, "registerMessageRenderer" | "registerEntryRenderer">,
): void {
  // Keep historical visible messages readable; new delivery uses UI-only linked entries.
  pi.registerMessageRenderer("terminal-stale", (message, { expanded }, theme) =>
    renderStale(message.details, expanded, theme),
  );
  pi.registerMessageRenderer("terminal-completion", (message, { expanded }, theme) =>
    renderCompletion(message.details, expanded, theme),
  );
  pi.registerEntryRenderer("terminal-stale-display", (entry, { expanded }, theme) =>
    renderStale(entry.data, expanded, theme),
  );
  pi.registerEntryRenderer("terminal-completion-display", (entry, { expanded }, theme) =>
    renderCompletion(entry.data, expanded, theme),
  );
}

function renderStale(details: unknown, expanded: boolean, theme: Theme): Box {
  const content = new Container();
  if (isTerminalSessionSnapshot(details))
    content.addChild(renderTerminalResult(details, expanded, theme, "stale · inspect session"));
  const card = new Box(1, 1, (line) => theme.bg("toolPendingBg", line));
  card.addChild(content);
  return card;
}

function renderCompletion(details: unknown, expanded: boolean, theme: Theme): Box {
  const content = new Container();
  for (const session of completionSnapshots(details))
    content.addChild(renderTerminalResult(session, expanded, theme));
  const card = new Box(1, 1, (line) => theme.bg("toolSuccessBg", line));
  card.addChild(content);
  return card;
}
function completionSnapshots(details: unknown): readonly TerminalSessionSnapshot[] {
  if (!isRecord(details) || !Array.isArray(details.sessions)) return [];
  return details.sessions.filter(isTerminalSessionSnapshot);
}
function isTerminalSessionSnapshot(value: unknown): value is TerminalSessionSnapshot {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.source === "string" &&
    typeof value.command === "string" &&
    typeof value.cwd === "string" &&
    typeof value.shell === "string" &&
    typeof value.background === "boolean" &&
    typeof value.status === "string" &&
    typeof value.startedAt === "number" &&
    typeof value.elapsedMs === "number" &&
    typeof value.output === "string"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
