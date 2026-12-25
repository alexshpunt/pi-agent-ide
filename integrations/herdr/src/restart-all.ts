import { randomBytes } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

interface RestartApi {
  version: 1;
  restart(input: {
    requestId: string;
    resultFile: string;
    beforeVersion: string;
    discardResult?: boolean;
  }): Promise<void>;
}

type Reply =
  | { status: "starting"; requestId: string; resultFile: string }
  | { status: "pending" | "failed"; error: string };

type PendingItem = { kind?: string; summary?: string; paneHandoff?: string };
const RECHECK_MS = 1_000;

/** Coordinate restart requests without interrupting an active turn or process. */
export class RestartAll {
  private starting = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private prompts = 0;

  promptStarted(): void {
    this.prompts++;
  }

  promptEnded(): void {
    this.prompts = Math.max(0, this.prompts - 1);
  }

  constructor(
    private readonly pi: { events: Pick<ExtensionAPI["events"], "emit"> },
    private readonly ctx: {
      isIdle: ExtensionContext["isIdle"];
      ui: Pick<ExtensionContext["ui"], "notify">;
    },
    private readonly root: string,
    private readonly state: { queued: boolean } = { queued: false },
  ) {
    if (state.queued) this.schedule();
  }

  private api(): RestartApi | undefined {
    let api: RestartApi | undefined;
    this.pi.events.emit("teleport:restart-api", {
      provide: (candidate: unknown) => {
        if (!candidate || typeof candidate !== "object") return;
        const value = candidate as { version?: unknown; restart?: unknown };
        if (value.version === 1 && typeof value.restart === "function")
          api = candidate as RestartApi;
      },
    });
    return api;
  }

  private hazard(): string | undefined {
    if (!this.ctx.isIdle() || this.prompts) return "Agent is busy";
    const items: PendingItem[] = [];
    this.pi.events.emit("agent:pending-work", {
      version: 1,
      purpose: "pane-handoff",
      add: (item: PendingItem) => items.push(item),
    });
    // A task binding is durable session state, not a running wait. Other restorable items,
    // including followed helpers, still represent work whose wake must not be interrupted.
    const hazard = items.find(
      (item) => !(item.kind === "task" && item.paneHandoff === "restore-from-session"),
    );
    return hazard ? `${hazard.kind ?? "work"}: ${hazard.summary ?? "pending"}` : undefined;
  }

  private schedule(): void {
    this.state.queued = true;
    if (this.timer || this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runQueued();
    }, RECHECK_MS);
    this.timer.unref();
  }

  private async runQueued(): Promise<void> {
    if (this.disposed || !this.state.queued || this.starting) return;
    try {
      if (this.hazard()) return this.schedule();
      const api = this.api();
      if (!api) throw new Error("Safe restart receiver unavailable");
      this.starting = true;
      const result = await this.prepare();
      const hazard = this.hazard();
      if (hazard || this.isDisposed()) {
        await unlink(result.resultFile).catch(() => {});
        this.starting = false;
        if (!this.isDisposed()) this.schedule();
        return;
      }
      this.state.queued = false;
      this.start(api, result, true);
    } catch (error) {
      this.starting = false;
      if (!this.isDisposed()) {
        this.state.queued = false;
        this.ctx.ui.notify(`Scheduled restart failed: ${message(error)}`, "error");
      }
    }
  }

  private async prepare(): Promise<{ requestId: string; resultFile: string }> {
    const requestId = randomBytes(16).toString("hex");
    const resultFile = path.join(this.root, `restart-${requestId}.json`);
    await writeFile(resultFile, "", { flag: "wx", mode: 0o600 });
    return { requestId, resultFile };
  }

  private start(
    api: RestartApi,
    result: { requestId: string; resultFile: string },
    discardResult = false,
  ): void {
    void api
      .restart({ ...result, beforeVersion: VERSION, discardResult })
      .catch(async (error: unknown) => {
        this.starting = false;
        try {
          if (discardResult) await unlink(result.resultFile);
          else await this.writeResult(result, { ok: false, error: message(error) });
        } catch (writeError) {
          this.ctx.ui.notify(`Could not report restart failure: ${message(writeError)}`, "error");
        }
        this.ctx.ui.notify(`Restart failed: ${message(error)}`, "error");
      });
  }

  private async writeResult(
    result: { requestId: string; resultFile: string },
    outcome: { ok: false; error: string; pending?: boolean },
  ): Promise<void> {
    const temp = `${result.resultFile}.${randomBytes(8).toString("hex")}.tmp`;
    await writeFile(temp, JSON.stringify({ requestId: result.requestId, ...outcome }), {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temp, result.resultFile);
  }

  /** Respond before starting the process handoff; repeat requests share the queued operation. */
  async request(reply: (result: Reply, sent?: () => void) => void): Promise<void> {
    try {
      if (this.starting || this.state.queued) {
        reply({ status: "pending", error: "Restart already scheduled" });
        return;
      }
      const api = this.api();
      if (!api) {
        reply({ status: "failed", error: "Safe restart receiver unavailable" });
        return;
      }
      const hazard = this.hazard();
      if (hazard) {
        this.schedule();
        reply({ status: "pending", error: hazard });
        return;
      }
      this.starting = true;
      const result = await this.prepare();
      const beforeReply = this.hazard();
      if (beforeReply || this.disposed) {
        await unlink(result.resultFile).catch(() => {});
        this.starting = false;
        this.schedule();
        reply({ status: "pending", error: beforeReply ?? "Session closing" });
        return;
      }
      reply({ status: "starting", ...result }, () => {
        const afterReply = this.hazard();
        if (afterReply || this.disposed) {
          this.starting = false;
          this.schedule();
          void this.writeResult(result, {
            ok: false,
            pending: true,
            error: afterReply ?? "Session closing",
          });
          return;
        }
        this.start(api, result);
      });
    } catch (error) {
      this.starting = false;
      reply({ status: "failed", error: message(error) });
    }
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
