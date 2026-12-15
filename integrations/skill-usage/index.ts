import { appendFile, mkdir, readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectAfterReadHook } from "pi-agent-ide/api/hooks";
import { projectId } from "./project-id.ts";
import {
  formatSkillUsage,
  skillIndex,
  summarizeSkillReads,
  type SkillIndex,
  type SkillReadRecord,
} from "./skill-usage-records.ts";

const DEFAULT_DAYS = 30;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function (pi: ExtensionAPI) {
  const logPath = join(getAgentDir(), "skill-usage", "reads.jsonl");
  const machine = hostname();
  const projects = new Map<string, string | undefined>();
  let session: { id?: string; file?: string } = {};
  let index: SkillIndex | undefined;
  let problem: string | undefined;

  // Pi lists every loaded skill as a `skill:<name>` command, including skills a prompt filter hides.
  const loadedSkills = (): SkillIndex =>
    (index ??= skillIndex(
      pi
        .getCommands()
        .filter((command) => command.source === "skill")
        .map((command) => ({
          name: command.name.replace(/^skill:/, ""),
          path: command.sourceInfo.path,
        })),
    ));

  const project = (cwd: string): string | undefined => {
    if (!projects.has(cwd)) projects.set(cwd, projectId(cwd));
    return projects.get(cwd);
  };

  pi.on("session_start", (_event, ctx) => {
    index = undefined;
    session = { id: ctx.sessionManager.getSessionId(), file: ctx.sessionManager.getSessionFile() };
  });

  Promise.resolve(
    connectAfterReadHook(pi, {
      id: "skill-usage",
      async run(event) {
        if (event.resolvedBy !== "filesystem") return;
        const match = loadedSkills().match(event.resourceSource);
        if (match === undefined) return;
        const repository = project(event.cwd);
        const record: SkillReadRecord = {
          time: new Date().toISOString(),
          machine,
          ...(session.id !== undefined && { sessionId: session.id }),
          ...(session.file !== undefined && { sessionFile: session.file }),
          cwd: event.cwd,
          ...(repository !== undefined && { project: repository }),
          skill: match.skill,
          file: match.file,
          path: event.resourceSource,
          nested: event.nested,
          ...(event.text !== undefined && { complete: event.text.complete }),
        };
        try {
          await mkdir(dirname(logPath), { recursive: true });
          await appendFile(logPath, `${JSON.stringify(record)}\n`);
        } catch (error) {
          problem = `Could not record a skill read: ${errorText(error)}`;
        }
      },
    }),
  ).catch((error: unknown) => {
    problem = `Could not connect to Pi Agent IDE's Read tool: ${errorText(error)}`;
  });

  pi.registerCommand("skill-usage", {
    description: "Show how often agents read each skill: /skill-usage [days], 30 by default",
    handler: async (args, ctx) => {
      const text = args.trim();
      const days = text === "" ? DEFAULT_DAYS : Number(text);
      if (!Number.isInteger(days) || days <= 0) {
        ctx.ui.notify(
          "Usage: /skill-usage [days], where days is a positive whole number.",
          "error",
        );
        return;
      }
      let jsonl = "";
      try {
        jsonl = await readFile(logPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          ctx.ui.notify(`Could not read ${logPath}: ${errorText(error)}`, "error");
          return;
        }
      }
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      const report = formatSkillUsage(
        summarizeSkillReads(jsonl, since, loadedSkills().names),
        days,
        logPath,
      );
      ctx.ui.notify(
        problem === undefined ? report : `${report}\n${problem}`,
        problem === undefined ? "info" : "warning",
      );
    },
  });
}
