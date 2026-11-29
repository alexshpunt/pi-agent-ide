import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import {
  identifyPretransformHost,
  relocatePretransform,
  type PretransformTemplate,
} from "#src/composite/release-pretransform.ts";

interface BuildJiti {
  options: { fsCache: boolean | string; transform: (input: unknown) => { code: string } };
  transform(options: { filename: string; source: string; async: boolean; ts: boolean }): string;
}

const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const jitiModule = require("jiti") as { createJiti(id: string, options: { fsCache: boolean }): BuildJiti };
export const createBuildJiti = (): BuildJiti => jitiModule.createJiti(import.meta.url, { fsCache: false });
const jiti = createBuildJiti();

let checkedTransformer = false;

/** Transform at a synthetic location, then verify the template at a second location. */
export function createPretransformTemplate(filename: string, source: string): PretransformTemplate {
  if (!checkedTransformer) {
    jiti.options.fsCache = true;
    const host = identifyPretransformHost(jiti);
    jiti.options.fsCache = false;
    if (host !== "supported") throw new Error(`Unsupported build transformer: ${host}`);
    checkedTransformer = true;
  }
  const sentinel = path.posix.join("/__pi_agent_ide_pretransform__/dist", filename);
  if (path.basename(filename) !== filename || source.includes("__pi_agent_ide_pretransform__"))
    throw new Error("Invalid pretransform input");
  const transform = (file: string, async: boolean) =>
    jiti.transform({ filename: file, source, async, ts: false });
  const template: PretransformTemplate = {
    filename,
    sourceHash: createHash("sha256").update(source).digest("hex"),
    sentinel,
    sync: transform(sentinel, false),
    async: transform(sentinel, true),
  };
  const relocated = path.posix.join("/tmp/pi agent ide pretransform check", filename);
  for (const async of [false, true]) {
    if (relocatePretransform(template, source, relocated, async) !== transform(relocated, async))
      throw new Error(`Cannot relocate pretransform: ${filename}`);
  }
  return template;
}

export { relocatePretransform };
