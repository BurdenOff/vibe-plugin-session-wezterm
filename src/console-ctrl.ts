/**
 * Ctrl+C for WezTerm sessions on Windows (BOFF-35971).
 *
 * Windows keeps an "ignore Ctrl+C" flag per process, and every child copies
 * it from its parent when it starts. A wezterm-mux-server started detached
 * (by this plugin through child_process, or by `wezterm cli` starting the GUI)
 * runs in a new process group, which sets that flag. Every shell the mux
 * starts, and every program typed into it, then ignores CTRL_C_EVENT: the
 * 0x03 byte that `wezterm cli send-text` delivers reaches the console, the
 * console raises Ctrl+C, and `ping` or a build keeps running.
 *
 * The plugin therefore starts each Windows pane through a small wrapper
 * (console-wrap.ts) that clears the flag, starts the shell, and then ignores
 * Ctrl+C itself so it keeps the pane open. This module builds that command
 * and tells callers when a session cannot be interrupted.
 */

/** Session metadata key set on panes started through the wrapper. */
export const CTRL_C_METADATA_KEY = "windowsCtrlC";

/** The Ctrl+C byte a terminal sends. */
const CTRL_C = "\x03";

/**
 * The program a new Windows pane runs: the shell asked for, else %ComSpec%,
 * else cmd.exe (the program wezterm itself starts when nothing is set).
 */
export function windowsPaneShell(
  shell: string | undefined,
  env: Record<string, string | undefined>,
): string {
  const chosen = shell?.trim();
  if (chosen) return chosen;
  const comspec = env.ComSpec?.trim() || env.COMSPEC?.trim();
  return comspec || "cmd.exe";
}

/**
 * The argv `wezterm cli spawn --` gets for a Windows pane: Bun, the wrapper
 * script, `--`, then the shell's program and arguments. Null when the wrapper script is not shipped
 * next to the plugin, in which case the pane starts the shell directly.
 */
export function consoleWrapperArgv(
  bun: string,
  wrapperScript: string | null,
  program: string[],
): string[] | null {
  if (!wrapperScript) return null;
  return [bun, wrapperScript, "--", ...program];
}

/**
 * Why Ctrl+C cannot stop a running program in this session, or null when it
 * can. Only sessions this plugin started on Windows before the wrapper
 * existed are known to be affected; adopted workspaces belong to the user's
 * own WezTerm and are left to it.
 */
export function interruptUnsupportedReason(
  sessionId: string,
  platform: NodeJS.Platform,
  metadata: Record<string, unknown> | undefined,
): string | null {
  if (platform !== "win32" || !metadata) return null;
  if (metadata.adopted === true) return null;
  if (typeof metadata.weztermPaneId !== "number") return null;
  if (metadata[CTRL_C_METADATA_KEY] === true) return null;
  return (
    `Ctrl+C was sent to session ${sessionId}, but Windows ignores it for ` +
    "programs running in this session: it was started by an older version " +
    "of the WezTerm plugin. Start a new session (for example " +
    "`vibe session create`) to stop programs with Ctrl+C, or end this one " +
    "with `vibe session kill`."
  );
}

/** Whether the bytes about to be typed contain Ctrl+C. */
export function containsCtrlC(bytes: string): boolean {
  return bytes.includes(CTRL_C);
}
