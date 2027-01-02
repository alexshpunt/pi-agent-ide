import { rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import { json } from "node:stream/consumers";

import { logDiagnostic } from "#src/api/diagnostic-log.ts";
import {
  preparePrivateDirectory,
  privateDirectory,
  privateSocket,
  shortHash,
} from "#src/core/private-socket.ts";

const PROGRAM = "agent-ide-axi";

export type AnswerHook = (
  path: string | undefined,
  message: unknown,
  response: http.ServerResponse,
) => void | Promise<void>;

/**
 * The address with this name. Only this user can reach it. The path has a hash of the name, because
 * macOS permits only 103 bytes, and its temporary directory takes half of them.
 */
export function hookAddress(name: string): string {
  return privateSocket(PROGRAM, privateDirectory(PROGRAM), shortHash(name));
}

/** Answers the hooks of an agent and the background process of its chat at the address. */
export async function listenForHooks(address: string, answer: AnswerHook): Promise<http.Server> {
  await preparePrivateDirectory(privateDirectory(PROGRAM));
  // The agent can start the server again, and a server that was killed leaves its file.
  if (process.platform !== "win32") await rm(address, { force: true });
  const respond = async (request: http.IncomingMessage, response: http.ServerResponse) =>
    answer(request.url, await json(request), response);
  const server = http.createServer((request, response) => {
    respond(request, response).catch((error: unknown) => {
      logDiagnostic("codemode", error);
      response.writeHead(400).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, resolve);
  });
  removeAtExit(address);
  return server;
}

/** The next server of the same agent can already listen there, with a file of its own. */
function removeAtExit(address: string): void {
  if (process.platform === "win32") return;
  const { ino } = statSync(address);
  process.once("exit", () => {
    if (statSync(address, { throwIfNoEntry: false })?.ino === ino) rmSync(address, { force: true });
  });
}
