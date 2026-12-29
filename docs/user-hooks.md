# File hooks

File hooks are ordinary Pi extensions. Put one in `.pi/extensions/*.ts` for a trusted project or `~/.pi/agent/extensions/*.ts` for every project, then run `/reload`.

## Protect a file from reads

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectBeforeReadHook } from "pi-agent-ide/api/hooks";

export default function (pi: ExtensionAPI) {
  connectBeforeReadHook(pi, {
    id: "protect-env",
    run(event) {
      return event.resourceSource.endsWith("/.env")
        ? { decision: "deny", reason: "Environment files are private" }
        : { decision: "allow" };
    },
  });
}
```

The hook receives the resolved Resource identity before its content is read. A denial or thrown error blocks the read.

## Protect files from edits

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectBeforeEditHook } from "pi-agent-ide/api/hooks";

export default function (pi: ExtensionAPI) {
  connectBeforeEditHook(pi, {
    id: "protect-lockfiles",
    run(event) {
      const locked = event.resources.find(({ resourceSource }) =>
        resourceSource.endsWith("/pnpm-lock.yaml"),
      );
      return locked
        ? { decision: "deny", reason: "Use pnpm to update the lockfile" }
        : { decision: "allow" };
    },
  });
}
```

The hook gets the complete plan of one `write` or `edit` before the first write. A denial or a thrown error leaves every file unchanged, and the script gets the full `reason`. With `pathsOnly: true` the hook gets the paths without the texts.

The hooks do not see what a command in `bash` reads or changes.

## Check saved edits

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectAfterEditHook } from "pi-agent-ide/api/hooks";

export default function (pi: ExtensionAPI) {
  connectAfterEditHook(pi, {
    id: "remind-tests",
    run(event) {
      if (event.resourceSource.endsWith(".ts") && event.after.content.includes("TODO")) {
        return { feedback: "The saved file still contains a TODO", tone: "warning" };
      }
    },
  });
}
```

This hook runs after post-processing and the final read of the file. The agent gets the feedback, and the user sees it beside the diff. An error in the hook is reported as feedback. A saved file is never rolled back.

## Observe reads

```ts
import { appendFile } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectAfterReadHook } from "pi-agent-ide/api/hooks";

export default function (pi: ExtensionAPI) {
  connectAfterReadHook(pi, {
    id: "count-skill-reads",
    async run(event) {
      if (event.resourceSource.endsWith("/SKILL.md"))
        await appendFile("/tmp/skill-reads.log", `${event.resourceSource}\n`);
    },
  });
}
```

Pi Agent IDE records nothing about reads by itself. This hook runs once for each successful `read` of a script. Failed and denied reads do not call it, and the reads inside `edit` do not call it either.

The event has these fields:

- `toolCallId` and `cwd`;
- `requestedSource`: the path or the address as the script wrote it;
- `resourceSource`: the source behind it, such as the absolute path of a file;
- `resolvedBy`: `filesystem` for local files;
- `complete`: the script got the whole value, and not only the elements that `filter` and `map` selected.

The hook runs before `read` returns, so keep it quick. An error in the hook changes nothing.

## Match events to tool calls

The edit events carry `toolCallId` when a tool call owns the change. Use it to match a plan with its effects. A plan can cover several files, and the after-edit hook runs once for each saved file.

Hooks run in registration order. The first denial stops a before hook chain. IDs must be unique within each hook kind. Registrations belong to the Pi session and are removed on shutdown or reload.
