# Linear usage observations

The local usage report summarizes observed calls over rolling one-hour and 24-hour windows, grouped by the Linear viewer identity, source, path and, for MCP calls, tool name. The identity is a SHA-256 digest of the viewer ID; when the viewer is unavailable it is reported as `unknown`. Tokens, request payloads and response bodies are not recorded.

For direct GraphQL calls, the report sums valid `X-Complexity` response headers. A missing or invalid value is counted as unknown, not zero. MCP tool calls are counted individually, but their internal GraphQL work is not visible: their complexity is always unknown, and MCP response headers are not treated as GraphQL quota information. Observed complexity sums are therefore not necessarily the total actual usage. Cached operations and requests from other clients are not represented.

The most recent observed GraphQL quota fields are shown separately for each viewer; fields can come from different responses and do not predict remaining capacity. Each budget's `deficit` gives the difference between limit and remaining from the latest single response containing both, with its observation time. Linear uses a continuously refilled leaky bucket, so this is not total spend over the past hour. `unattributed` is null (unknown): local observations cannot measure remote sources such as the Supabase task-memory mirror or other machines, and the quota deficit cannot be used to calculate their spend. A quota measurement may be reserved when no GraphQL quota headers or measurement attempt were observed for that viewer in the preceding 20 minutes. The reservation is shared between processes and saved before dispatch. It only limits measurements; it does not throttle normal requests.

Observations are stored locally under `${PI_CODING_AGENT_DIR:-~/.pi/agent}/linear-usage/usage.sqlite`, with restrictive permissions on supported systems. The store retains at most 50,000 recent events and removes events older than 24 hours on writes. When capacity is reached, old events are discarded and the report marks the 24-hour totals as truncated. Recording and probe reservation are best effort and never change the result of a Linear operation. Delete this directory to discard the local observations.
The report's `droppedRecords` counts known failed writes over the store's lifetime, plus unflushed failures in the reporting process. A process flushes its count with its next successful record; failures still pending when it exits cannot be counted.

Run `linear-axi usage` for the JSON report. While the Pi extension is running, it periodically schedules a separate low-cost `rateLimitStatus { __typename }` GraphQL probe when the selected connection supports native access and no quota or probe has been observed for 20 minutes. The probe does not run on the MCP call path. It is recorded as `linear-usage-probe` with its observed response complexity. If the extension is not running or native authorization is unavailable, the last budget may be stale.

Built-in source tags distinguish `task` (agent-data task operations, including `bind_task`), `pi-agent-linear` (direct Linear operations), `linear-axi` (standalone calls), and `linear-usage-probe` (background measurements). The `task` tag does not distinguish individual task entry points.

## Add a caller

Use the bundled `@nikolauska/linear-axi/dist/usage-log.js` recorder rather than writing SQLite directly; a working copy has it as source in `src/usage-log.ts`. Call it once for each response; for an MCP dispatch use `path: "mcp"` and the tool name, and omit headers. Supply the verified Linear viewer ID, not a credential; omit `identity` if unknown. `source` must be a short stable lowercase component identifier (`[a-z0-9_-]`, at most 32 characters). Never pass request bodies or tokens.

```js
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const fromLinear = createRequire(import.meta.resolve("pi-agent-linear/package.json"));
const moduleUrl = pathToFileURL(fromLinear.resolve("@nikolauska/linear-axi/dist/usage-log.js"));
const { recordLinearUsage } = await import(moduleUrl.href);
recordLinearUsage({
  source: "my-component",
  path: "graphql",
  identity: viewerId,
  headers: response.headers,
});
```

The SQLite `events` table holds timestamp in epoch milliseconds, source, path, tool, SHA-256 viewer identity, nullable observed complexity and a JSON object of numeric quota headers. A transaction prunes events and bounds the row count; use the recorder so concurrent writers share this policy. No call arguments, response bodies or credentials are stored. Calls that fail before an HTTP response and activity inside the remote MCP server cannot be counted as GraphQL requests here.
