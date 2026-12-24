/**
 * Keyboard input for WezTerm panes (BOFF-33846).
 *
 * The agent's session API speaks tmux: `vibe session keys --keys Enter` and
 * the app's key buttons send tmux key names (`Enter`, `C-c`, `Up`, `F5`, ...),
 * and tmux's `send-keys` turns them into the bytes a terminal would send.
 * `wezterm cli send-text` only sends text, so without a translation the pane
 * received the literal word "Enter". This module does the translation, and
 * picks the line ending a pane's shell accepts as Enter.
 */

/** Named keys, matched case-insensitively like tmux does. */
const NAMED_KEYS: Readonly<Record<string, string>> = {
  enter: "\r",
  escape: "\x1b",
  esc: "\x1b",
  tab: "\t",
  btab: "\x1b[Z",
  bspace: "\x7f",
  space: " ",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  home: "\x1b[H",
  end: "\x1b[F",
  ic: "\x1b[2~",
  insert: "\x1b[2~",
  dc: "\x1b[3~",
  delete: "\x1b[3~",
  ppage: "\x1b[5~",
  pageup: "\x1b[5~",
  pgup: "\x1b[5~",
  npage: "\x1b[6~",
  pagedown: "\x1b[6~",
  pgdn: "\x1b[6~",
  f1: "\x1bOP",
  f2: "\x1bOQ",
  f3: "\x1bOR",
  f4: "\x1bOS",
  f5: "\x1b[15~",
  f6: "\x1b[17~",
  f7: "\x1b[18~",
  f8: "\x1b[19~",
  f9: "\x1b[20~",
  f10: "\x1b[21~",
  f11: "\x1b[23~",
  f12: "\x1b[24~",
};

/** Control characters for `C-<char>` beyond the letters. */
const CONTROL_PUNCTUATION: Readonly<Record<string, string>> = {
  "@": "\x00",
  " ": "\x00",
  "[": "\x1b",
  "\\": "\x1c",
  "]": "\x1d",
  "^": "\x1e",
  _: "\x1f",
  "?": "\x7f",
};

/**
 * Bytes for one tmux key name (`Enter`, `C-c`, `M-x`, `C-M-a`, `F5`), or
 * null when the token is not a key name.
 */
export function keyNameToBytes(token: string): string | null {
  if (token.length === 0) return null;
  const named = NAMED_KEYS[token.toLowerCase()];
  if (named !== undefined) return named;

  const modifier = /^([CMS])-(.+)$/i.exec(token);
  if (!modifier) return null;
  const mod = (modifier[1] ?? "").toUpperCase();
  const rest = modifier[2] ?? "";

  if (mod === "M") {
    // Meta (Alt) is ESC followed by the key.
    const inner = keyNameToBytes(rest) ?? (rest.length === 1 ? rest : null);
    return inner === null ? null : `\x1b${inner}`;
  }

  if (mod === "S") {
    // Shift only changes a few keys a terminal can express.
    if (rest.toLowerCase() === "tab") return "\x1b[Z";
    return rest.length === 1 ? rest.toUpperCase() : null;
  }

  // Control.
  if (rest.length === 1) {
    const lower = rest.toLowerCase();
    if (lower >= "a" && lower <= "z") {
      return String.fromCharCode(lower.charCodeAt(0) - 96);
    }
    return CONTROL_PUNCTUATION[rest] ?? null;
  }
  if (rest.toLowerCase() === "space") return "\x00";
  // C-M-x: control applied under meta.
  const nested = /^M-(.+)$/i.exec(rest);
  if (nested) {
    const inner = keyNameToBytes(`C-${nested[1] ?? ""}`);
    return inner === null ? null : `\x1b${inner}`;
  }
  return null;
}

/**
 * What `sendKeys` writes to the pane. A string made only of tmux key names
 * separated by spaces (`Enter`, `C-c`, `Escape : w q Enter` is NOT one,
 * because ":" is not a key name) becomes the bytes of those keys; anything
 * else is sent as literal text, which is what tmux does with a single
 * argument it does not recognise.
 */
export function encodeKeys(keys: string): string {
  const tokens = keys.trim().split(/\s+/);
  if (keys.trim().length === 0) return keys;
  const bytes: string[] = [];
  for (const token of tokens) {
    const encoded = keyNameToBytes(token);
    if (encoded === null) return keys;
    bytes.push(encoded);
  }
  return bytes.join("");
}

/**
 * The text that runs `command` in a pane: the command followed by Enter.
 *
 * Windows console programs (cmd.exe, PowerShell) read a line when they get a
 * carriage return; a line feed alone is only a newline inside the edit
 * buffer, so `command\n` sat unexecuted at the prompt and every later command
 * was appended to the same line. On Windows every line break becomes `\r`.
 * POSIX shells run on a line discipline that already accepts `\n`, so their
 * input is unchanged.
 */
export function commandInput(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return `${command.replace(/\r?\n/g, "\r").replace(/\r+$/, "")}\r`;
  }
  return `${command}\n`;
}
