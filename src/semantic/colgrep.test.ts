import { afterEach, expect, test } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { indexProject, inspectProject } from "./colgrep.ts";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function calls(log: string): Promise<{ args: string[]; cwd: string }[]> {
  return (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { args: string[]; cwd: string });
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "semantic-test-"));
  temporary.push(root);
  const binary = join(root, "colgrep");
  const log = join(root, "calls.jsonl");
  await writeFile(
    binary,
    `#!${process.execPath}\nconst fs=require('node:fs');\nconst path=require('node:path');\nconst args=process.argv.slice(2);\nfs.appendFileSync(process.env.TEST_LOG,JSON.stringify({args,cwd:process.cwd()})+'\\n');\nif(args[0]==='--version') console.log('colgrep 1.8.5');\nelse if(args[0]==='status') { if(fs.existsSync(path.join(process.cwd(),'.fake-index'))) console.log('Project: '+process.cwd()+'\\nIndex:   '+process.cwd()); else console.log('No index found'); }\nelse if(args[0]==='init') fs.writeFileSync(path.join(process.cwd(),'.fake-index'),'');\nelse if(args[0]==='search') console.log(process.env.TEST_OUTPUT ?? JSON.stringify([{unit:{file:'src/example.ts',line:1,end_line:3,name:'example'}}]));\n`,
  );
  await chmod(binary, 0o755);
  return { root, log, env: { ...process.env, PATH: root, TEST_LOG: log } };
}

test.skipIf(process.platform === "win32")(
  "indexing opts in only the selected project",
  async () => {
    const f = await fixture();
    const a = join(f.root, "a");
    const b = join(f.root, "b");
    await Promise.all([mkdir(a), mkdir(b)]);
    expect((await inspectProject(a, { env: f.env })).usable).toBe(false);
    await indexProject(a, { env: f.env });
    expect((await inspectProject(a, { env: f.env })).usable).toBe(true);
    expect((await inspectProject(b, { env: f.env })).usable).toBe(false);
    expect((await calls(f.log)).filter((call) => call.args[0] === "init")).toHaveLength(1);
  },
);

test("rejects remote project paths", async () => {
  await expect(inspectProject("ssh://host/project")).rejects.toThrow("local projects only");
});
