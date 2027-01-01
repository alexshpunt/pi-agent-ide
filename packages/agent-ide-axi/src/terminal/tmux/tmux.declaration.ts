/** Controls the sessions of commands: send-keys, capture-pane, wait-for-text, wake-on-text, wait-for-silence, wait-for-exit, kill-session, list-sessions, help. */
export declare function tmux(command: string): Promise<string>;
// const { session } = await bash("npm run dev", { background: true });
// await tmux(`wait-for-text -t ${session} -E 'ready|Error'`);
// wake-on-text wakes you later, at each such line.
