import { enableCompileCache } from "node:module";

import type { ChatProcessOptions } from "./protocol.ts";

// The other modules load faster from the second start on.
enableCompileCache();

const { runChatProcess } = await import("./chat-process.ts");
await runChatProcess(JSON.parse(process.argv.at(-1) ?? "") as ChatProcessOptions);
