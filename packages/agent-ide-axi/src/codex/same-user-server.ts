import { readFile } from "node:fs/promises";
import net, { type AddressInfo } from "node:net";

/**
 * Listens on a free port of this computer for the programs of the same user. Codex can only reach a
 * code-mode host over TCP and sends no key, so other users of the computer could run scripts there.
 * Only Linux tells the user of a connection. On another system nobody can connect.
 */
export async function listenForUser(
  onConnection: (socket: net.Socket) => void,
): Promise<{ readonly port: number; close(): void }> {
  const server = net.createServer((socket) => {
    socket.on("error", () => void 0);
    void isOfUser(socket).then((isAllowed) => {
      if (isAllowed) onConnection(socket);
      else socket.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { port: (server.address() as AddressInfo).port, close: () => server.close() };
}

async function isOfUser({ remotePort = 0, localPort = 0 }: net.Socket): Promise<boolean> {
  try {
    const table = await readFile("/proc/net/tcp", "utf8");
    return userOfConnection(table, remotePort, localPort) === process.getuid?.();
  } catch {
    return false;
  }
}

/** Finds the end of the connection that belongs to the client. The table has numbers in hex. */
export function userOfConnection(
  table: string,
  clientPort: number,
  serverPort: number,
): number | undefined {
  const ends = [clientPort, serverPort].map(
    (port) => `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`,
  );
  for (const line of table.split("\n").slice(1)) {
    const [, local, remote, , , , , user] = line.trim().split(/\s+/u);
    if (local === ends[0] && remote === ends[1]) return Number(user);
  }
  return undefined;
}
