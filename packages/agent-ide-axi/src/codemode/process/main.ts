import { runChatProcess } from "./chat-process.ts";
import type { ChatProcessOptions } from "./protocol.ts";

await runChatProcess(JSON.parse(process.argv.at(-1) ?? "") as ChatProcessOptions);
