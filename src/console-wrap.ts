/**
 * Shell wrapper that makes Ctrl+C work in WezTerm panes on Windows
 * (BOFF-35971). The plugin starts each Windows pane as
 *
 *   bun dist/console-wrap.js -- <shell>
 *
 * or, from the standalone `vibe` binary, through
 * `cmd.exe /d /c set BUN_BE_BUN=1&& vibe.exe dist/console-wrap.js -- <shell>`.
 *
 * Windows copies a process's "ignore Ctrl+C" flag into every child it starts.
 * The mux server usually runs with that flag set (it was started detached, in
 * a new process group), so shells started straight from it never stop on
 * Ctrl+C. This wrapper clears the flag, starts the shell in the same console
 * (so the shell and the programs it runs get Ctrl+C again), then sets the
 * flag for itself only, so that Ctrl+C stops the program in the shell but not
 * the wrapper that keeps the pane open. It exits with the shell's exit code.
 * See console-ctrl.ts for the plugin side.
 */
import { dlopen, FFIType } from "bun:ffi";

/** What the wrapper needs from the system; replaced in tests. */
export interface ConsoleWrapDeps {
  platform: NodeJS.Platform;
  /** SetConsoleCtrlHandler(NULL, ignore); false when the call failed. */
  setIgnoreCtrlC: (ignore: boolean) => boolean;
  /** Starts the shell in this console and resolves with its exit code. */
  spawnShell: (argv: string[]) => Promise<number>;
  /** Keeps the process alive on a console signal instead of exiting. */
  ignoreSignal: (signal: "SIGINT" | "SIGBREAK") => void;
  warn: (message: string) => void;
}

const USAGE = "usage: bun console-wrap.js -- <shell> [args...]";

/** The shell argv after `--`, or null when none was given. */
export function parseWrapArgs(argv: string[]): string[] | null {
  const dash = argv.indexOf("--");
  const rest = dash === -1 ? argv : argv.slice(dash + 1);
  return rest.length > 0 && rest[0]?.trim() ? rest : null;
}

/**
 * Runs the shell with Ctrl+C enabled and returns its exit code. A failed
 * flag change is reported in the pane but never stops the shell from
 * starting: a pane without working Ctrl+C is better than no pane.
 */
export async function runConsoleWrapper(
  argv: string[],
  deps: ConsoleWrapDeps,
): Promise<number> {
  const shell = parseWrapArgs(argv);
  if (!shell) {
    deps.warn(USAGE);
    return 2;
  }
  const windows = deps.platform === "win32";
  if (windows && !deps.setIgnoreCtrlC(false)) {
    deps.warn(
      "VibeControls: could not enable Ctrl+C for this session; use `vibe session kill` to stop a program that does not end.",
    );
  }
  let exited: Promise<number>;
  try {
    exited = deps.spawnShell(shell);
  } catch (err) {
    deps.warn(
      `VibeControls: could not start ${shell[0]}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 127;
  }
  if (windows) {
    // Only after the shell has started: it copied the cleared flag, and from
    // now on Ctrl+C stops what runs in the shell, not this wrapper.
    deps.setIgnoreCtrlC(true);
    deps.ignoreSignal("SIGINT");
    deps.ignoreSignal("SIGBREAK");
  }
  return exited;
}

/** The part of bun:ffi's dlopen this wrapper uses; replaced in tests. */
export type OpenKernel32 = () => {
  symbols: { SetConsoleCtrlHandler: (handler: null, add: number) => number };
};

/* The only kernel32 call the wrapper makes. */
const openKernel32: OpenKernel32 = () =>
  dlopen("kernel32.dll", {
    SetConsoleCtrlHandler: {
      args: [FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
  });

/**
 * SetConsoleCtrlHandler(NULL, ignore) through bun:ffi. Loads kernel32 on the
 * first call and reports false instead of throwing when that fails.
 */
export function kernel32SetIgnoreCtrlC(
  open: OpenKernel32 = openKernel32,
): (ignore: boolean) => boolean {
  let lib: ReturnType<OpenKernel32> | null = null;
  return (ignore) => {
    try {
      lib ??= open();
      return lib.symbols.SetConsoleCtrlHandler(null, ignore ? 1 : 0) !== 0;
    } catch {
      return false;
    }
  };
}

/**
 * The shell's environment: the wrapper's own, without `BUN_BE_BUN`. The
 * launcher of the standalone `vibe` binary sets it so the binary runs this
 * script; left in place, every `vibe` command typed into the shell would act
 * as the bun CLI instead. Windows names are matched without case.
 */
export function shellEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || key.toUpperCase() === "BUN_BE_BUN") continue;
    out[key] = value;
  }
  return out;
}

/** The real system calls, used when the wrapper runs as a program. */
export function systemDeps(): ConsoleWrapDeps {
  return {
    platform: process.platform,
    setIgnoreCtrlC: kernel32SetIgnoreCtrlC(),
    spawnShell: (argv) =>
      Bun.spawn(argv, {
        stdio: ["inherit", "inherit", "inherit"],
        env: shellEnv(process.env),
      }).exited,
    ignoreSignal: (signal) => {
      process.on(signal, () => {});
    },
    warn: (message) => {
      process.stderr.write(`${message}\r\n`);
    },
  };
}

if (import.meta.main) {
  process.exit(await runConsoleWrapper(process.argv.slice(2), systemDeps()));
}
