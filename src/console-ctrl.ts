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

/** Session metadata key with the reason a pane was started without it. */
export const CTRL_C_UNAVAILABLE_KEY = "windowsCtrlCUnavailable";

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
  return windowsComspec(env);
}

/**
 * How the wrapper script is run.
 *
 * - `bun`: a real Bun runtime (the agent's own when it runs on Bun, else the
 *   `bun` on PATH) runs the script directly.
 * - `standalone`: the agent is the single-file `vibe` binary (the Windows
 *   download and the FluidGrids robot MSI). It embeds Bun but runs the script
 *   only with `BUN_BE_BUN=1` in its environment; without it the binary treats
 *   the script path as a CLI command and the pane dies at once. `wezterm cli
 *   spawn` cannot set environment variables, so the pane starts through
 *   `cmd.exe /d /c set BUN_BE_BUN=1&& <binary> <script> -- <shell>`.
 */
export type WrapperRuntime =
  { kind: "bun"; bun: string } | { kind: "standalone"; binary: string };

/**
 * Pick the runtime for the wrapper: the running executable when it is Bun,
 * else `bun` from PATH, else the running executable as a standalone binary
 * (every agent runs on Bun, so a non-Bun executable is the compiled `vibe`).
 */
export function resolveWrapperRuntime(
  execPath: string,
  whichBun: () => string | null,
): WrapperRuntime {
  const exeName = execPath.split(/[\\/]/).pop() ?? "";
  if (/^bun(\.exe)?$/i.test(exeName)) return { kind: "bun", bun: execPath };
  const onPath = whichBun();
  if (onPath) return { kind: "bun", bun: onPath };
  return { kind: "standalone", binary: execPath };
}

/**
 * Characters that cmd.exe would read as syntax in the launcher's command
 * line. wezterm quotes an argument only when it holds spaces, and cmd.exe
 * does not understand the backslash-escaped quotes it would add, so such
 * paths cannot be passed through the launcher safely.
 */
const CMD_UNSAFE = /["%^&|<>!\r\n]/;

/** Longest command line cmd.exe accepts, with room for its own prefix. */
const CMD_MAX_LINE = 8000;

/** The result of building a Windows pane command. */
export type PaneCommand =
  { wrapped: true; argv: string[] } | { wrapped: false; reason: string };

/**
 * The argv `wezterm cli spawn --` gets for a Windows pane: the wrapper
 * script run by `runtime`, `--`, then the shell. When the wrapper cannot be
 * used, `reason` says why and the pane starts the shell directly (Ctrl+C
 * then does not stop programs in it, and interrupts say so).
 */
export function consoleWrapperArgv(
  runtime: WrapperRuntime,
  wrapperScript: string | null,
  program: string[],
  comspec: string,
): PaneCommand {
  if (!wrapperScript) {
    return {
      wrapped: false,
      reason: "the console-wrap script is not shipped next to the plugin",
    };
  }
  if (runtime.kind === "bun") {
    return {
      wrapped: true,
      argv: [runtime.bun, wrapperScript, "--", ...program],
    };
  }
  const unsafe = [runtime.binary, wrapperScript, ...program].find((part) =>
    CMD_UNSAFE.test(part),
  );
  if (unsafe !== undefined) {
    return {
      wrapped: false,
      reason: `"${unsafe}" contains characters cmd.exe cannot pass to the Ctrl+C helper`,
    };
  }
  const argv = [
    comspec,
    "/d",
    "/c",
    "set",
    "BUN_BE_BUN=1&&",
    runtime.binary,
    wrapperScript,
    "--",
    ...program,
  ];
  // cmd.exe refuses a command line longer than 8191 characters.
  if (argv.join(" ").length > CMD_MAX_LINE) {
    return {
      wrapped: false,
      reason: "the command line is too long for cmd.exe",
    };
  }
  return { wrapped: true, argv };
}

/** The cmd.exe that runs the standalone launcher: %ComSpec%, else cmd.exe. */
export function windowsComspec(
  env: Record<string, string | undefined>,
): string {
  return env.ComSpec?.trim() || env.COMSPEC?.trim() || "cmd.exe";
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
  if (metadata[CTRL_C_METADATA_KEY] === false) {
    const why =
      typeof metadata[CTRL_C_UNAVAILABLE_KEY] === "string"
        ? ` (${metadata[CTRL_C_UNAVAILABLE_KEY]})`
        : "";
    return (
      `Ctrl+C was sent to session ${sessionId}, but Windows ignores it for ` +
      `programs running in this session: the agent could not start the ` +
      `session through its Ctrl+C helper${why}. Use \`vibe session kill\` to ` +
      "stop a program that does not end, and see the agent log for details."
    );
  }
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
