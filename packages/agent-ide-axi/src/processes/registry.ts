import type { Host } from "agent-ide-host";

import type { TerminalSessionSnapshot } from "#src/terminal/types.ts";

export type AgentIdeProcessStatus = "configured" | "running" | "stopping" | "paused";

/** One active process contributed by an Agent IDE capability. */
export interface AgentIdeProcess {
  readonly source: string;
  readonly kind: string;
  readonly title: string;
  readonly description: string;
  readonly status: AgentIdeProcessStatus;
  /** Controller-native process ID. Use remote for processes on another target. */
  readonly pid?: number;
  /** Remote native PID and target identity. Never expose this PID as a controller process. */
  readonly remote?: {
    readonly target: string;
    readonly pid: number;
    /** Kernel lifetime captured by the owned channel; absent when the target cannot provide it. */
    readonly identity?: string;
  };
  /** True only when Agent IDE created and controls this process. */
  readonly owned?: boolean;
  /** Working directory the process runs in; omitted when unknown. */
  readonly cwd?: string;
  /** Start time in milliseconds since the epoch; omitted when unknown. */
  readonly startedAt?: number;
  /** Pi session that started this process; omitted when unknown. */
  readonly sessionId?: string;
  /** A short current snapshot for recovery after compaction or reload. */
  readonly recoveryDetail?: string;
  /** The terminal of the process, for a program that shows it. */
  readonly terminal?: TerminalSessionSnapshot;
  stop(): Promise<void>;
  /** Forward raw keyboard input when this process has an interactive terminal. */
  sendInput?(data: string): void;
}

/** Supplies one process kind to the shared Agent IDE process surface. */
export interface AgentIdeProcessProvider {
  readonly id: string;
  /** One sentence the agent reads after compaction, such as how to list finished processes. */
  readonly compactionGuidance?: string;
  list(): readonly AgentIdeProcess[];
  onDidChange(listener: () => void): () => void;
}

/** External extensions contribute snapshots to the same recovery notice through the event bus. */
export interface RecoveryProvider {
  readonly id: string;
  list(sessionId: string | undefined): Promise<string[]>;
}

type Listener = () => void;

/** Session-local registry shared by independently loaded Agent IDE extensions. */
export class AgentIdeProcessRegistry {
  readonly #providers = new Map<string, AgentIdeProcessProvider>();
  readonly #listeners = new Set<Listener>();
  readonly #disposeProviders = new Map<string, () => void>();

  add(provider: AgentIdeProcessProvider): () => void {
    this.#disposeProviders.get(provider.id)?.();
    this.#providers.set(provider.id, provider);
    this.#disposeProviders.set(
      provider.id,
      provider.onDidChange(() => this.#emit()),
    );
    this.#emit();
    return () => {
      if (this.#providers.get(provider.id) !== provider) return;
      this.#disposeProviders.get(provider.id)?.();
      this.#disposeProviders.delete(provider.id);
      this.#providers.delete(provider.id);
      this.#emit();
    };
  }

  list(): readonly AgentIdeProcess[] {
    return [...this.#providers.values()].flatMap((provider) => provider.list());
  }

  /**
   * Describe the processes of one session for the agent after compaction has removed the
   * results that named them. Returns undefined when that session has no active process.
   */
  compactionNotice(
    sessionId: string | undefined,
    external: readonly string[] = [],
  ): string | undefined {
    const entries: string[] = [];
    const guidance: string[] = [];
    for (const provider of this.#providers.values()) {
      const processes = provider
        .list()
        .filter((process) => process.sessionId === undefined || process.sessionId === sessionId);
      if (processes.length === 0) continue;
      entries.push(
        ...processes.map((process) => {
          const head = [
            process.source,
            process.kind,
            process.status,
            process.title,
            oneLine(process.description),
          ]
            .filter((part) => part.length > 0)
            .join(" · ");
          return process.recoveryDetail ? `${head}\n${process.recoveryDetail}` : head;
        }),
      );
      if (provider.compactionGuidance !== undefined) guidance.push(provider.compactionGuidance);
    }
    // Give both local processes and external providers space when either has many entries.
    const local = entries.splice(0);
    for (let i = 0; i < Math.max(local.length, external.length); i++) {
      const process = local[i];
      const contribution = external[i];
      if (process !== undefined) entries.push(process);
      if (contribution !== undefined) entries.push(contribution);
    }
    if (entries.length === 0) return undefined;
    const header = "Live processes and owned agents:";
    const footer =
      "tmux controls terminal sessions, and circus controls agents. Read other sources for their full details.";
    const max = 6000;
    const omission = '\nMore entries omitted; tmux("list-sessions") and circus ls list them.';
    let content = header;
    let omitted = false;
    for (const entry of entries) {
      const limited =
        entry.length > 1500 ? `${entry.slice(0, 400)}\n…\n${entry.slice(-1097)}` : entry;
      const line = `\n- ${limited}`;
      if (content.length + line.length + footer.length + omission.length + 2 > max) {
        omitted = true;
        break;
      }
      content += line;
    }
    const extra = guidance.join("\n");
    if (extra && content.length + extra.length + footer.length + omission.length + 3 <= max)
      content += `\n${extra}`;
    return `${content}${omitted ? omission : ""}\n${footer}`;
  }

  onDidChange(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  dispose(): void {
    for (const dispose of this.#disposeProviders.values()) dispose();
    this.#disposeProviders.clear();
    this.#providers.clear();
    this.#listeners.clear();
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}

/** Asks for the registry that another module of this session made. */
const REGISTRY_REQUEST = "agent-ide:process-registry";

type RegistryRequest = (registry: AgentIdeProcessRegistry) => void;

/**
 * Return the process registry that all modules of this session share. The first call also lists the
 * active processes for the agent after each compaction, since compaction drops the tool results
 * that named them.
 */
export function agentIdeProcessRegistry(host: Host): AgentIdeProcessRegistry {
  // Each module gets its own host object, so they find the registry through the events.
  let registry: AgentIdeProcessRegistry | undefined;
  host.events.emit(REGISTRY_REQUEST, ((found) => {
    registry = found;
  }) satisfies RegistryRequest);
  if (registry === undefined) {
    const created = new AgentIdeProcessRegistry();
    registry = created;
    host.events.on(REGISTRY_REQUEST, (accept) => {
      (accept as RegistryRequest)(created);
    });
    publishProcesses(host, created);
    listenForKill(host, created);
    let recoverOnNextTurn = false;
    const notice = async (sessionId: string | undefined) => {
      const providers = new Map<string, RecoveryProvider>();
      host.events.emit("agent-ide:recovery-providers", {
        provide: (provider: RecoveryProvider) => providers.set(provider.id, provider),
      });
      const values = await Promise.all(
        [...providers.values()].map((provider) => boundedProviderList(provider, sessionId)),
      );
      return created.compactionNotice(sessionId, values.flat());
    };
    host.on("session_start", (event) => {
      recoverOnNextTurn =
        event.reason === "startup" || event.reason === "reload" || event.reason === "resume";
    });
    host.on("before_agent_start", async (_event, context) => {
      if (!recoverOnNextTurn) return;
      recoverOnNextTurn = false;
      const content = await notice(context.sessionManager.getSessionId());
      if (content !== undefined)
        return { message: { customType: PROCESSES_AFTER_COMPACTION, content, display: false } };
    });
    host.on("session_compact", async (_event, context) => {
      recoverOnNextTurn = false;
      const content = await notice(context.sessionManager.getSessionId());
      if (content === undefined) return;
      host.sendMessage(
        { customType: PROCESSES_AFTER_COMPACTION, content, display: false },
        { deliverAs: "steer" },
      );
    });
  }
  return registry;
}

/** Event-bus name of the published process list. */
export const PROCESSES_EVENT = "agent-ide:processes";

/** Request the current snapshot, including when it has not changed. Payload: `{ version: 1 }`. */
export const PROCESSES_REQUEST_EVENT = "agent-ide:processes:request";

/** Most entries one `agent-ide:processes` payload carries. */
export const MAX_PUBLISHED_PROCESSES = 50;

const MAX_PUBLISHED_TEXT = 300;

/** One process in the `agent-ide:processes` payload. */
export interface PublishedProcess {
  /** Terminal session or resource address, such as `7` or `debug:<id>`. */
  readonly address: string;
  readonly kind: string;
  readonly title: string;
  /** The command or program the process runs. */
  readonly description: string;
  readonly status: AgentIdeProcessStatus;
  readonly cwd?: string;
  /** Start time in milliseconds since the epoch. */
  readonly startedAt?: number;
}

/** Payload of the `agent-ide:processes` event: the full current list, bounded. */
export interface PublishedProcesses {
  readonly version: 1;
  readonly processes: readonly PublishedProcess[];
}

/** Build the bounded, serializable snapshot of the registry's processes. */
export function publishedProcesses(registry: AgentIdeProcessRegistry): PublishedProcesses {
  return {
    version: 1,
    processes: registry
      .list()
      .slice(0, MAX_PUBLISHED_PROCESSES)
      .map((process) => ({
        address: process.source,
        kind: process.kind,
        title: clip(process.title),
        description: clip(process.description),
        status: process.status,
        ...(process.cwd === undefined ? {} : { cwd: clip(process.cwd) }),
        ...(process.startedAt === undefined ? {} : { startedAt: process.startedAt }),
      })),
  };
}

/** Emit the process list on the event bus on every change, whether or not any UI is loaded. */
function publishProcesses(host: Host, registry: AgentIdeProcessRegistry): void {
  let last: string | undefined;
  const publish = (force: boolean) => {
    const payload = publishedProcesses(registry);
    // Providers notify on output changes too; subscribers need only changes to this data.
    const key = JSON.stringify(payload);
    if (!force && key === last) return;
    last = key;
    host.events.emit(PROCESSES_EVENT, payload);
  };
  registry.onDidChange(() => publish(false));
  host.events.on(PROCESSES_REQUEST_EVENT, (payload: unknown) => {
    if (payload === null || typeof payload !== "object" || !("version" in payload)) return;
    if (payload.version === 1) publish(true);
  });
}

/** Event-bus name of a request to end one held process from outside the model's turn. */
export const KILL_EVENT = "agent-ide:kill";

/** Event-bus name of the answer to each `agent-ide:kill` request. */
export const KILL_RESULT_EVENT = "agent-ide:kill-result";

/** Payload of the `agent-ide:kill` event. */
export interface KillRequest {
  readonly version: 1;
  /** Terminal session or resource address of the process, such as `7` or `debug:<id>`. */
  readonly address: string;
}

/**
 * Payload of the `agent-ide:kill-result` event. `stopped`: the process ended. `unknown`: no such
 * process is held, or it already ended. `failed`: the process is held but did not end; `message`
 * says why.
 */
export interface KillResult {
  readonly version: 1;
  readonly address: string;
  readonly outcome: "stopped" | "unknown" | "failed";
  readonly message?: string;
}

/**
 * End the process an `agent-ide:kill` event names and answer with `agent-ide:kill-result`. A bad
 * payload, an unknown address and a failing `stop()` all become a result, never an exception on the
 * emitter's stack.
 */
function listenForKill(host: Host, registry: AgentIdeProcessRegistry): void {
  host.events.on(KILL_EVENT, (payload: unknown) => {
    const request = payload as Partial<KillRequest> | null | undefined;
    if (
      request === null ||
      typeof request !== "object" ||
      request.version !== 1 ||
      typeof request.address !== "string"
    )
      return;
    const address = request.address;
    const reply = (result: Omit<KillResult, "version" | "address">) =>
      host.events.emit(KILL_RESULT_EVENT, { version: 1, address, ...result });
    const process = registry.list().find((candidate) => candidate.source === address);
    if (process === undefined) {
      reply({ outcome: "unknown" });
      return;
    }
    // Ending a process is asynchronous; the result follows once `stop()` settles.
    void Promise.resolve()
      .then(() => process.stop())
      .then(
        () => reply({ outcome: "stopped" }),
        (error: unknown) =>
          reply({
            outcome: "failed",
            message: clip(error instanceof Error ? error.message : String(error)),
          }),
      );
  });
}

function clip(value: string): string {
  return value.length <= MAX_PUBLISHED_TEXT ? value : `${value.slice(0, MAX_PUBLISHED_TEXT - 1)}…`;
}

async function boundedProviderList(
  provider: RecoveryProvider,
  sessionId: string | undefined,
): Promise<string[]> {
  let cancelTimer = () => {};
  try {
    return await Promise.race([
      Promise.resolve().then(() => provider.list(sessionId)),
      new Promise<string[]>((resolve) => {
        const timer = setTimeout(
          () => resolve([unavailableProvider(provider.id, "timed out")]),
          12000,
        );
        cancelTimer = () => clearTimeout(timer);
      }),
    ]);
  } catch {
    return [unavailableProvider(provider.id, "failed")];
  } finally {
    cancelTimer();
  }
}

function unavailableProvider(id: string, reason: string): string {
  return id === "circus"
    ? `Your helpers are not known (${reason}). circus ls lists all agents.`
    : `Recovery provider ${oneLine(id)} unavailable (${reason}).`;
}

/** Custom message type of the process list sent after compaction. */
export const PROCESSES_AFTER_COMPACTION = "agent-ide-processes-after-compaction";

function oneLine(value: string): string {
  const line = value.replaceAll(/\s+/gu, " ").trim();
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
}
