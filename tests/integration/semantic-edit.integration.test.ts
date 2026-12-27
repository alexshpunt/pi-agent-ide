import { PiIntegrationTest } from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";
import { textResultChecks } from "#integration/support/text-result-checks.ts";
import {
  enableNativeCodemode,
  withTempWorkspace,
} from "#integration/support/pi-runtime/fixtures.ts";

test("AST search selections edit duplicate multiline nodes without text ambiguity", async () => {
  await withTempWorkspace(async (cwd) => {
    await enableNativeCodemode(cwd);
    await writeFile(
      path.join(cwd, "nodes.ts"),
      'console.log(\n  "same"\n); console.log(\n  "same"\n);\n',
    );
    const run = await new PiIntegrationTest({
      testName: "semantic-ast-selection",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
      tools: ["codemode", "read", "search", "ast_search", "replace", "move"],
      timeoutMs: 120_000,
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "ast-edit",
              name: "codemode",
              arguments: {
                code:
                  textResultChecks +
                  'const found=await tools.ast_search({pattern:"console.log($ARG)",path:"nodes.ts"}); check(found.matches.length===2 && found.matches[0].text===found.matches[1].text,"Duplicate AST nodes lost"); const edited=await tools.replace({path:found.matches[1],text:"logger.info(42)"}); check(typeof edited==="string","Expected readable edit"); text(edited);',
              },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done")]),
      ],
    }).run("Replace only the second duplicate AST node by its registered exact range");
    const execution = getToolExecution(run, "ast-edit");
    expect(execution.isError, JSON.stringify(execution)).toBe(false);
    expect(await readFile(path.join(cwd, "nodes.ts"), "utf8")).toBe(
      'console.log(\n  "same"\n); logger.info(42);\n',
    );
  });
});

test("native AST edits use fresh selections after automatic commits", async () => {
  await withTempWorkspace(async (cwd) => {
    await enableNativeCodemode(cwd);
    await writeFile(path.join(cwd, "nodes.ts"), 'const emoji = "😀"; console.log("same");\n');
    const run = await new PiIntegrationTest({
      testName: "semantic-ast-refresh",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
      tools: ["codemode", "read", "search", "ast_search", "replace", "move"],
      timeoutMs: 120_000,
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "refresh",
              name: "codemode",
              arguments: {
                code: `
const check=result=>{if(typeof result!=="string")throw Error("Expected readable result");return result;};
const first=(found)=>{if(found===null||found.matches.length!==1)throw Error("Expected one AST match: "+JSON.stringify(found));return found.matches[0].id;};
const firstSearch=first(await tools.ast_search({pattern:"console.log($ARG)",path:"nodes.ts"}));
check(await tools.replace({path:firstSearch,text:'logger.info("same")'}));
check(await tools.replace({path:"nodes.ts",at:"emoji",text:"symbol"}));
const secondSearch=first(await tools.ast_search({pattern:"logger.info($ARG)",path:"nodes.ts"}));
check(await tools.replace({path:secondSearch,text:"done()"}));
`,
              },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done")]),
      ],
    }).run("Refresh the structural query after edits");
    const execution = getToolExecution(run, "refresh");
    expect(execution.isError, JSON.stringify(execution)).toBe(false);
    expect(await readFile(path.join(cwd, "nodes.ts"), "utf8")).toBe(
      'const symbol = "😀"; done();\n',
    );
  });
});
