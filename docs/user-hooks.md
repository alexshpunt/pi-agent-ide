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

The hook receives the resolved Resource identity before its content is read. It covers normal, anchored, typed, raw, and script reads. A denial or thrown error blocks the read.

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

The hook receives one complete plan after Resource and anchor resolution but before the first write. It covers standalone mutation tools, including calls through native Codemode. A denial or thrown error leaves every Resource unchanged. The agent receives the full `deny` reason, including line breaks.

Each resource has a `deleted` flag. It is `true` for removal and `false` for a file saved with zero bytes. Copy plans list the destination files being created or replaced. Directory copies include nested regular files and leave destination-only files untouched. Move plans also list source file removals and any destination-only regular files removed when replacing a directory. The edit plan does not represent directory entries or symlinks as files.

For non-UTF-8 files, `resource.binary.before` and `resource.binary.after` contain exact bytes; the text documents are empty. The guard runs before publication or source removal. If a participant changes during preflight, the transfer is rejected.

## Protect whole objects from deletion

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectBeforeDeleteHook } from "pi-agent-ide/api/hooks";

export default function (pi: ExtensionAPI) {
  connectBeforeDeleteHook(pi, {
    id: "protect-data",
    run(event) {
      return event.resolvedPath.endsWith("/data")
        ? { decision: "deny", reason: "Keep the data directory" }
        : { decision: "allow" };
    },
  });
}
```

This hook covers whole-object Delete calls for regular files, directories, and symlinks, plus directory/symlink Move source removal and existing destination removal. Both standalone and native Codemode calls use it. It does not cover selected-text removal, terminal/debugger actions, Copy, or ordinary-file Move. The event provides `path` (absolute requested path, or canonical SSH URI), `resolvedPath` (parent symlinks resolved, final symlink left alone), `cwd`, `kind`, `recursive`, and an optional abort `signal`. SSH events keep the target owner on all three paths; filesystem and Git checks run on that target. It runs once before removal and any user dialog. A denial or thrown error blocks removal; allowing does not override another hook or built-in protection.

Delete removes directories recursively and unlinks symlinks, including broken ones, without traversing their targets. The built-in policy uses the Git worktree containing Pi's cwd. For SSH it uses the selected target's project directory, not the controller's cwd. Directories and symlinks that are tracked or contain tracked or newly staged entries require host permission. External directories and symlinks and targets without a Git worktree also require permission unless they are eligible [temporary directories](./configuration.md#temporary-directory-deletion), including the temporary root itself. SSH temporary roots and settings come from that target's account and project. Failed Git checks inside the current project still require permission. Untracked directories and symlinks inside that worktree need no dialog. Deleting a regular file needs no dialog, even when Git tracks it; hooks and protected paths still apply to it.

The shared dialog names the exact target, reason, and operation. User-configured YOLO or a matching session grant can supply permission without a dialog; see [Operation confirmations and YOLO](configuration.md#operation-confirmations-and-yolo). Otherwise refusal, dismissal, cancellation or an unavailable dialog prevents removal. Project roots, their ancestors, filesystem roots, and current Git control paths are always blocked, even when a hook or YOLO allows. Git control protection also covers regular-file `.git` markers. Without Git, cwd and its ancestors are protected.

In the terminal UI, a filesystem approval dialog marks the Herdr header as waiting through `herdr:blocked`, just like pi-agent-ask. The waiting state clears when the dialog resolves or fails. No dialog means no waiting-state event; RPC and headless calls do not report a terminal dialog. Missing or failing Herdr listeners do not change approval or filesystem effects.

Delete checks the target identity and policy again after hooks and confirmation. Changed targets need a new request; there is no agent approval flag. These checks are not an atomic lock against other processes changing the filesystem. Recursive deletion has no rollback: a filesystem error after removal begins reports `unknown` effects, because some entries may already be gone.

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

This hook runs after post-processing and the final reread. Feedback appears in the agent result and beside the diff, including in compact Write receipts and silent Codemode writes. A remark does not mean processing was interrupted. Errors are reported as feedback; a successful write is never rolled back. Write still leaves file text, diffs, and successful formatting details out of the agent receipt; use Read for the saved content.

## Observe successful deletions

Register `connectAfterDeleteHook(pi, { id, run })` from `pi-agent-ide/api/hooks`. Its event has the same fields as the before-delete event. It runs once after a successful whole-object Delete, including a recursive Delete. It does not run for a denied or failed call, selected-text deletion, or a removal within Move. An observer error does not change the Delete result.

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

Pi Agent IDE records nothing about reads by itself; this hook is how an extension collects its own read metrics. It runs once for each Resource a successful Read tool call returns: a direct call, each successful source of an array call, and calls that Codemode scripts or other tools issue. Failed and denied reads do not call it, nor do the internal reads that Search, the editing tools and other tools make without a Read call.

The event has `toolCallId`, `cwd`, `nested` (another tool issued the call), `requestedSource` (the `path` as the caller wrote it, such as a relative path or an address), `resourceSource` (the Resource that was read: the absolute path of a local file), `resolvedBy` (`filesystem` for local files) and the `request`. For text it adds `text`: `startLine`, `endLine` (the last line the result shows, also when the model's output budget cut it), `totalLines`, and `complete` when the result shows every line of the Resource.

The hook runs before the Read result is returned, so keep it quick. A hook that throws changes neither the result nor the other hooks.

## Match events to tool calls

Before-edit, after-edit, before-delete, and after-delete events carry `toolCallId` when a tool call owns the change; after-read events always carry the ID of their Read call. Use it to match a plan with its effects or group callbacks from the same call. An edit plan can cover several resources; after-edit reports each saved text resource separately. After-edit does not report individual files transferred by a whole-directory Copy or Move.

Direct sibling edits keep separate IDs when a before-edit or after-edit hook is registered. In native Codemode, immediate child operations use their child call IDs. A coalesced text edit uses the enclosing Codemode call ID because that call publishes the batch. Calls made outside tool execution may omit the ID.

Hooks run in registration order. The first denial stops a before hook chain. IDs must be unique within each hook kind. Registrations belong to the Pi session and are removed on shutdown or reload.
