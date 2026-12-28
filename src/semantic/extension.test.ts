import path from "node:path";
import { expect, test, vi } from "vitest";
import { withSearchPrograms } from "#src/plugins/pi-agent-ide-terminal/src/search-programs.ts";
import {
  createSemanticExtension,
  SEMANTIC_SETTINGS_CHANGED_EVENT,
  type SemanticBackend,
} from "./extension.ts";

type Context = ReturnType<typeof context>;
type Sections = Record<string, string>;
type Handler = (event: unknown, context: Context) => Promise<void>;
type Command = { handler(args: string, context: Context): Promise<void> };

function host() {
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, Command>();
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const pi = {
    events: {
      on: (event: string, listener: (data: unknown) => void) => {
        const set = listeners.get(event) ?? new Set();
        listeners.set(event, set);
        set.add(listener);
        return () => set.delete(listener);
      },
      emit: (event: string, data: unknown) => {
        for (const listener of listeners.get(event) ?? []) listener(data);
      },
    },
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
  };
  return {
    pi: pi as never,
    index: (project: Context) => commands.get("semantic-index")?.handler("", project),
    /** The section that the agent gets at the start of a request. */
    async section(project: Context) {
      const sections: Sections = {};
      await handlers.get("before_agent_start")?.({ systemPromptOptions: { sections } }, project);
      return sections.semantic_search;
    },
    async settingsChanged(cwd: string) {
      const pending: Promise<void>[] = [];
      pi.events.emit(SEMANTIC_SETTINGS_CHANGED_EVENT, {
        cwd,
        waitUntil: (promise: Promise<void>) => pending.push(promise),
      });
      await Promise.all(pending);
    },
  };
}

const context = (cwd: string) => ({ cwd, mode: "tui", hasUI: true, ui: { notify: vi.fn() } });

function backend(command: string, indexed: boolean) {
  let usable = indexed;
  return {
    name: command,
    command,
    programDirectory: vi.fn(async () => (usable ? `/programs/${command}` : undefined)),
    index: vi.fn(async () => {
      usable = true;
    }),
  } satisfies SemanticBackend;
}

const bashPath = () => withSearchPrograms({ PATH: "/usr/bin" }).PATH?.split(path.delimiter) ?? [];

test("an invalid engine setting does not stop the IDE and selects no other engine", async () => {
  const h = host();
  const colgrep = backend("colgrep", true);
  await createSemanticExtension({ colgrep, vera: colgrep }, async () => "invalid")(h.pi);
  const project = context("/project");
  expect(await h.section(project)).toBeUndefined();
  await h.index(project);
  expect(project.ui.notify.mock.calls.some((call) => call[1] === "error")).toBe(true);
  expect(colgrep.programDirectory).not.toHaveBeenCalled();
  expect(colgrep.index).not.toHaveBeenCalled();
});

test("Bash has the program of the selected engine only when the project has its index", async () => {
  const h = host();
  let selected = "colgrep";
  const vera = backend("vera", false);
  await createSemanticExtension(
    { colgrep: backend("colgrep", true), vera },
    async () => selected,
  )(h.pi);
  const project = context("/project");
  expect(await h.section(project)).toContain("colgrep");
  expect(bashPath()).toContain("/programs/colgrep");

  selected = "vera";
  await h.settingsChanged(project.cwd);
  expect(bashPath().filter((directory) => directory.startsWith("/programs"))).toEqual([]);
  expect(await h.section(project)).toBeUndefined();

  await h.index(project);
  expect(vera.index).toHaveBeenCalledOnce();
  expect(bashPath()).toContain("/programs/vera");
  expect(await h.section(project)).toContain("vera");
});

test("a program that the user has in PATH keeps its place", async () => {
  const h = host();
  const colgrep = { ...backend("colgrep", true), programDirectory: async () => "/usr/bin" };
  await createSemanticExtension({ colgrep, vera: colgrep }, async () => "colgrep")(h.pi);
  await h.section(context("/project"));
  expect(bashPath().filter((directory) => directory === "/usr/bin")).toHaveLength(1);
});
