# Herdr agents

Use resources to read, search, message and close Herdr agents. Three tools start them, and each agent has an owner:

- `replicate`: a copy of you for a part of your own task that needs your context. You own it.
- `subagent`: a fresh agent for work you need back when it does not need your conversation, including a whole issue. You own it.
- `agent` (deferred, in the `Herdr` namespace): a separate, independent agent for the user. Start one only when the user explicitly asks for it. The user owns it.

You follow your replicas and sub-agents and can claim a free agent with `tame`. See [Closing](#closing) for what to do when a helper finishes, and [Parking](#parking) for a helper you will need again.

## Profiles

Read `herdr:profiles` for the user's workflow profiles: each one's id, name, model, thinking level, fallback model and a description of when to use it. Choose the profile for a sub-agent or an agent from it. The user adds, changes and removes profiles in Herdr App's Workflow settings; each read shows the current ones. `herdr:profiles` cannot be written or deleted.

## Addresses

Read `herdr:` to list Pi agents. Use a terminal address from that list, such as `herdr:workstation/t7`, for its status and latest timeline. Names are display labels and do not select a terminal. Read `herdr:<terminal>/subtree` for everything an agent owns, at any depth: each line gives the terminal, name, status, depth and how it is owned (`subagent`, `replica` or `tamed`). Agents you started with `agent` belong to the user and never appear there. In the `herdr:` list, an agent whose owner is gone (closed, finished or its Pi exited) says `orphan of <terminal>`: nobody follows it now.

After the agents, `herdr:` lists your parked helpers under `Parked:`, one line each: bookmark id, name, how it is owned, how long ago it was parked, its model, its folder and the first words of its task. The section is absent when nothing is parked, and when the App cannot list bookmarks. See [Parking](#parking). Read `herdr:parked/<id>` for one bookmark in full.

The timeline starts at the last assistant reply and includes subsequent reasoning and calls. Calls marked `(running)` or `(failed)` describe their current state. Tool results appear in history only. An unchanged reply is replaced with a short notice on a repeated read. Reloading Pi clears this per-session cursor.

An agent that is `asleep` has no running Pi process but retains its session. `waking` means Herdr is starting Pi again. Both statuses show the last known status and when the agent fell asleep, if Herdr recorded them. If wake failed, the timeline shows the reason. Neither status is `exited`. A timeline and stop or exit notice also show the helper's current working-document path when it has one.

Other statuses are `exited`, `with user` while the user is chatting in a helper's own conversation, `waiting` for the user's answer, `working`, `error`, and `idle`, in that priority. A waiting read includes the question and options. While a helper is `with user`, its own stops, errors and questions stay in its conversation and do not wake the owner; only an exit or a failed wake still reaches the owner. The user can mark the helper as done from its menu; the helper then sends one waking handoff message with its timeline and current working document, and its further stops go to the owner as usual. A recorded error is shown with its timeline, cut to about 300 characters with both ends kept. Once you have read an error and the idle agent has replied after it, later reads and stop notices leave it out; a new or unanswered error is shown again.

Agent lists and list searches use the same status words. Herdr's `blocked` maps to `waiting` and `done` maps to `idle`. An open dialog can keep a timeline waiting while the agent works in the background; an untitled dialog asks you to answer in Pi. Codemode calls omit their scripts from the compact timeline; read history for their full arguments.

A timeline also lists pending work reported by the child's extensions, including background shells, followed helpers, questions, waits and web searches. Each item includes its current state, its age (a followed helper's age counts from its last status change, and its launch age follows its address as `started 105m ago`) and whether it can wake the child; a stop notice leads with that verdict and the number of wake sources. A timeline with nothing pending has no pending field. An older child without a snapshot reports an unknown verdict, not an empty one. If items were omitted, the list says so. A registered wake source can depend on an event such as an answer or a helper stopping; it is not a guarantee that the event will occur.

## Budget

The `herdr-read-budget` IDE setting defaults to 3000 characters and accepts integers from 500 to 20000. Use `views: ["budget:1000"]` to override it for one agent read. Idle timelines drop calls and reasoning before shortening the reply. Working timelines shorten the older reply first. Shortened text retains both ends and reports the cut count. The status, question and error fields remain present; an oversized question or error also keeps both ends.

Followed replicas, sub-agents and tamed helpers send one reminder when they remain idle after their stop notice. The `herdr-idle-reminder-seconds` IDE setting defaults to 300; set it to 0 to disable reminders. A helper that resumes work can generate another reminder after its next stop. A helper waiting for a user's answer does not generate an idle reminder. A reminder is one line: the helper's address, how long it has been stopped and what it waits for. Its timeline is the one in the stop notice before it.

Read the timeline in a stop notice. A notice from one helper names it in its message tag and first line only. Answer questions the helper sends you or steer it back to unfinished parts of its assignment. Let it wait only for a concrete reason, such as a pending check for that assignment. If it has finished, check the result and follow [Closing](#closing).

A helper with the user is not reporting to its owner. Typing in the helper's chat (interactive input or an untagged RPC message) starts an attended stretch; an owner message ends it. While attended, per-message GUI actions are not forwarded and stops are not delivered, including errors and questions. An exit or failed wake is still delivered. The helper's current working document is the last value set by its owner at launch (`workingDocument` on `replicate` or `subagent`) or written by the helper to its own `herdr:<terminal>/working-document`; setting it again replaces the previous path.

## Stop notices

A stop notice or idle reminder wakes you when the stop needs you: the helper exited or was closed, stopped in error, failed to wake, reports `Status: done` on a line of its latest reply, asks you a question in its latest reply (a sentence that ends with a question mark), shows an error that no earlier notice about it showed, has nothing pending that will wake it, or reports unknown pending work.

A helper observed as `interrupted by shutdown` wakes you once; Herdr continues the turn on recovery, so don't resend its task. An explicit user stop does not wake you. An older App can only report `interrupted`; that does not wake you or identify who stopped the helper. Check before sending it back to work.

A stop that needs nothing from you arrives quietly: the notice joins your context without starting a turn or steering a running one, and you read it at your next turn, in order with the other notices. A stop is quiet when the helper waits for the user's answer to a form, or when it is idle with at least one pending wake source, such as its own background shell or helper, and has no question for you and no new error. A quiet idle notice says so in its last paragraph. If you wait for nothing else, you are not stuck: the helper's later stop that needs you wakes you. `wait_for_agents` ends on quiet stops as on any other.

When a helper exits or is closed while it still owns live agents, its notice lists them as left without an owner. They keep running and nobody follows them: read `herdr:<helper>/subtree`, close them with `delete` on that address, or claim the ones you need with `tame`.

## History

Search `herdr:<terminal>` or `herdr:<terminal>/history` with a literal substring. Search covers the active session branch, including complete tool results, and returns newest matches first. Regex, whole-word and multiline modes are unsupported. The search is a bounded snapshot and does not claim complete coverage.

Read `herdr:<terminal>/history` for the last 20 items. One numbered line is one history item. To open a match, pass its line number as `offset`; `limit` selects up to 50 items starting there. Read earlier pages with an earlier offset. History and search do not authorize sending messages or advance the reply cursor.

## Messages

Read the agent directly in this Pi session before writing a plain text message to `herdr:<terminal>`. Your own helpers and your current owner need no prior read. The extension checks the identity it read without exposing a PID or session. If the agent changed, read it again before sending. A waiting agent and an agent still starting refuse messages.

Messages use steering: they arrive after the recipient's current tool calls and before its next model request. An idle recipient starts immediately. Herdr wakes an asleep recipient before delivering the message. `HERDR_WAKE_FAILED` includes the App's reason and confirms that the message was not sent. Read the terminal again before retrying: its state may have changed even though no message was sent. `HERDR_OUTCOME_UNKNOWN` does not confirm delivery or refusal; inspect the effect before retrying. It includes the App's reason if the App supplied one.

When the App answers that it did not start the delivery, the write says the message was not delivered, gives the App's reason, and no recovery notice follows. `HERDR_STALE_TARGET` means the recipient's Pi or session changed since your read: read it again before sending. `HERDR_UNKNOWN_AGENT` means the terminal is gone or was named by its display name, and `HERDR_SEND_SELF` means it is your own. `HERDR_SEND_REFUSED` covers the other refusals, such as an agent that is still starting. Only answers that the App gives before delivery count; any other answer stays `HERDR_OUTCOME_UNKNOWN`, also one that says no message was sent.

Every message between agents names its sender inside the text, as `hc send` does: `<hc from="laptop/t7 reviewer">text</hc>`, with the sender's terminal address and name. The extension adds the tag to your writes, to the first task of a replica or sub-agent, and to the stop reports and wait results that arrive as messages. A `<hc from="…">` tag in a message you receive tells you who wrote it and where to answer; do not add one yourself.

## Broadcasts

Use `write` with a plain text message and one of these destinations:

- `herdr:` sends to all listed Pi agents except the sender.
- `herdr:workstation` sends to agents on that machine. The machine must be in the initiating App's configured machine list, even when it has no agents.
- `herdr:@helpers` sends to helpers owned by the current session, including replicas, sub-agents and agents claimed with `tame`.

A broadcast does not require a prior read. It inspects each recipient and reports `delivered`, `refused` or `unknown` separately. An empty recipient list sends nothing. One refusal does not stop delivery to the other recipients. Inspect an unknown delivery before retrying it.

A bare terminal ID can also be a machine name. If both exist, the write is refused before delivery. Use `herdr:@machine/<name>` for the machine or `herdr:@terminal/<address>` for the individual terminal. Individual writes still require a prior read unless the agent is your helper or current owner.

## Waiting

`wait_for_agents` waits until each agent is idle, waiting for the user, in error, exited, or asleep. The wait does not require an asleep agent to wake, and reports its retained status. While an agent is waking, the wait continues until it stops. Your replicas and sub-agents report each stop automatically. Find it through `tool_search`. Pass one address or a list as `path`. One result covers all listed agents and holds each agent's timeline, as a read does, with the read budget shared between them. It counts as a read for a later write.

Calling it right after a write to an idle agent waits for that agent's reply. A stop does not always mean the assignment is finished.

By default the call waits. A new message to you during the wait moves it to the background. With `background: true` the call returns at once. A background result arrives as a message and wakes you when you are idle. Stopping your turn or reloading Pi does not cancel background waits; switching sessions or moving in the session tree does.

## Replicas

`replicate({name, task, workingDocument})` copies your current session and starts the copy in its own Herdr space, with the same model, thinking level and directory. The optional `workingDocument` is a single-line path shown in its stop, handoff and exit notices and may be changed by the helper. The copy receives a task message: it is a replica, completes only its assignment, changes only the files the assignment covers, does not commit or change Git state, does not ask the user, and stops with a final message about what it did, the files it changed and what is left. The tool returns the replica's address, such as `herdr:workstation/t9`.

There is no worktree, branch or automatic join: the replica's changes appear in your directory as it makes them. Give each replica that changes files its own area, and commit the combined result yourself after checking it.

Each time the replica stops (idle, waiting, in error or exited), its timeline arrives as a message, as a background `wait_for_agents` result does. A stop that needs you wakes you when you are idle. A stop that needs nothing from you joins your context without starting or interrupting a turn, and you read it at your next turn, in order with the other notices; see [Stop notices](#stop-notices). The replica's inherited conversation is not reported, only what it does after the copy. Messages keep arriving after every new stop until you close or release your helper. Following survives a restart in the same Pi session and a teleport to another folder, worktree or machine visible to the same Herdr App. A machine move changes the helper's address; use the address in its next notice. You still own the helper and can write to or close it without reading it first. Sleep and wake do not release ownership or produce a stop notice; the next real stop is reported as usual. Each failed wake the follower observes produces a notice with the reason, even when two attempts fail for the same reason. Following continues, and checking the same retained failure again does not repeat the notice. With older Herdr versions that omit attempt IDs, matching failures during one sleep can be indistinguishable. A temporarily unavailable helper remains followed; an exit is reported once and following continues in case it resumes in the same terminal. A new replica that does not start answering within three minutes is reported as a startup failure.

Write to the replica to answer its question or steer it on its assignment, without reading it first. A write or delete right after the launch can fail with `HERDR_REPLICA_STARTING` while the replica's Pi starts; try again shortly.

Replicas and sub-agents can launch their own replicas and sub-agents at any depth. Helpers report to the agent that launched them. A copy does not follow the replicas of the session it was copied from.

`replicate` fails without starting anything with `HERDR_UNAVAILABLE` outside a Herdr terminal, `HERDR_REPLICATE_UNSUPPORTED` when Herdr App is too old (update it and reload Pi), `HERDR_REPLICATE_REFUSED` for launch input Herdr rejects, `HERDR_REPLICATE_UNSAVED` in a session that is not saved, and `HERDR_REPLICATE_NO_MODEL` without a selected model. `HERDR_REPLICATE_FAILED` and `HERDR_INVALID_REPLY` have an unknown effect: read `herdr:` before replicating again, because the replica may be running.

## Tame and release

`tame({terminal})` claims a free agent as your helper for one assignment and follows its stops. After checking its finished result, use `tame({terminal, action: "release"})` to stop following and free it for another agent to claim. An agent already owned by another session must be released by that owner first; an orphan, whose owner is gone, can be claimed directly. Ownership survives session reloads. A helper started before Herdr App fork-0.1.18-97 may appear free after a reload; claim it once with `tame({terminal})` to resume following it. If a claim or release has an unknown outcome, use `tame({terminal, action: "status"})` to inspect ownership before retrying.

## Sub-agents

`subagent({name, task, profile, requestId?, folder?, machine?, model?, thinking?, fallbackModel?, askUser?})` starts a fresh Pi in its own Herdr space with the profile's model and thinking level, in `folder` (default: your directory). It does not see your conversation, so write a task that stands alone. Its first message tells it that it is a sub-agent, completes only its assignment, does not ask the user, and stops with a final message about the result, the files it changed and what is left. In your directory, or a folder that holds it or lies inside it, it also changes only the files its assignment covers and does not commit or change Git state unless the assignment says so.

Supply a stable `requestId`, such as an issue ID, to recover an interrupted launch. Reuse the same key and inputs after a confirmed non-submission or interruption. Without it the key is derived from the session and tool call. If the saved outcome is still unknown, the same key may return that receipt again: read `herdr:` and inspect the space or tab named for the sub-agent. If it exists, read its terminal and use `tame` to follow it. If absent, review any recovery notices and wait for any pending launch to finish; absence alone does not prove a delayed launch cannot still happen. Once you establish that no agent was created, retry with a new `requestId`. Never start another agent while the original might still be created.

With `askUser: true` the first message lets the sub-agent ask the user with `ask_user` for a decision only the user can make, such as accepting a task or choosing between real options; its other questions still come to you. Use it for a sub-agent that works for the user directly, such as a project manager that gets a task accepted. While it waits for the user's answer, you get a stop notice with status `waiting` and the question; writes to it are refused until the user answers, and you hear again when it stops after the answer.

The call returns once the sub-agent answered for the first time; a profile's fallback model starts it when the primary fails at startup. You follow it as a replica: each stop arrives as a message, and you can write to it about its assignment without a prior read. Following survives a Pi reload.

`subagent` fails without starting anything with `HERDR_UNKNOWN_PROFILE` (read `herdr:profiles`), `HERDR_SUBAGENT_UNSUPPORTED` when Herdr App is too old, `HERDR_INVALID_FOLDER` and `HERDR_SUBAGENT_REFUSED`. `HERDR_SUBAGENT_NOT_STARTED` means its tab opened but its model failed or it exited: read it for the error and close it with `delete`. `HERDR_SUBAGENT_FAILED` and `HERDR_OUTCOME_UNKNOWN` can mean the launch effect is unknown: follow the inspection and recovery steps above before starting another agent.

## Parking

A helper that is idle and may be needed again, such as a standing project manager between requests, costs a Pi process and keeps sending idle reminders. `park({terminal})` closes it for real, like `delete`, and keeps a bookmark of it in Herdr App: its name, how it is owned, its first task, its Pi session file, folder, machine, model and thinking level, and the command that reopens it. Nothing of it stays in the sidebar, and no stop notice or idle reminder arrives for it. The result names the bookmark (`pk-…`) and its name. Bookmarks survive a Pi reload, compaction and restart, because the App keeps them under your Pi session. Parking a terminal that is already parked changes nothing and names the same bookmark.

`restore({bookmark, message?})` starts a new Pi on the bookmarked session file, with the same name, model, thinking level, folder and role, in a new space. `bookmark` is the id or the name from the `Parked:` section of `herdr:`. The optional `message` is the first request for the restored helper; Herdr tags it with you as sender, so do not add a tag. Without it the helper comes up idle. The result is a launch result with a new terminal address, and you follow the restored helper like a fresh one: its startup is watched, each stop arrives as a notice, and it survives a reload. A restored helper is the same agent as before, with its conversation intact; the old terminal address is gone. A read of the old address says it is parked and names the bookmark.

Only the recorded owner can park a helper of its own, a replica or sub-agent that is idle. `park` refuses without closing anything, with a code and the blocking items as data:

- `HERDR_PARK_NOT_OWNER`: you are not the recorded owner, or your read of the owner is stale. `HERDR_PARK_NOT_HELPER`: the agent is tamed or was started by the user.
- `HERDR_PARK_STALE`: its Pi or session changed since your read; read it again. `HERDR_PARK_SPLIT_TAB`: its tab holds other panes.
- `HERDR_PARK_DESCENDANTS`: it owns agents that have not finished; the data lists them. Park or close them first, or delete its `/subtree`.
- `HERDR_PARK_WORKING`: it is not idle. The reason is `turn`, `hold`, `busy`, `question`, `pending` or `unreadable`, and the data lists the pending work: background shells, followed helpers, waits, questions and an open task bound with `bind_task`. Wait for it, or end that work.
- `HERDR_PARK_NOT_REOPENABLE`: Herdr cannot reopen it on its own session; `delete` it instead. `HERDR_PARK_FULL`: you hold 32 bookmarks; the data lists them, and `delete` on `herdr:parked/<id>` forgets one. `HERDR_PARK_CONFLICT`: the bookmark list changed under the App; try again.

`restore` refuses without starting anything with `HERDR_PARK_UNKNOWN` (no such bookmark of yours), `HERDR_PARK_BUSY` (another restore of it is running), `HERDR_PARK_SESSION_OPEN` (a running agent already holds the session; the data names it), `HERDR_PARK_UNAVAILABLE` (its machine is disconnected, or its folder or session file is gone; the bookmark stays), `HERDR_PARK_RESTORED_BY_USER` and `HERDR_PARK_LAUNCH_FAILED` (the bookmark stays and you can try again). When the user restored a bookmark in the App, it shows `restored by the user as herdr:<terminal>` and the agent is the user's: claim it with `tame`.

`delete({path: "herdr:parked/<id>"})` forgets a bookmark for good. The session file stays on disk, but nothing points at it. A bookmark of an owner that is gone stays, and the user can restore or forget it in the App.

`HERDR_PARK_REFUSED` means the App refused a park, restore or forget before it started it, for example because your terminal's placement changed; nothing changed, and the text carries the App's reason.

`HERDR_PARK_FAILED`, `HERDR_OUTCOME_UNKNOWN` and `HERDR_INVALID_REPLY` have an unknown effect: read `herdr:` before anything else. A Parked line for the helper means the park went through, and a running agent means it did not. Repeating `park` is safe, and repeating `restore` reuses the bookmark's request key and starts no duplicate. `HERDR_PARK_UNSUPPORTED` means Herdr App is too old: update it and reload Pi; nothing happened. A park or restore cut by a message that arrived at the same moment delays the work: the restored helper continues an interrupted turn.

## Closing

`delete({path: "herdr:<terminal>"})` ends that Pi and closes its tab; the space closes with its last tab. An asleep agent can be deleted without waking it. Read the agent in this session first, as for a write, unless it is your replica or sub-agent; a `wait_for_agents` result counts. A refused delete leaves the agent running: `HERDR_READ_FIRST` without a read, `HERDR_STALE_TARGET` after its Pi or session changed (read it again), `HERDR_DELETE_SELF` for your own terminal, `HERDR_DELETE_SPLIT_TAB` for a tab that holds other panes, `HERDR_UNKNOWN_AGENT` when the terminal is gone, `HERDR_DELETE_REFUSED` with the App's reason when it refused for another cause, `HERDR_DELETE_UNSUPPORTED` when Herdr App is too old and needs an update and a Pi reload, and `HERDR_DELETE_HAS_CHILDREN` when the agent still owns live agents (see below). `HERDR_OUTCOME_UNKNOWN` and `HERDR_DELETE_FAILED` have an unknown effect: read `herdr:` before retrying.

An agent's children are its responsibility, so `delete` refuses an agent that owns live sub-agents, replicas or tamed helpers, at any depth. `HERDR_DELETE_HAS_CHILDREN` lists each one (terminal, name, status, depth, how it is owned) and closes nothing. Write to the agent so it lets its children finish and closes them itself, then delete it. When it cannot do that, because it hung, its Pi is gone or it is asleep for good, the owner closes everything at once with `delete({path: "herdr:<terminal>/subtree"})`; read the same address first to see what it will close. The cascade works from the App's list of descendants, not from inspecting the agent, so a hung or dead target does not stop it. It closes the deepest agents first, then the target, and reports each closed, released or failed agent. A tamed helper under the subtree is released, not closed, and nothing below it is touched. If any agent fails to close, nothing above it is closed, so no agent is left without its owner. Only the target's owner may use it (anyone, for an orphan whose owner is gone); an agent nobody owns is the user's and needs your read first. It refuses a subtree that contains your own terminal (`HERDR_DELETE_SELF`) and an agent owned by another session (`HERDR_DELETE_NOT_OWNER`).

A helper whose Pi has exited stops counting as pending work once its exit notice reaches you, so it does not block `park` of its owner. It stays followed, so a Pi restarted in its terminal counts again. `delete` it even though `herdr:` no longer lists it; a read of it answers `HERDR_AGENT_EXITED`.

Use each helper for one assignment. After checking its finished result, close a replica or sub-agent you launched with `delete`, which ends it and leaves no way back. Release a helper you claimed with `tame` instead of deleting it. Start or claim a new helper for new work. Keep a helper open and give it new requests only if its assignment explicitly says to stay open and take them, as with a standing project manager; while such a helper has nothing open, [park](#parking) it between requests and restore it for the next one instead of leaving it running.

Agents started with `agent` belong to the user and stay open until the user decides to close them.

`HERDR_NOT_SUBMITTED` means the App request had no effect. Delete reports the App's reason and next step. For a missed deadline, wait for the App to respond, then retry. For a size limit, shorten the request input before retrying. `HERDR_RECOVERY_UNSUPPORTED` means the App needs an update for durable recovery. `HERDR_RECOVERY_STORAGE` means the recovery journal or receipt could not be recorded: check saved outcomes, storage permissions and available space before retrying. `HERDR_OUTCOME_UNKNOWN` means the App may have performed the request. Inspect its effects before retrying a mutation; a read-only request is safe to retry.

If Herdr is unavailable, run Pi in a Herdr terminal with a current App and reload Pi. Without Herdr App, in a terminal of Herdr Core or in a chat of Circus, these tools do not work. Use `hc` there: `hc --skill` explains how to start helpers, follow them and send messages. Data comes from the target Pi's authenticated socket. There is no terminal-screen fallback.
