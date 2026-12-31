import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { OutputWatches } from "#src/terminal/output-watches.ts";
import { TerminalSessionManager } from "#src/terminal/session-manager.ts";
import { resolveShellProfile } from "#src/terminal/shell-profile.ts";
import { runTmux } from "#src/terminal/tmux/run.ts";

const managers: TerminalSessionManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
});

/** A terminal with a real program, and `tmux` for it. */
function terminal(command: string, cwd = process.cwd()) {
  const manager = new TerminalSessionManager();
  managers.push(manager);
  const messages: string[] = [];
  const watches = new OutputWatches({ sendMessage: ({ content }) => messages.push(content) });
  manager.onDidChange((session) => watches.outputCame(session));
  manager.onDidComplete((session) => watches.ended(session));
  const start = (next: string, name?: string) =>
    manager.start({
      command: next,
      ...(name === undefined ? {} : { name }),
      background: true,
      cwd,
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });
  const session = start(command);
  const controller = new AbortController();
  const tmux = async (input: string): Promise<string> =>
    await runTmux(input, { manager, watches, owner: () => undefined, signal: controller.signal });
  return { manager, session, start, tmux, controller, messages };
}

const installed = (program: string): boolean =>
  spawnSync("sh", ["-c", `command -v ${program}`]).status === 0;

describe.runIf(process.platform !== "win32")("tmux", () => {
  test("a server gets ready, stops with C-c and returns its exit code", async () => {
    const { tmux } = terminal(
      "trap 'echo bye; exit 3' INT; sleep 0.2; echo ready; sleep 30 & wait",
    );

    expect(await tmux("wait-for-text -E 'ready|Error'")).toBe("ready");
    expect(await tmux("send-keys C-c")).toBe("");
    expect(await tmux("wait-for-exit")).toBe("3");
    expect(await tmux("capture-pane -p")).toContain("bye");
  });

  test("text from before the last keys does not end a wait, and text that a wait found is old", async () => {
    const { tmux } = terminal(
      "while printf 'name? '; read -r name; do sleep 0.3; echo hello $name; done",
    );
    await tmux("wait-for-text 'name? '");

    const [answer] = await Promise.all([
      tmux("wait-for-text 'name?'"),
      tmux("send-keys Ada Enter"),
    ]);

    expect(answer).toBe("hello Ada\nname?");
    await expect(tmux("wait-for-text -T 0.3 hello")).rejects.toThrow("name?");
  });

  test("the text of a prompt needs no escapes, and a regular expression needs -E", async () => {
    const { tmux } = terminal("printf 'Proceed? [y/N] '; read -r a; echo 'app.py(5)' $a; sleep 30");

    expect(await tmux("wait-for-text [y/N]")).toBe("Proceed? [y/N]");
    await tmux("send-keys y Enter");
    await expect(tmux("wait-for-text -T 0.5 '^app.*y$'")).rejects.toThrow("-E");
    expect(await tmux("wait-for-text -E '^app.*y$'")).toBe("app.py(5) y");
  });

  test("a new line of a running command gives a message, but not one that a wait returned", async () => {
    const { tmux, messages } = terminal(
      "echo ERROR early; sleep 0.5; echo fine; sleep 1; echo ERROR late; sleep 30",
    );
    await tmux("wait-for-text fine");
    // The wait returned the early line already.
    await tmux("wake-on-text -E '^ERROR'");
    await expect.poll(() => messages.length, { timeout: 5_000 }).toBe(1);
    expect(messages[0]).toContain("ERROR late");
    expect(messages[0]).not.toContain("early");

    await tmux("wake-on-text ERROR");
    expect(await tmux("kill-session")).toBe("");
    expect(messages).toHaveLength(1);
  });

  test("a line that nobody waited for before the request gives a message", async () => {
    const { session, tmux, messages } = terminal("echo READY; sleep 30");
    await expect.poll(() => session.output).toContain("READY");
    await tmux("wake-on-text READY");
    await expect.poll(() => messages.length, { timeout: 5_000 }).toBe(1);
  });

  test("the answer tells that the start of a very long output is not checked", async () => {
    const { session, tmux } = terminal("head -c 1200000 /dev/zero | tr '\\0' x; echo; sleep 30");
    await expect.poll(() => session.outputStart, { timeout: 20_000 }).toBeGreaterThan(0);
    expect(await tmux("wake-on-text READY")).toContain("capture-pane -S -");
  }, 30_000);

  test("a command that ended or an empty text gives no messages but an error", async () => {
    const { session, tmux } = terminal("exit 4");
    await session.completion;
    await expect(tmux("wake-on-text READY")).rejects.toThrow("exit code 4");
    await expect(tmux("wake-on-text ''")).rejects.toThrow("wake-on-text");
  });

  test("a wait for text ends with the command and tells its exit code", async () => {
    const { tmux } = terminal("echo starting; echo broken; exit 4");

    await expect(tmux("wait-for-text ready")).rejects.toThrow(/exit code 4[\s\S]*broken/u);
    // The output of a command that ended is still there.
    expect(await tmux("wait-for-text broken")).toBe("starting\nbroken");
  });

  test("wait-for-silence returns the output when it stops", async () => {
    const { tmux } = terminal("for i in 1 2 3; do echo step $i; sleep 0.2; done; sleep 30");

    expect(await tmux("wait-for-silence 0.7")).toBe("step 1\nstep 2\nstep 3");
  });

  test("a silence that is longer than the limit fails at once", async () => {
    const { tmux } = terminal("sleep 30");

    await expect(tmux("wait-for-silence 200")).rejects.toThrow("milliseconds");
    await expect(tmux("wait-for-silence -T 1 1")).rejects.toThrow("-T");
  });

  test("the message of the user ends a wait", async () => {
    const { tmux, controller } = terminal("echo here; sleep 30");
    const wait = tmux("wait-for-exit");
    controller.abort();

    await expect(wait).rejects.toThrow("here");
  });

  test("capture-pane returns the screen, and with -S also the output above it", async () => {
    const { tmux } = terminal("seq 200");
    await tmux("wait-for-exit");

    const all = (await tmux("capture-pane -p -S -")).trimEnd().split("\n");
    expect(all).toHaveLength(200);
    expect((await tmux("capture-pane -p")).split("\n").length).toBeLessThanOrEqual(30);
    expect((await tmux("capture-pane -p -S -50")).split("\n")).toHaveLength(80);
  });

  test("the only session needs no -t, and several ones are listed", async () => {
    const { tmux, start, session } = terminal("sleep 30");
    await tmux("send-keys x");
    start("sleep 31", "dev");

    await expect(tmux("send-keys x")).rejects.toThrow(
      /sleep 30[\s\S]*sleep 31|sleep 31[\s\S]*sleep 30/u,
    );
    await expect(tmux("capture-pane -t 99")).rejects.toThrow("sleep 31");
    await tmux("kill-session -t dev:0.0");
    await tmux("kill-session -t dev");
    expect(await tmux("list-sessions")).toMatch(/^dev .*stopped/mu);
    await tmux("send-keys x");
    expect(session.status).toBe("running");
  });

  test.each(["ls -la", "send-keys a | cat", "send-keys a && send-keys b", "wait-for-text 'a", ""])(
    "%j is an error",
    async (command) => {
      const { tmux } = terminal("sleep 30");
      await expect(tmux(command)).rejects.toThrow(Error);
    },
  );
});

/** Each program shows typed text in its own way: a prompt, colors, or a new line for each letter. */
describe.runIf(process.platform !== "win32")("the echo of typed text is not output", () => {
  test.each([
    { program: "bash", start: "PS1='$ ' bash --norc -i", prompt: "$ " },
    { program: "zsh", start: "zsh -f -i", prompt: "% " },
  ])("$program", async ({ program, start, prompt }) => {
    if (!installed(program)) return;
    const { tmux } = terminal(start);
    await tmux(`wait-for-text '${prompt}'`);
    await tmux("send-keys 'sleep 0.5; echo DONE-1 # DONE' Enter");
    const began = Date.now();

    expect(await tmux("wait-for-text DONE")).toMatch(/^DONE-1\b/u);
    expect(Date.now() - began).toBeGreaterThan(300);

    // Typed before the prompt comes back. The terminal shows this text two times.
    await tmux("send-keys 'sleep 0.5' Enter");
    await tmux("send-keys 'echo LAST | tr A-Z a-z' Enter");
    await expect(tmux("wait-for-text -T 1.2 LAST")).rejects.toThrow("last");
    expect(await tmux("wait-for-text last")).toContain("last");
  });

  test("a line that is longer than the terminal", async () => {
    const { tmux } = terminal("PS1='$ ' bash --norc -i");
    await tmux("wait-for-text '$ '");
    await tmux(`send-keys 'sleep 0.5; echo ${"word ".repeat(40)}| wc -w # DONE' Enter`);

    expect(await tmux("wait-for-text -E '^40$'")).toMatch(/^40\b/u);
  });

  test("python", async () => {
    if (!installed("python3")) return;
    const { tmux } = terminal("python3 -q");
    await tmux("wait-for-text '>>> '");
    await tmux('send-keys \'import time; time.sleep(0.5); print(6 * 7, "DO" "NE") # DONE\' Enter');

    expect(await tmux("wait-for-text DONE")).toContain("42 DONE");
  });

  test("pdb and node inspect stop, show a value and end", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "tmux-debug-"));
    try {
      await writeFile(
        path.join(cwd, "app.py"),
        "def total(prices):\n    result = sum(prices)\n    return result\n\nprint(total([1, 2, 3]))\n",
      );
      await writeFile(
        path.join(cwd, "app.js"),
        "function total(prices) {\n  const result = prices[0] + prices[1];\n  return result;\n}\nconsole.log(total([1, 2]));\n",
      );
      if (installed("python3")) {
        const { tmux } = terminal("python3 -m pdb app.py", cwd);
        await tmux("wait-for-text (Pdb)");
        await tmux("send-keys 'b app.py:3' Enter");
        await tmux("wait-for-text (Pdb)");
        await tmux("send-keys c Enter");
        expect(await tmux("wait-for-text (Pdb)")).toContain("return result");
        await tmux("send-keys 'p result' Enter");
        expect(await tmux("wait-for-text (Pdb)")).toBe("6\n(Pdb)");
        await tmux("send-keys q Enter");
        expect(await tmux("wait-for-exit")).toBe("0");
      }
      const { tmux } = terminal(`${process.execPath} inspect app.js`, cwd);
      await tmux("wait-for-text 'Break on start'");
      await tmux("wait-for-text 'debug> '");
      await tmux("send-keys \"setBreakpoint('app.js', 3)\" Enter");
      await tmux("wait-for-text 'debug> '");
      await tmux("send-keys cont Enter");
      expect(await tmux("wait-for-text -E 'break in .*:3'")).not.toContain("cont");
      await tmux("wait-for-text 'debug> '");
      await tmux("send-keys \"exec('result')\" Enter");
      expect(await tmux("wait-for-text 'debug> '")).toBe("3\ndebug>");
      await tmux("send-keys .exit Enter");
      expect(await tmux("wait-for-exit")).toBe("0");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
