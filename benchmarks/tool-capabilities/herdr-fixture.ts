import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Deterministic Herdr bridge for capability attempts. No real agent is launched. */
export default async function fixture(pi: ExtensionAPI) {
  let cwd = "";
  let launched = false;
  let ownerSession = "";
  let asleep = false;
  let closed = false;
  let childOpen = false;
  let busy = false;
  let restored = false;
  let parked = false;
  /** The launched helper, or the one restored from its bookmark. */
  const isChild = (terminal: string) =>
    (terminal === "fixture/t9" && launched) || (terminal === "fixture/t10" && restored);
  const sleeping = { state: "asleep", status: "done", slept_at: 1794873600000 };
  const owners = new Map<string, string>();
  let revision = 0;
  pi.on("session_start", async (_event, context) => {
    cwd = context.cwd;
    ownerSession = context.sessionManager.getSessionId();
    asleep = await readFile(path.join(cwd, "sleep-fixture.txt"), "utf8").then(
      (value) => value === "asleep\n",
      () => false,
    );
    closed = await readFile(path.join(cwd, "exit-fixture.txt"), "utf8").then(
      (value) => value === "closed\n",
      () => false,
    );
    childOpen = await readFile(path.join(cwd, "tree-fixture.txt"), "utf8").then(
      (value) => value === "tree\n",
      () => false,
    );
    busy = await readFile(path.join(cwd, "busy-fixture.txt"), "utf8").then(
      (value) => value === "busy\n",
      () => false,
    );
  });
  const record = (text: string) => appendFile(path.join(cwd, "herdr-journal.txt"), `${text}\n`);
  pi.events.on("herdr:bridge", (request: unknown) => {
    const bridge = {
      version: 1,
      async origin() {
        return { terminal: "fixture/t0", pid: 2, session: ownerSession };
      },
      async command(name: string, args: Record<string, unknown>) {
        if (name === "workflow.get")
          return {
            profiles: [
              {
                id: "research",
                name: "Research",
                model: "fixture/model",
                description: "Research tasks",
              },
            ],
          };
        if (name === "machine.list")
          return { local: { name: "fixture", id: "fixture-id" }, machines: [] };
        if (name === "agent.list")
          return {
            agents: [
              { terminal: "fixture/t0", name: "fixture-sender", state: "live", status: "done" },
              ...(closed
                ? []
                : [
                    {
                      terminal: "fixture/t7",
                      name: "fixture-agent",
                      state: "live",
                      status: "done",
                      ...(asleep ? sleeping : {}),
                    },
                  ]),
              ...(launched
                ? [{ terminal: "fixture/t9", name: "fixture-child", state: "live", status: "done" }]
                : []),
              ...(restored
                ? [
                    {
                      terminal: "fixture/t10",
                      name: "fixture-child",
                      state: "live",
                      status: "done",
                    },
                  ]
                : []),
            ],
          };
        if (name === "agent.inspect") {
          const terminal = String(args.terminal);
          if (terminal !== "fixture/t7" && !isChild(terminal)) throw Error("No such terminal");
          if (terminal === "fixture/t7" && closed)
            return {
              terminal,
              name: "fixture-agent",
              state: "finished",
              exited: true,
              pid: 1,
              session: "fixture-session",
              exit: {
                kind: "agent",
                terminal: "fixture/t99",
                session: "closer-session",
                at: 1794873600000,
              },
              inspection: {
                busy: false,
                failed: true,
                lastError: "stale-tool-error-fixture",
                omitted: { calls: 0, reasoning: 0 },
                events: [],
              },
            };
          if (terminal === "fixture/t7" && asleep)
            return {
              terminal,
              name: "fixture-agent",
              ...sleeping,
              pid: 1,
              session: "fixture-session",
              inspection: {
                busy: false,
                failed: false,
                omitted: { calls: 0, reasoning: 0 },
                events: [],
              },
            };
          return {
            terminal,
            name: "fixture-agent",
            state: "live",
            pid: 1,
            session: "fixture-session",
            inspection: {
              busy: false,
              failed: false,
              aborted: terminal === "fixture/t7",
              pending: [
                {
                  kind: "shell",
                  summary: "fixture-build · /fixture",
                  state: "running",
                  wakes: true,
                  startedAt: 1794873600000,
                },
              ],
              pendingOmitted: 0,
              omitted: { calls: 0, reasoning: 0 },
              events: [{ kind: "reply", at: "2026-11-17T00:00:00Z", text: "fixture-reply" }],
            },
          };
        }
        if (name === "agent.history" && isChild(String(args.terminal))) {
          return {
            items: [{ index: 0, at: "2026-11-17T00:00:00Z", kind: "reply", text: "fixture-reply" }],
          };
        }
        if (name === "agent.descendants") {
          const terminal = String(args.terminal);
          if (
            terminal !== "fixture/t7" &&
            !isChild(terminal) &&
            !(terminal === "fixture/t8" && childOpen)
          )
            throw Error("No such terminal");
          return {
            target: {
              terminal,
              name: terminal === "fixture/t7" ? "fixture-agent" : "fixture-child",
              state: "live",
              status: "done",
              exited: false,
              pid: 1,
              session: "fixture-session",
              owner: null,
              orphan: false,
            },
            // The tree case: a replica the fixture agent owns, until it is closed.
            descendants:
              terminal === "fixture/t7" && childOpen
                ? [
                    {
                      terminal: "fixture/t8",
                      name: "fixture-replica",
                      parent: "fixture/t7",
                      depth: 1,
                      relation: "replica",
                      state: "live",
                      status: "done",
                      exited: false,
                      orphan: false,
                      pid: 1,
                      session: "fixture-session",
                    },
                  ]
                : [],
          };
        }
        if (name === "agent.helper-locate") return null;
        if (name === "agent.ownership") {
          const terminal = String(args.terminal);
          const current = owners.get(terminal);
          if (terminal === "fixture/t0" && args.action === "read")
            return { owner: { terminal: "fixture/t7", session: "fixture-session" }, revision: 0 };
          if (args.action === "claim") {
            if (current && current !== ownerSession) throw Error("Agent already owned");
            owners.set(terminal, ownerSession);
            revision++;
          } else if (args.action === "release") {
            if (current !== ownerSession || args.revision !== revision)
              throw Error("Ownership changed");
            owners.delete(terminal);
            revision++;
          }
          return {
            owner: owners.has(terminal)
              ? { terminal: "fixture/t0", session: owners.get(terminal) }
              : null,
            revision,
          };
        }
        if (name === "agent.replicate") {
          const rows = (await readFile(String(args.session), "utf8")).trim().split("\n");
          const header = JSON.parse(rows[0] ?? "null") as { id?: unknown } | null;
          if (typeof header?.id !== "string") throw Error("Invalid copied session");
          launched = true;
          owners.set("fixture/t9", ownerSession);
          await record(`replicate:${String(args.name)}`);
          return { terminal: "fixture/t9", tab: "fixture/tb9", space: "fixture/sp1" };
        }
        if (name === "agent.subagent") {
          if (args.profile !== "research") throw Error("Unknown profile");
          if (typeof args.askUser !== "boolean") throw Error("Missing askUser permission");
          const folder = path.resolve(String(args.folder));
          const parent = path.resolve(cwd);
          const inside = (a: string, b: string) =>
            b === a || b.startsWith(a.endsWith(path.sep) ? a : `${a}${path.sep}`);
          const guest = inside(parent, folder) || inside(folder, parent);
          if ((args.guest === true) !== guest) throw Error("Incorrect guest launch flag");
          launched = true;
          owners.set("fixture/t9", ownerSession);
          await record(`subagent:${String(args.name)}:${args.profile}`);
          return {
            outcome: "started",
            terminal: "fixture/t9",
            model: "fixture/model",
          };
        }
        if (name === "agent.park") {
          if (args.terminal !== "fixture/t9" || !launched) throw Error("No such terminal");
          // A pending command blocks parking, as a working agent would in the App.
          if (busy)
            throw Object.assign(new Error("The helper still has a pending command"), {
              code: "HERDR_NOT_SUBMITTED",
              effect: "not-applied",
              reason: "refused",
              refusal: {
                code: "HERDR_PARK_WORKING",
                data: {
                  reason: "pending",
                  items: [{ kind: "shell", summary: "fixture-build · /fixture" }],
                },
              },
            });
          launched = false;
          parked = true;
          owners.delete("fixture/t9");
          await record("park:fixture/t9");
          return {
            outcome: "parked",
            bookmark: "pk-fixture",
            name: "fixture-child",
            terminal: "fixture/t9",
            session: "fixture-session",
            sessionFile: "/fixture/child.jsonl",
            relation: "subagent",
          };
        }
        if (name === "agent.parked")
          return {
            items: parked
              ? [
                  {
                    id: "pk-fixture",
                    name: "fixture-child",
                    state: "parked",
                    relation: "subagent",
                    parkedAt: 1794873600000,
                    task: "Inspect the fixture",
                    child: {
                      session: "fixture-session",
                      sessionFile: "/fixture/child.jsonl",
                      folder: "/fixture",
                      machine: "fixture",
                      model: "fixture/model",
                      thinking: "off",
                      depth: 1,
                    },
                  },
                ]
              : [],
          };
        if (name === "agent.restore") {
          if (!parked || args.id !== "pk-fixture") throw Error("Unknown bookmark");
          parked = false;
          restored = true;
          owners.set("fixture/t10", ownerSession);
          await record(
            `restore:pk-fixture:${typeof args.message === "string" ? args.message : ""}`,
          );
          return {
            outcome: "restored",
            terminal: "fixture/t10",
            name: "fixture-child",
            bookmark: "pk-fixture",
            session: "fixture-session",
            sessionFile: "/fixture/child.jsonl",
            relation: "subagent",
            confirmed: true,
          };
        }
        if (name === "agent.parked.forget") {
          if (!parked || args.id !== "pk-fixture") throw Error("Unknown bookmark");
          parked = false;
          await record("forget:pk-fixture");
          return { outcome: "forgotten", id: "pk-fixture", name: "fixture-child" };
        }
        if (name === "agent.send" || name === "agent.remove") {
          const terminal = String(args.terminal);
          if (
            (terminal !== "fixture/t7" &&
              !isChild(terminal) &&
              !(terminal === "fixture/t8" && childOpen)) ||
            args.pid !== 1 ||
            args.session !== "fixture-session"
          )
            throw Error("PID or session changed");
          if (name === "agent.send") {
            if (terminal === "fixture/t7" && asleep) {
              await record(`wake:${terminal}`);
              asleep = false;
            }
            await record(`send:${terminal}:${String(args.message)}`);
            // Simulate a lost confirmation after the recipient accepted the message.
            if (args.message === "uncertain-fixture") throw Error("fixture transport disconnected");
          } else {
            await record(`remove:${terminal}`);
            if (terminal === "fixture/t9") launched = false;
            if (terminal === "fixture/t10") restored = false;
            if (terminal === "fixture/t8") childOpen = false;
          }
          return { outcome: name === "agent.send" ? "submitted" : "removed" };
        }
        throw Error(`Unexpected bridge command ${name}`);
      },
    };
    (request as { provide(api: unknown): void }).provide({
      ...bridge,
      async commandTracked(name: string, args: Record<string, unknown>) {
        return {
          id: "fixture-request",
          revision: "fixture-revision",
          result: await bridge.command(name, args),
        };
      },
    });
  });
}
