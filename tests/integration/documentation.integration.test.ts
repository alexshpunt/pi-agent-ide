import { expect, test } from "vitest";

import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { runScripts } from "#integration/support/run-script.ts";

test("a script lists and reads guides and settings of enabled modules", async () => {
  for (const enabled of [true, false])
    await withTempWorkspace(async (cwd) => {
      const { outputs } = await runScripts({
        testFile: import.meta.filename,
        cwd,
        disabled: enabled ? [] : ["ide.documentation"],
        scripts: [
          `const names = ["docs:", "docs:terminal", "docs:missing"];
return JSON.stringify(await Promise.all(names.map(name => read(name).then(text => text.length > 0, () => false))));`,
        ],
      });
      expect(outputs[0]).toContain(enabled ? "[true,true,false]" : "[false,false,false]");
    });
}, 180_000);
