import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sectionSource, type SectionAddress } from "#agent-data/task-state/address.ts";
import type { TaskState, TaskStateCall } from "#agent-data/task-state/service.ts";

const exec = promisify(execFile);
const RETRIES = 5;

interface AgentRecord {
  readonly session: string;
  readonly terminal: string;
  readonly machine: string;
  readonly time: string;
}

/** Update only this session's line, retrying against concurrent writers. */
export async function recordAgent(
  state: TaskState,
  call: TaskStateCall,
  identifier: string,
  agent: AgentRecord,
): Promise<void> {
  const address: SectionAddress = {
    kind: "section",
    identifier,
    section: "agents",
    source: sectionSource(identifier, "agents"),
  };
  const marker = `- session ${agent.session} | `;
  const line = `${marker}terminal: ${agent.terminal} | machine: ${agent.machine} | last bind: ${agent.time}`;
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    const current = await state.readSection(call, address, { observe: false });
    const lines = current.body.split("\n");
    const index = lines.findIndex((item) => item.startsWith(marker));
    let body: string;
    if (index >= 0) {
      lines[index] = line;
      body = lines.join("\n");
    } else {
      body = `${current.body}${current.body && !current.body.endsWith("\n") ? "\n" : ""}${line}\n`;
    }
    try {
      await state.saveEdit(call, address, body, current.version, { observe: false });
      return;
    } catch (error) {
      if ((error as { code?: string }).code !== "TASK_MEMORY_CONFLICT" || attempt === RETRIES - 1)
        throw error;
    }
  }
}

async function localMachine(): Promise<string> {
  const { stdout } = await exec("circus", ["server", "status", "--json"], { timeout: 5000 });
  const status: unknown = JSON.parse(stdout);
  if (!status || typeof status !== "object" || !("core" in status))
    throw new Error("Core status has no machine");
  const core = status.core;
  if (
    !core ||
    typeof core !== "object" ||
    !("name" in core) ||
    typeof core.name !== "string" ||
    !core.name
  )
    throw new Error("Core status has no machine name");
  return core.name;
}

/** Label the terminal of this session with the task, and record its address on the task. */
export async function publishBinding(
  state: TaskState,
  call: TaskStateCall,
  session: string,
  identifier?: string,
): Promise<string[]> {
  const terminal = process.env.HC_TERMINAL_ID?.trim();
  if (!terminal)
    return [
      identifier
        ? "Herdr label and agent address skipped: this session is outside a Herdr terminal."
        : "Herdr label skipped: this session is outside a Herdr terminal.",
    ];
  const notes: string[] = [];
  try {
    await exec("circus", ["label", terminal, `herdr.task=${identifier ?? ""}`], { timeout: 5000 });
  } catch {
    notes.push("Herdr label update was not confirmed; inspect the terminal label before retrying.");
  }
  if (!identifier) return notes;
  try {
    await recordAgent(state, call, identifier, {
      session,
      terminal,
      machine: await localMachine(),
      time: new Date().toISOString(),
    });
  } catch {
    notes.push("Agent address update was not confirmed; inspect task memory before retrying.");
  }
  return notes;
}
