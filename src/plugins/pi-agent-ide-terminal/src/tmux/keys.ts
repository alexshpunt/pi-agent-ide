import { encodeTerminalKeys } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";

/** The names of tmux for keys, as our own names. */
const NAMES: Readonly<Record<string, string>> = {
  enter: "enter",
  tab: "tab",
  escape: "escape",
  bspace: "backspace",
  dc: "delete",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  home: "home",
  end: "end",
};
const SEQUENCES: Readonly<Record<string, string>> = {
  space: " ",
  btab: "\u001b[Z",
  ic: "\u001b[2~",
  pgup: "\u001b[5~",
  pageup: "\u001b[5~",
  ppage: "\u001b[5~",
  pgdn: "\u001b[6~",
  pagedown: "\u001b[6~",
  npage: "\u001b[6~",
  f1: "\u001bOP",
  f2: "\u001bOQ",
  f3: "\u001bOR",
  f4: "\u001bOS",
  f5: "\u001b[15~",
  f6: "\u001b[17~",
  f7: "\u001b[18~",
  f8: "\u001b[19~",
  f9: "\u001b[20~",
  f10: "\u001b[21~",
  f11: "\u001b[23~",
  f12: "\u001b[24~",
};
const MODIFIERS: Readonly<Record<string, string>> = { C: "ctrl", M: "alt", S: "shift" };

/** The input for the words of `send-keys`. A word that names no key is text, as in tmux. */
export function encodeKeys(words: readonly string[], literal: boolean): string {
  return words.map((word) => (literal ? word : (encodeKey(word) ?? word))).join("");
}

function encodeKey(word: string): string | undefined {
  if (/^\^[A-Za-z[\\\]^_?@]$/u.test(word)) return encodeTerminalKeys(word);
  const [, prefix = "", key = ""] = /^((?:[CMS]-)*)(.+)$/su.exec(word) ?? [];
  const name = key.toLowerCase();
  if (prefix === "") return SEQUENCES[name] ?? (NAMES[name] && encodeTerminalKeys(NAMES[name]));
  if (prefix === "C-" && name === "space") return "\u0000";
  const modifiers = prefix.split("-", prefix.length / 2).map((letter) => MODIFIERS[letter]);
  try {
    return encodeTerminalKeys([...modifiers, NAMES[name] ?? key].join("+"));
  } catch {
    return undefined;
  }
}
