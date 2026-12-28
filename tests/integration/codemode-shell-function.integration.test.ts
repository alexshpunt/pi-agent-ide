import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";
import {
  enableNativeCodemode,
  withTempWorkspace,
} from "#integration/support/pi-runtime/fixtures.ts";

/** Runs one Codemode script in a real Pi and returns what the script returned. */
async function runScript(script: string, environment: Record<string, string> = {}) {
  let output = "";
  let isError: boolean | undefined;
  await withTempWorkspace(async (cwd) => {
    await enableNativeCodemode(cwd);
    const run = await new PiIntegrationTest({
      testName: "codemode-shell-function",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      rawMode: false,
      timeoutMs: 50_000,
      extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
      tools: ["codemode", "bash", "tmux", "read"],
      environment: { SHELL: "/bin/bash", HC_TERMINAL_ID: "", ...environment },
      conversation: [
        assistantMessage(
          [toolCall({ id: "script", name: "codemode", arguments: { code: script } })],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done.")]),
      ],
    }).run("Run commands");
    output = getToolResultText(run, "script");
    isError = getToolExecution(run, "script").isError;
  });
  return { output, isError };
}

/** The JSON that a script printed as `RESULT=...`. */
function resultOf(output: string): unknown {
  const payload = /^RESULT=(.+)$/mu.exec(output)?.[1];
  if (payload === undefined) throw new Error(`The script printed no result:\n${output}`);
  return JSON.parse(payload);
}

test.runIf(process.platform !== "win32")(
  "a script gets lines that end with a line feed, the exit code and the session",
  async () => {
    const { output } = await runScript(`
const lines = await bash("printf 'src/a.ts\\\\nsrc/b.ts\\\\n'");
const failed = await bash("printf bad; exit 7");
const inFolder = await bash("pwd", { cwd: "/usr" });
const asObject = await tools.bash({ command: "printf same" });
const run = tools["bash"];
const mapped = await Promise.all(["printf a", "printf b"].map(bash));
const running = await bash("read -r line", { timeoutSeconds: 0.1 });
text("RESULT=" + JSON.stringify({
  files: lines.output.split("\\n"), ok: lines.exit_code, failed, folder: inFolder.output,
  same: asObject.output, alias: (await run("printf c")).output, mapped: mapped.map(({ output }) => output), running, sessions: [lines, running].map(({ session }) => typeof session),
}));`);

    expect(resultOf(output)).toMatchObject({
      files: ["src/a.ts", "src/b.ts", ""],
      ok: 0,
      failed: { output: "bad", exit_code: 7 },
      folder: "/usr\n",
      same: "same",
      alias: "c",
      mapped: ["a", "b"],
      running: { output: "" },
      sessions: ["string", "string"],
    });
    expect(resultOf(output)).not.toHaveProperty("running.exit_code");
  },
  60_000,
);

test.runIf(process.platform !== "win32")(
  "a script controls a running command with tmux",
  async () => {
    const { output } = await runScript(`
const { session } = await bash("while printf 'name? '; read -r name; do echo hello $name; done; exit 3", { background: true });
const prompt = await tmux(\`wait-for-text -t \${session} name?\`);
await tmux(\`send-keys -t \${session} 'Ada Lovelace' Enter\`);
const answer = await tmux(\`wait-for-text -t \${session} -E '^hello .*'\`);
let reason;
try { await tmux(\`wait-for-text -t \${session} -T 0.2 absent\`); } catch (error) { reason = error.message; }
await tmux(\`send-keys -t \${session} C-d\`);
const code = await tmux(\`wait-for-exit -t \${session}\`);
const screen = await tmux(\`capture-pane -p -t \${session}\`);
const same = await tools.tmux({ command: \`capture-pane -p -t \${session}\` });
text("RESULT=" + JSON.stringify({ prompt, answer, reason, code, screen, same: same === screen }));`);

    const result = resultOf(output) as Record<string, unknown>;
    expect(result).toMatchObject({ prompt: "name?", code: "3", same: true });
    expect(result.answer).toContain("hello Ada Lovelace");
    expect(result.reason).toContain("absent");
    expect(result.screen).toContain("hello Ada Lovelace");
  },
  60_000,
);

test.runIf(process.platform !== "win32")(
  "a command that cannot start and an output over the limit throw in the script",
  async () => {
    const { output } = await runScript(`
const reasons = [];
for (const run of [
  () => bash("true", { cwd: "ssh://no-such-target/tmp" }),
  () => bash("true", { cwd: "/no/such/folder" }),
  () => bash("true", { name: "not a name" }),
  () => bash("true", { timeout: 5 }),
  () => bash("seq 200000; exit 3"),
]) {
  try { reasons.push({ value: await run() }); } catch (error) { reasons.push(error.message); }
}
const saved = /\\/\\S+\\.log/.exec(reasons.at(-1))[0];
const last = await bash("tail -n 1 " + saved);
text("RESULT=" + JSON.stringify({ reasons, last: last.output }));`);

    const { reasons, last } = resultOf(output) as { reasons: unknown[]; last: string };
    expect(reasons).toEqual([
      expect.stringContaining("no-such-target"),
      expect.stringContaining("/no/such/folder"),
      expect.stringContaining("not a name"),
      expect.stringContaining("timeout"),
      expect.stringContaining("3"),
    ]);
    expect(last).toBe("200000\n");
  },
  60_000,
);

test.runIf(process.platform !== "win32")(
  "an error that a script does not catch names its line",
  async () => {
    const { output, isError } = await runScript(
      `const first = 1;\nawait bash("true", { cwd: "ssh://no-such-target/tmp" });`,
    );

    expect(isError).toBe(true);
    expect(output).toContain("no-such-target");
    expect(output).toMatch(/:2\b/u);
  },
  60_000,
);

test.runIf(process.platform !== "win32")(
  "stdin reaches the complete command line and leaves a terminal for the output",
  async () => {
    const { output } = await runScript(`
const task = "alpha\\nпривет timeout ✓\\nbeta timeout\\n";
const found = await bash("cd / && rg -n timeout | wc -l; test -t 1 && echo terminal", { stdin: task });
const ignored = await bash("echo ignored", { stdin: task.repeat(100000) });
const exact = await bash("cat", { stdin: task });
text("RESULT=" + JSON.stringify({ found, ignored, same: exact.output === task }));`);

    expect(resultOf(output)).toMatchObject({
      found: { output: "2\nterminal\n", exit_code: 0 },
      ignored: { output: "ignored\n", exit_code: 0 },
      same: true,
    });
  },
  60_000,
);

test.runIf(process.platform !== "win32")(
  "rg and ast-grep work without an installed copy",
  async () => {
    const { output } = await runScript(
      `
const versions = await bash("rg --version | head -1; ast-grep --version");
const found = await bash("ast-grep run --lang ts --kind identifier --json --stdin", { stdin: "count + 1;" });
text("RESULT=" + JSON.stringify({ versions: versions.output, found: JSON.parse(found.output).length }));`,
      { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
    );

    const { versions, found } = resultOf(output) as { versions: string; found: number };
    expect(versions).toMatch(/^ripgrep [\d.]+.*\nast-grep [\d.]+\n$/u);
    expect(found).toBe(1);
  },
  60_000,
);
