import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

/**
 * Text that runtime code writes to the console or to the process streams lands over a running
 * Pi TUI. Command-line programs, protocol workers and standalone services are exempt by path.
 */
export const noTerminalOutputRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Disallow console and process stream output in runtime code." },
    messages: {
      output:
        "Runtime code must not write to the terminal. Use logDiagnostic from pi-agent-ide/api/diagnostic-log, a tool result or a notification.",
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node: ESTree.MemberExpression) {
        if (isName(node.object, "console") || isStreamWrite(node)) {
          context.report({ messageId: "output", node });
        }
      },
    };
  },
});

function isName(node: ESTree.Node, name: string): boolean {
  return node.type === "Identifier" && node.name === name;
}

function isStreamWrite({ object, property }: ESTree.MemberExpression): boolean {
  return (
    property.type === "Identifier" &&
    property.name === "write" &&
    object.type === "MemberExpression" &&
    isName(object.object, "process") &&
    object.property.type === "Identifier" &&
    (object.property.name === "stdout" || object.property.name === "stderr")
  );
}
