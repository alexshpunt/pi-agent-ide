/**
 * Things the agent should know about the language servers behind its results, such as a server
 * that restarted or a request that waited for a free slot. Clients post them while they work;
 * the tool that builds the next result takes them and shows them with it.
 */
const pending: string[] = [];

/** Queue a notice for the next result; a notice already waiting is not queued twice. */
export function postServerNotice(text: string): void {
  if (!pending.includes(text)) pending.push(text);
}

/** Remove and return the queued notices. */
export function takeServerNotices(): string[] {
  return pending.splice(0);
}
