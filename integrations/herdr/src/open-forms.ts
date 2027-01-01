import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { logDiagnostic } from "pi-agent-ide/api/diagnostic-log";

const exec = promisify(execFile);
const LABEL = "pi.ask.open";

type Form = {
  flowId: string;
  title: string;
  questions: number;
  background: boolean;
  createdAt: string;
};

/** Copy only the agreed metadata, never arbitrary fields from an event producer. */
function snapshot(value: unknown): { version: 1; forms: Form[] } | undefined {
  if (!value || typeof value !== "object") return;
  const event = value as { version?: unknown; forms?: unknown };
  if (event.version !== 1 || !Array.isArray(event.forms)) return;
  const forms: Form[] = [];
  for (const item of event.forms) {
    if (!item || typeof item !== "object") return;
    const form = item as Record<string, unknown>;
    if (
      typeof form.flowId !== "string" ||
      typeof form.title !== "string" ||
      !Number.isSafeInteger(form.questions) ||
      (form.questions as number) < 0 ||
      typeof form.background !== "boolean" ||
      typeof form.createdAt !== "string"
    )
      return;
    forms.push({
      flowId: form.flowId,
      title: Array.from(form.title).slice(0, 120).join(""),
      questions: form.questions as number,
      background: form.background,
      createdAt: form.createdAt,
    });
  }
  return { version: 1, forms };
}

/** Mirror the current ask metadata to this terminal, without delaying form events. */
export function registerOpenForms(
  pi: ExtensionAPI,
  terminal = process.env.HC_TERMINAL_ID?.trim(),
  write: (terminal: string, value: string) => Promise<unknown> = (target, value) =>
    exec("circus", ["label", target, `${LABEL}=${value}`], { timeout: 5000 }),
): void {
  if (!terminal) return;
  let stopped = false;
  let pending = Promise.resolve();
  const publish = (value: string) => {
    pending = pending.then(async () => {
      try {
        await write(terminal, value);
      } catch (error) {
        logDiagnostic(
          "Herdr open forms label update failed:",
          error instanceof Error ? error.message : String(error),
        );
      }
    });
    return pending;
  };
  pi.events.on("agent:open-forms", (value: unknown) => {
    if (stopped) return;
    const current = snapshot(value);
    if (current) void publish(current.forms.length ? JSON.stringify(current) : "");
  });
  pi.on("session_start", () => {
    stopped = false;
    pi.events.emit("agent:open-forms:request", { version: 1 });
  });
  pi.on("session_shutdown", async () => {
    stopped = true;
    await publish("");
  });
}
