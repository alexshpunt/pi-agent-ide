import { describe, expect, test } from "vitest";
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { runScripts } from "#integration/support/run-script.ts";
import { selectedDirections, startTargetFixture } from "#integration/support/ssh-target-fixture.ts";

/** Whether the target has a file. The read of the fixture fails for a missing one. */
const exists = (read: () => Promise<Buffer>) =>
  read().then(
    () => true,
    () => false,
  );

/**
 * The script functions in each Linux/Windows direction: whole texts and edits, a command with its
 * input, a terminal session and Git. The backend contract per direction is ssh-platform-matrix.
 */
describe.each(selectedDirections())("IDE tools over SSH, %s", (direction) => {
  const windows = direction.endsWith(">windows");
  const shell = windows ? "powershell" : "bash";
  const commands = windows
    ? {
        greet: "$n = Read-Host 'name'; \"hello-$n\"",
        echo: "$input",
        move: "Move-Item note.txt moved.txt; Remove-Item doomed.txt",
        protect: "Set-ItemProperty locked.txt IsReadOnly $true",
      }
    : {
        greet: 'read -r n; echo "hello-$n"',
        echo: "cat",
        move: "mv note.txt moved.txt; rm doomed.txt",
        protect: "chmod 444 locked.txt",
      };

  test("scripts edit, move and commit files and answer a program", async () => {
    const fixture = await startTargetFixture(windows ? "windows" : "linux");
    const root = `ssh://${fixture.target.id}${fixture.workspace}`;
    try {
      await fixture.put("doomed.txt", "remove me\n");
      await fixture.put("locked.txt", "read-only");
      await fixture.put("bytes.bin", Buffer.from([0, 255, 13, 10, 10, 13, 239, 187, 191]));
      await withTempWorkspace(async (cwd) => {
        const start = `const root = ${JSON.stringify(root)};
const run = (command, options) => ${shell}(command, { cwd: root, ...options });`;
        const { outputs, failed } = await runScripts({
          testFile: import.meta.filename,
          cwd,
          disabled: ["ide.lsp", "ide.lint"],
          targets: [fixture.target],
          // Each call costs several SSH round trips. A Windows login adds seconds to each.
          timeoutMs: 1_500_000,
          scripts: [
            `${start}
await write(root + "/note.txt", "alpha\\r\\nbeta\\r\\n");
await edit(root + "/note.txt", text => text.replace("beta", "gamma"));
text([...await read(root + "/bytes.bin")].join());
await run(${JSON.stringify(commands.protect)});
await edit(root + "/locked.txt", () => "changed").then(() => text("DONE"), error => text("STOP " + error.message));
const input = "one\\nпривет\\n";
const { output } = await run(${JSON.stringify(commands.echo)}, { stdin: input });
text("echo: " + (output === input ? "same" : JSON.stringify(output)));
await run(${JSON.stringify(commands.move)});`,
            `${start}
const { session } = await run(${JSON.stringify(commands.greet)}, { background: true });
await tmux("send-keys -t " + session + " verifier Enter");
text(await tmux("wait-for-text -t " + session + " hello-verifier"));
text("exit " + await tmux("wait-for-exit -t " + session));`,
            `${start}
await run("git init -q repo; git -C repo config user.email t@example.invalid; git -C repo config user.name t; git -C repo config core.autocrlf false");
await write(root + "/repo/a.txt", "one\\ntwo\\n");
await run("git -C repo add a.txt; git -C repo commit -q -m first");
await edit(root + "/repo/a.txt", text => text.replace("two", "TWO"));
text((await run("git -C repo diff --stat")).output);`,
          ],
        });
        expect(failed, outputs.join("\n")).toEqual([false, false, false]);
        expect(outputs[0]).toContain("0,255,13,10,10,13,239,187,191");
        expect(outputs[0]).toContain("STOP ");
        expect(outputs[0]).toContain("echo: same");
        expect(outputs[1]).toContain("hello-verifier");
        expect(outputs[1]).toContain("exit 0");
        expect(outputs[2]).toMatch(/a\.txt \| 2/u);
      });
      // The file keeps its line ends.
      expect((await fixture.get("moved.txt")).toString("latin1")).toBe("alpha\r\ngamma\r\n");
      expect((await fixture.get("locked.txt")).toString("latin1")).toBe("read-only");
      expect(await exists(() => fixture.get("note.txt"))).toBe(false);
      expect(await exists(() => fixture.get("doomed.txt"))).toBe(false);
    } finally {
      await fixture.stop();
    }
  }, 1_600_000);
});
