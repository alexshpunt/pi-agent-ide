import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readNearestLinearProject } from "pi-agent-ide/api/linear-project";
import type { NoticeInput, NoticeKind, NoticeReply, NoticeRun } from "./broker/notices.ts";

/** The projects a manager folder subscribes to, from its `.linear-project`. */
export async function projectsIn(cwd: string): Promise<string[]> {
  let value: unknown;
  try {
    const binding = await readNearestLinearProject(cwd);
    if (!binding) return [];
    value = JSON.parse(binding.contents);
  } catch {
    return [];
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const binding = value as Record<string, unknown>;
  const channels: unknown[] = Array.isArray(binding.listen) ? binding.listen : [binding.listen];
  const candidates: unknown[] = channels.includes("ci")
    ? [binding.project, ...(Array.isArray(binding.projects) ? (binding.projects as unknown[]) : [])]
    : [];
  if (channels.includes("alarms")) candidates.push(":alarms");
  return [
    ...new Set(
      candidates
        .filter((project): project is string => typeof project === "string" && !!project.trim())
        .map((project) => project.trim()),
    ),
  ];
}

/** Whether a saved TUI or RPC session is the manager of its folder, which gets the project's
 * messages. RPC clients must be the long-lived Herdr pane rather than a subprocess inheriting
 * its environment. */
export const isManagerSession = (mode: string) =>
  process.env.HERDR_GUEST !== "1" &&
  (mode === "tui" || process.env.PI_HERDR_RPC_OWNER === String(process.ppid));

/** Marks a session that asked for a CI notice, so that a resumed session listens again. */
export const CI_NOTICE_ENTRY = "github-ci-notice";

// A request reads GitHub a few times before it answers; a line in a card must not slow a read.
const REQUEST_TIMEOUT_MS = 60_000;
const OFFER_TIMEOUT_MS = 1_000;

export const brokerSocketPath = () =>
  process.env.PI_GITHUB_BROKER_SOCKET ||
  join(homedir(), ".local/state/pi-agent-github/broker.sock");

type Question = NoticeInput | { action: "offers" };

/** One question to the broker on a short connection of its own. */
function askBroker(
  question: Question,
  timeout: number,
  signal?: AbortSignal,
): Promise<NoticeReply> {
  return new Promise((resolve) => {
    const path = brokerSocketPath();
    const unavailable = (error: string) => resolve({ ok: false, error });
    if (!existsSync(path)) {
      unavailable("No CI broker runs on this machine, so CI notices are not available.");
      return;
    }
    const socket = createConnection(path);
    let buffer = "";
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.destroy();
    };
    const fail = (error: string) => {
      finish();
      unavailable(error);
    };
    const abort = () => fail("The CI notice request was cancelled.");
    const timer = setTimeout(
      () => fail("The CI broker did not answer in time. Repeating adds no second request."),
      timeout,
    );
    signal?.addEventListener("abort", abort);
    socket.setEncoding("utf8");
    socket.on("connect", () =>
      socket.write(`${JSON.stringify({ type: "ci-notice", ...question })}\n`),
    );
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end === -1) return;
      finish();
      try {
        resolve(JSON.parse(buffer.slice(0, end)) as NoticeReply);
      } catch {
        unavailable("The CI broker sent an invalid reply.");
      }
    });
    socket.on("error", () => fail("The CI broker is not reachable."));
    socket.on("close", () =>
      fail(
        "The CI broker closed the connection without an answer: it is restarting, or too old for CI notices. Repeating adds no second request.",
      ),
    );
  });
}

export interface NoticeAddress {
  source: string;
  repository: string;
  /** Absent when the address names a commit by a short or malformed SHA. */
  target?: { kind: NoticeKind; ref: string };
}

export function parseNoticeAddress(source: string): NoticeAddress | undefined {
  const match =
    /^github:\/\/([A-Za-z0-9_-]+\/[A-Za-z0-9._-]+)\/(commits\/[^/?#]+|pulls\/[^/?#]+|actions\/runs\/[^/?#]+)\/ci-notice$/.exec(
      source,
    );
  if (!match) return undefined;
  const [, repository, path] = match;
  const ref = path.slice(path.lastIndexOf("/") + 1);
  const target = path.startsWith("commits/")
    ? /^[0-9a-f]{40}$/i.test(ref) && { kind: "commit" as const, ref: ref.toLowerCase() }
    : /^[1-9][0-9]*$/.test(ref) && {
        kind: path.startsWith("pulls/") ? ("pull" as const) : ("run" as const),
        ref,
      };
  return { source, repository, ...(target ? { target } : {}) };
}

/** The address a read offers, only where the broker would accept it: `otherBranch` marks a target
 * that needs a receiver which sends the runs of every branch. */
export async function ciNoticeLine(
  owner: string,
  repo: string,
  kind: NoticeKind,
  ref: string | number,
  signal?: AbortSignal,
  otherBranch = kind === "pull",
): Promise<string | undefined> {
  const reply = await askBroker({ action: "offers" }, OFFER_TIMEOUT_MS, signal);
  if (!reply.ok || (otherBranch && !reply.allBranches)) return undefined;
  const collection = { commit: "commits", pull: "pulls", run: "actions/runs" }[kind];
  return `CI notice: github://${owner}/${repo}/${collection}/${ref}/ci-notice`;
}

export interface NoticeResult {
  source: string;
  text: string;
  refused?: boolean;
}

const runsText = (runs: NoticeRun[]) =>
  runs.map((run) => `${run.name}: ${run.conclusion ?? run.status} ${run.url}`).join("\n");

/** The session side of CI notices: the three editor actions and the pending-work item. */
export class CiNoticeClient {
  readonly #pi: ExtensionAPI;
  readonly #waiting = new Map<string, { summary: string; startedAt: number }>();
  #session: { id: string; cwd: string; manager: boolean } | undefined;
  /** Set by the listener: connect to the broker if it is not connected. */
  listen: () => void = () => {};

  constructor(pi: ExtensionAPI) {
    this.#pi = pi;
    pi.events.on("agent:pending-work", (value: unknown) => {
      const request = value as { version?: unknown; add?: unknown } | null;
      if (request?.version !== 1 || typeof request.add !== "function") return;
      const add = request.add as (item: unknown) => void;
      for (const item of this.#waiting.values())
        add({
          kind: "ci notice",
          state: "waiting",
          wakes: true,
          wakeOn: "CI finished",
          ...item,
        });
    });
    pi.on("session_start", (_event, ctx) => {
      this.#waiting.clear();
      // A later message can wake only a long-lived session that saves what it receives.
      this.#session =
        ctx.sessionManager.getSessionFile() && (ctx.mode === "tui" || ctx.mode === "rpc")
          ? {
              id: ctx.sessionManager.getSessionId(),
              cwd: ctx.cwd,
              manager: isManagerSession(ctx.mode),
            }
          : undefined;
    });
  }

  waiting(address: string, sha: string, startedAt: number): void {
    const repository = address.slice("github://".length).split("/", 2).join("/");
    this.#waiting.set(address, { summary: `${repository} ${sha.slice(0, 7)}`, startedAt });
  }

  /** The message arrived or the request is gone. */
  done(address: string): void {
    this.#waiting.delete(address);
  }

  /** What the broker still has open for this session, as it says on each subscription. */
  restore(requests: { address: string; sha: string; requestedAt: number }[]): void {
    this.#waiting.clear();
    for (const item of requests) this.waiting(item.address, item.sha, item.requestedAt);
  }

  async #ask(
    action: "request" | "status" | "cancel",
    address: NoticeAddress,
    signal?: AbortSignal,
  ): Promise<NoticeReply> {
    if (!address.target)
      return {
        ok: false,
        error: "Use the full 40-character commit SHA: GitHub lists no runs for a short one.",
      };
    if (!this.#session)
      return {
        ok: false,
        error:
          "A later message cannot wake this session (print or JSON mode, or an unsaved session).",
      };
    return askBroker(
      {
        action,
        session: this.#session.id,
        // The broker marks a red result its project was told about; only the manager was.
        projects: this.#session.manager ? await projectsIn(this.#session.cwd) : [],
        repository: address.repository,
        target: address.target,
      },
      REQUEST_TIMEOUT_MS,
      signal,
    );
  }

  async request(address: NoticeAddress, signal?: AbortSignal): Promise<NoticeResult> {
    const reply = await this.#ask("request", address, signal);
    const { source } = address;
    if (!reply.ok)
      return { source, refused: true, text: `CI notice request failed: ${reply.error}` };
    const open = reply.address ?? source;
    const what = `${address.repository} commit ${reply.sha}${address.target?.kind === "pull" ? ` (PR #${address.target.ref})` : ""}`;
    if (reply.state === "already-delivered")
      return {
        source: open,
        text: `The CI notice for ${what} was already delivered for these runs. No second message.`,
      };
    this.waiting(open, reply.sha ?? "", Date.now());
    this.#pi.appendEntry(CI_NOTICE_ENTRY, { address: open });
    this.listen();
    const runs = reply.runs ?? [];
    const lines =
      reply.state === "finished"
        ? [`CI has already finished for ${what}. The message follows.`]
        : [
            `CI notice ${reply.state === "already-requested" ? "was already requested" : "requested"} for ${what}.`,
            runs.length
              ? `Runs so far:\n${runsText(runs)}`
              : `No workflow run yet. If none appears within ${reply.noRunMinutes} minutes, the message says so.`,
            "One message arrives here when all runs have finished. Do not poll and do not set a timer.",
          ];
    return { source: open, text: [...lines, `Read or delete: ${open}`].join("\n") };
  }

  async status(address: NoticeAddress, signal?: AbortSignal): Promise<string> {
    const reply = await this.#ask("status", address, signal);
    if (!reply.ok) return `CI notice unavailable: ${reply.error}`;
    if (reply.state === "open")
      return `CI notice open for ${address.repository} commit ${reply.sha}. Runs as of the last event:\n${runsText(reply.runs ?? []) || "none yet"}\nDelete ${address.source} to cancel.`;
    if (reply.state === "sent")
      return `CI notice sent for ${address.repository} commit ${reply.sha}.\n${runsText(reply.runs ?? [])}`;
    return `No CI notice requested.\nWrite ${address.source} to get one message when CI finishes.`;
  }

  async cancel(address: NoticeAddress, signal?: AbortSignal): Promise<NoticeResult> {
    const reply = await this.#ask("cancel", address, signal);
    const { source } = address;
    if (!reply.ok)
      return { source, refused: true, text: `CI notice cancel failed: ${reply.error}` };
    this.done(reply.address ?? source);
    return {
      source,
      text:
        reply.state === "cancelled"
          ? `CI notice cancelled: ${source}`
          : `No CI notice was open: ${source}`,
    };
  }
}
