// Reports when Linear's MCP tool list no longer offers what is still needed from it.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { asArrayOfUnknown, asRecord, type McpTool } from "#axi/types.ts";
import { readRepoProject } from "#axi/lib/repo-project.ts";
import { entityFilter } from "./reads.ts";
import { nodes } from "./shapes.ts";
import type { LinearApi } from "./transport.ts";

/**
 * The listed operations still in use, with the inputs sent to each. The old operations are not
 * listed at all, so their removal shows only when a call is refused.
 */
const NEEDED: Readonly<Record<string, readonly string[]>> = {
  UpdateIssue: ["issue", "description"],
  RetrieveEntities: ["entities", "selectByType"],
};

export function listDifferences(tools: readonly McpTool[]): string[] {
  return Object.entries(NEEDED).flatMap(([name, sent]) => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) return [`\`${name}\` is no longer listed`];
    const schema = asRecord(tool.inputSchema);
    const properties = asRecord(schema?.properties) ?? {};
    const required = (asArrayOfUnknown(schema?.required) ?? []).map(String);
    return [
      ...sent
        .filter((input) => !Object.hasOwn(properties, input))
        .map((input) => `\`${name}\` no longer takes \`${input}\``),
      ...required
        .filter((input) => !sent.includes(input))
        .map((input) => `\`${name}\` now requires \`${input}\``),
    ];
  });
}

export interface ProjectNotice {
  id: string;
  project: string;
  message: string;
}

export interface Undelivered {
  difference: string;
  reason: string;
  /** Seen as a refused call, which a later list cannot confirm. */
  refused?: boolean;
}

interface WatchState {
  delivered: string[];
  pending: Undelivered[];
}

export const watchStatePath = (env: NodeJS.ProcessEnv): string =>
  join(env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "linear-mcp-watch.json");

export async function readWatchState(path: string): Promise<WatchState> {
  try {
    const value = asRecord(JSON.parse(await readFile(path, "utf8")));
    return {
      delivered: (asArrayOfUnknown(value?.delivered) ?? []).map(String),
      pending: (asArrayOfUnknown(value?.pending) ?? []).flatMap((item) => {
        const entry = asRecord(item);
        return typeof entry?.difference === "string"
          ? [
              {
                difference: entry.difference,
                reason: String(entry.reason),
                refused: entry.refused === true,
              },
            ]
          : [];
      }),
    };
  } catch {
    // No state yet, or a damaged one: at worst a notice the broker already knows is sent again.
    return { delivered: [], pending: [] };
  }
}

/** One id per difference and project, so the broker drops a repeat. */
function noticeId(difference: string, project: string): string {
  const hex = createHash("sha256").update(`${project}\n${difference}`).digest("hex");
  return [8, 4, 4, 4, 12]
    .map((length, index, sizes) => {
      const start = sizes.slice(0, index).reduce((sum, size) => sum + size, 0);
      return hex.slice(start, start + length);
    })
    .join("-");
}

export interface BoundProject {
  /** The project as the repository names it, read without a request. */
  name: string;
  /** Its UUID, looked up in Linear. */
  id: () => Promise<string | undefined>;
}

export interface McpListWatchOptions {
  statePath: string;
  /** The Linear project bound to the repository in use. */
  project: () => Promise<BoundProject | undefined>;
  /** Resolves with why the notice was not accepted, or nothing when it was. */
  deliver: (notice: ProjectNotice) => Promise<string | undefined>;
}

export class McpListWatch {
  private readonly options: McpListWatchOptions;

  constructor(options: McpListWatchOptions) {
    this.options = options;
  }

  /** A freshly loaded tool list; what was not delivered before is tried again. */
  async listed(tools: readonly McpTool[]): Promise<void> {
    await this.report(
      listDifferences(tools).map((difference) => ({ difference, refused: false })),
      true,
    );
  }

  /** Linear said it has no such tool. */
  async refused(name: string): Promise<void> {
    await this.report([{ difference: `\`${name}\` is no longer offered`, refused: true }], false);
  }

  /** Never fails the operation being served. */
  private async report(
    found: Array<{ difference: string; refused: boolean }>,
    fromList: boolean,
  ): Promise<void> {
    try {
      const state = await readWatchState(this.options.statePath);
      // A newer list replaces what the last one showed; refused calls are kept.
      const kept = state.pending.filter((entry) => !fromList || entry.refused);
      const due = new Map(
        [...kept, ...found].map((entry) => [entry.difference, entry.refused === true]),
      );
      const bound = await this.options.project().catch(() => undefined);
      const delivered = new Set(state.delivered);
      // Remembered under the name as bound, so a reported difference costs no request.
      const unreported = [...due].filter(
        ([difference]) => !bound || !delivered.has(noticeId(difference, bound.name)),
      );
      if (!unreported.length) {
        if (state.pending.length) await this.save({ ...state, pending: [] });
        return;
      }
      const project = await bound?.id().catch(() => undefined);
      const pending: Undelivered[] = [];
      for (const [difference, refused] of unreported) {
        if (!bound || !project) {
          const reason = bound
            ? "the Linear project bound to this repository was not found"
            : "no Linear project is bound to this repository";
          pending.push({ difference, refused, reason });
          continue;
        }
        const reason = await this.options.deliver({
          id: noticeId(difference, project),
          project,
          message: `Linear's MCP tools changed: ${difference}. The Linear integration (pi-agent-linear) may need an update.`,
        });
        if (reason === undefined) delivered.add(noticeId(difference, bound.name));
        else pending.push({ difference, refused, reason });
      }
      await this.save({ delivered: [...delivered], pending });
    } catch {
      // A read-only agent folder must not break the Linear call.
    }
  }

  private async save(state: WatchState): Promise<void> {
    const { statePath } = this.options;
    await mkdir(dirname(statePath), { recursive: true });
    const temporary = `${statePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`);
    await rename(temporary, statePath);
  }
}

const BROKER_TIMEOUT_MS = 2000;

/** Hands a notice to the CI broker, which delivers it to the project's sessions. */
export function brokerDelivery(env: NodeJS.ProcessEnv): McpListWatchOptions["deliver"] {
  const path =
    env.PI_GITHUB_BROKER_SOCKET ||
    join(env.HOME ?? homedir(), ".local/state/pi-agent-github/broker.sock");
  return (notice) =>
    new Promise((resolve) => {
      const socket = createConnection(path);
      let buffer = "";
      const finish = (reason?: string) => {
        clearTimeout(timer);
        socket.destroy();
        resolve(reason);
      };
      const timer = setTimeout(() => finish("the CI broker did not answer"), BROKER_TIMEOUT_MS);
      socket.setEncoding("utf8");
      socket.on("connect", () =>
        socket.write(`${JSON.stringify({ type: "project-notice", ...notice })}\n`),
      );
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        const end = buffer.indexOf("\n");
        if (end === -1) return;
        let answer: Record<string, unknown> | undefined;
        try {
          answer = asRecord(JSON.parse(buffer.slice(0, end)));
        } catch {
          answer = undefined;
        }
        if (answer?.type === "project-notice-ack") finish();
        else if (typeof answer?.reason === "string")
          finish(`the CI broker refused it: ${answer.reason}`);
        else finish("the CI broker sent an invalid reply");
      });
      socket.on("error", () => finish("no CI broker is reachable"));
      socket.on("close", () => finish("the CI broker closed the connection"));
    });
}

/** The watch of a normal run: state under the agent folder, notices through the broker. */
export function listWatch(options: {
  api: LinearApi;
  cwd: string;
  env: NodeJS.ProcessEnv;
}): McpListWatch {
  const { api, cwd, env } = options;
  return new McpListWatch({
    statePath: watchStatePath(env),
    deliver: brokerDelivery(env),
    project: async () => {
      const bound = await readRepoProject(cwd);
      if (!bound) return undefined;
      const id = async () => {
        const data = await api.read(
          "query LinearWatchProject($filter: ProjectFilter) { projects(filter: $filter, first: 2) { nodes { id } } }",
          { filter: entityFilter(bound.project) },
        );
        const found = nodes(data.projects);
        return found.length === 1 ? String(found[0]?.id).toLowerCase() : undefined;
      };
      return { name: bound.project, id };
    },
  });
}
