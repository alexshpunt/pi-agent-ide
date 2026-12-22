import { formatTimestamp } from "./budget.ts";
import type { MediaRouteCapabilities } from "./capabilities.ts";

export interface MissingToken {
  readonly reason: string;
  readonly count?: number;
  readonly seconds?: number;
}
export interface ReceiptSummary {
  readonly tool: "listen" | "watch";
  readonly source: string;
  readonly startSeconds: number;
  readonly durationSeconds: number;
  readonly fps: number | null;
  readonly capabilities: MediaRouteCapabilities;
  readonly frames: {
    readonly requested: number;
    readonly decoded: number;
    readonly delivered: number;
    readonly firstTimestampSeconds: number | null;
    readonly lastTimestampSeconds: number | null;
    readonly dropped: number;
    readonly missing: readonly MissingToken[];
    readonly unavailableReason?: string;
  };
  readonly audio: {
    readonly requestedSeconds: number;
    readonly deliveredSeconds: number;
    readonly startSeconds: number | null;
    readonly endSeconds: number | null;
    readonly audibleStartSeconds: number | null;
    readonly audibleEndSeconds: number | null;
    readonly droppedSeconds: number;
    readonly missingSeconds: number;
    readonly missing: readonly MissingToken[];
    readonly unavailableReason?: string;
  };
}

export function buildMediaReceipt(summary: ReceiptSummary): string {
  const lines: string[] = [];
  lines.push(
    `${summary.tool}: ${summary.source} from ${formatTimestamp(summary.startSeconds)}s for ${formatTimestamp(summary.durationSeconds)}s` +
      (summary.fps === null ? "" : ` at ${summary.fps} fps`),
  );
  const f = summary.frames;
  if (summary.tool === "listen") {
    lines.push("frames not delivered: listen returns audio only");
  } else if (f.delivered === 0) {
    lines.push(`frames not delivered: ${frameZeroReason(summary)}`);
  } else {
    let line = `frames: delivered ${f.delivered}`;
    if (f.requested > f.delivered) {
      const reasons = f.missing.map((token) => token.reason);
      if (f.dropped > 0 && !reasons.includes("budget")) reasons.push("budget (image budget)");
      line += ` of ${f.requested} requested; not delivered ${f.requested - f.delivered}`;
      if (reasons.length > 0) line += `: ${[...new Set(reasons)].join(", ")}`;
    }
    if (f.firstTimestampSeconds !== null && f.lastTimestampSeconds !== null) {
      line += ` (timestamps ${formatTimestamp(f.firstTimestampSeconds)}s–${formatTimestamp(f.lastTimestampSeconds)}s)`;
    }
    lines.push(line);
    if (f.dropped > 0) lines.push(`frames dropped: ${f.dropped} (budget)`);
    for (const token of f.missing) {
      if (token.count !== undefined && token.count > 0)
        lines.push(`frames missing: ${token.count} (${token.reason})`);
    }
  }
  const a = summary.audio;
  if (a.deliveredSeconds > 0) {
    let line = `audio: delivered ${formatTimestamp(a.deliveredSeconds)}s`;
    if (a.audibleStartSeconds !== null && a.audibleEndSeconds !== null)
      line += ` (audible ${formatTimestamp(a.audibleStartSeconds)}s–${formatTimestamp(a.audibleEndSeconds)}s)`;
    if (a.requestedSeconds > a.deliveredSeconds + 1e-6) {
      const reasons = a.missing.map((token) => token.reason);
      if (a.droppedSeconds > 0 && !reasons.includes("budget")) reasons.push("budget");
      line += ` of ${formatTimestamp(a.requestedSeconds)}s requested; not delivered ${formatTimestamp(a.requestedSeconds - a.deliveredSeconds)}s`;
      if (reasons.length > 0) line += `: ${[...new Set(reasons)].join(", ")}`;
    }
    lines.push(line);
  } else {
    lines.push(`audio not delivered: ${audioZeroReason(summary)}`);
  }
  return lines.join("\n");
}

function frameZeroReason(summary: ReceiptSummary): string {
  const f = summary.frames;
  if (f.unavailableReason) return f.unavailableReason;
  if (!summary.capabilities.images || !summary.capabilities.mixedToolOutput)
    return "route does not support frames in tool results";
  const reasons = f.missing.map((token) => token.reason);
  if (reasons.includes("no video track")) return "no video track";
  if (f.requested === 0) return "no frames requested";
  if (f.dropped > 0 || reasons.includes("budget"))
    return `budget (frames dropped: ${f.dropped || f.requested})`;
  return reasons[0] ?? "no frames decoded";
}

function audioZeroReason(summary: ReceiptSummary): string {
  const a = summary.audio;
  if (a.unavailableReason) return a.unavailableReason;
  if (!summary.capabilities.audio || !summary.capabilities.mixedToolOutput)
    return "route does not support audio in tool results";
  const reasons = a.missing.map((token) => token.reason);
  if (reasons.includes("no audio track")) return "no audio track";
  if (a.droppedSeconds > 0 || reasons.includes("budget")) return "budget (audio dropped)";
  if (reasons.includes("too short")) return "too short";
  if (reasons.includes("end of file")) return "end of file";
  if (reasons.includes("stream starts later")) return "stream starts later";
  return reasons[0] ?? "no audio in the requested interval";
}
