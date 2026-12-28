import { spawnSync } from "node:child_process";
import { afterEach, expect, test } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { indexVeraProject, inspectVeraProject, writeVeraCommand } from "./vera.ts";

const roots: string[] = []; // Each fixture owns an isolated project.
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "vera-test-"));
  roots.push(root);
  const bin = join(root, "bin");
  const project = join(root, "project");
  const data = join(root, "data");
  await Promise.all([mkdir(bin), mkdir(project), mkdir(data)]);
  const log = join(root, "calls");
  await writeFile(
    join(bin, "vera"),
    `#!${process.execPath}\nconst fs=require('node:fs');const p=require('node:path');const a=process.argv.slice(2);fs.appendFileSync(process.env.TEST_LOG,JSON.stringify({args:a,cwd:process.cwd(),backend:process.env.VERA_BACKEND,api:process.env.RERANKER_MODEL_BASE_URL})+'\\n');if(a[0]==='--version')console.log('vera 2.3.0');else if(a[0]==='setup'){const d=p.join(process.env.VERA_HOME,'models/minishlab/potion-code-16M-v2/revisions/e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b');fs.mkdirSync(d,{recursive:true});for(const x of ['config.json','model.safetensors','tokenizer.json'])fs.writeFileSync(p.join(d,x),'ready');fs.writeFileSync(p.join(process.env.VERA_HOME,'config.json'),JSON.stringify({config_format:2,local_mode:true,backend:'potion-code'}));}else if(a[0]==='stats'){if(!fs.existsSync('.vera'))process.exit(1);console.log(JSON.stringify({file_count:1,chunk_count:1}));}else if(a[0]==='index'){fs.mkdirSync('.vera',{recursive:true});console.log('{}');}else if(a[0]==='update'){if(process.env.FAIL_UPDATE)process.exit(2);console.log(JSON.stringify({files_deferred:process.env.FAIL_DEFER?1:0,embedding_failed_batches:0,parse_errors:process.env.FAIL_PARSE?['bad.ts']:[]}));}else if(a[0]==='search')console.log(process.env.TEST_OUTPUT??'[]');else process.exit(4);\n`,
  );
  await chmod(join(bin, "vera"), 0o755);
  const env = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    XDG_DATA_HOME: data,
    HOME: root,
    TEST_LOG: log,
    RERANKER_MODEL_BASE_URL: "https://forbidden.invalid",
  };
  const history = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { args: string[]; cwd: string; backend?: string; api?: string },
      );
  return { root, project, env, history, veraHome: join(data, "pi-agent-ide", "vera") };
}

test.skipIf(process.platform === "win32")(
  "the command for agents updates the index before a search and never uses a hosted provider",
  async () => {
    const f = await fixture();
    expect((await inspectVeraProject(f.project, { env: f.env })).usable).toBe(false);
    await indexVeraProject(f.project, { env: f.env });
    const status = await inspectVeraProject(f.project, { env: f.env });
    expect(status.usable).toBe(true);
    const command = join(await writeVeraCommand(status.executable ?? "", f.env), "vera");
    const run = (args: string[], env = {}) =>
      spawnSync(command, args, { cwd: f.project, env: { ...f.env, ...env }, encoding: "utf8" });

    expect(run(["search", 'it\'s "here"; echo'], { TEST_OUTPUT: "found" }).stdout).toBe("found\n");
    const history = await f.history();
    expect(history.slice(-2).map(({ args }) => args)).toEqual([
      ["update", ".", "--potion-code", "--json"],
      ["search", "--potion-code", 'it\'s "here"; echo'],
    ]);
    for (const call of history.filter(({ args }) => args[0] !== "--version")) {
      expect(call.backend).toBe("potion-code-cpu");
      expect(call.api).toBeUndefined();
    }

    const refused = run(["search", "find it"], { FAIL_UPDATE: "1" });
    expect(refused.status).toBe(1);
    expect((await f.history()).at(-1)?.args[0]).toBe("update");
  },
);

test.skipIf(process.platform === "win32")(
  "does not reuse another project's index through a symlink",
  async () => {
    const f = await fixture();
    await indexVeraProject(f.project, { env: f.env });
    const other = join(f.root, "other");
    await mkdir(other);
    await symlink(join(f.project, ".vera"), join(other, ".vera"));
    expect((await inspectVeraProject(other, { env: f.env })).usable).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "rejects a managed configuration that could send source to a reranker",
  async () => {
    const f = await fixture();
    await indexVeraProject(f.project, { env: f.env });
    await writeFile(
      join(f.veraHome, "config.json"),
      JSON.stringify({ config_format: 2, local_mode: true, backend: "potion-code", reranker: {} }),
    );
    expect((await inspectVeraProject(f.project, { env: f.env })).usable).toBe(false);
  },
);
