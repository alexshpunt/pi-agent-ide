export interface ShellOptions {
  cwd?: string; // can be on another machine, such as ssh://build/home/me/app
  stdin?: string;
  timeoutSeconds?: number; // default 60
  background?: boolean;
  name?: string; // of the session
}
/** A command that fails does not throw. A command that still runs after timeoutSeconds, or after up to 2 seconds with background, goes on in its session, and exit_code is missing. */
export type ShellResult = {
  output: string;
  exit_code?: number;
  session: string;
};
