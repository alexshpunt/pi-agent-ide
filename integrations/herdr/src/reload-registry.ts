import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

const SOCKET_PATH_LIMIT = process.platform === "linux" ? 107 : 103;
// Room for the longest registration socket filename: `<pid>-<16 hex>.sock`.
const SOCKET_FILENAME_BYTES = 32;
const REGISTRY_HASH_HEX_LENGTH = 16;
const FALLBACK_TMP = "/tmp";

/**
 * The directory that holds reload registrations for the current TMPDIR and user.
 * Both the extension and the CLI resolve it with this function so they agree on
 * where sockets live. A long TMPDIR cannot hold a Unix socket, so fall back to a
 * short hash-named directory under /tmp.
 */
export function reloadRegistryRoot(): string {
  const uid = process.getuid?.();
  const preferred = path.join(tmpdir(), `pi-herdr-reload-${uid}`);
  if (
    Buffer.byteLength(path.join(preferred, "x".repeat(SOCKET_FILENAME_BYTES))) <= SOCKET_PATH_LIMIT
  )
    return preferred;
  const hash = createHash("sha256")
    .update(preferred)
    .digest("hex")
    .slice(0, REGISTRY_HASH_HEX_LENGTH);
  return path.join(FALLBACK_TMP, `pi-herdr-reload-${uid}-${hash}`);
}
