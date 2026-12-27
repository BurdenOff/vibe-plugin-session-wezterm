/**
 * Session environment variables for WezTerm panes on Windows (BOFF-25788).
 *
 * On Windows `wezterm cli spawn` only asks the already-running mux server to
 * create a pane; the pane's shell inherits the server's environment, not the
 * environment of the `wezterm cli` client. Passing the variables as the
 * client's OS environment therefore never reached the shell, while the agent
 * still reported them as applied.
 *
 * Like the POSIX path (a self-deleting env file sourced before the shell
 * starts), the variables are written to a file in a fresh private temp
 * directory that the pane's own shell reads and deletes as it starts:
 *
 * - cmd.exe runs a generated `env.cmd` through `/k`. Each value is escaped
 *   for a `set` line, and the batch deletes itself and its directory.
 * - PowerShell (powershell.exe, pwsh.exe) runs a short `-EncodedCommand`
 *   that reads a UTF-8 JSON file, sets each variable for the process and
 *   deletes the file. Any value works there.
 *
 * Values never appear on a command line, in a log or in an answer; only the
 * temp file path does. Values cmd.exe cannot hold (line breaks, non-ASCII
 * characters, very long lines) and shells other than cmd.exe and PowerShell
 * are reported back as "not applied" with what to change, instead of being
 * silently dropped.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type WindowsShellKind = "cmd" | "powershell" | "unsupported";

/** cmd.exe refuses command lines longer than 8191 characters. */
const MAX_CMD_LINE = 8_000;

/** How long an unread env file may live before the agent deletes it. */
const DEFAULT_FALLBACK_CLEANUP_MS = 60_000;

/** The executable name of a shell path, lowercased and without `.exe`. */
export function windowsShellName(shell: string): string {
  const trimmed = shell.trim().replace(/^"(.*)"$/, "$1");
  const last = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return last.toLowerCase().replace(/\.exe$/, "");
}

export function windowsShellKind(shell: string): WindowsShellKind {
  const name = windowsShellName(shell);
  if (name === "cmd") return "cmd";
  if (name === "powershell" || name === "pwsh") return "powershell";
  return "unsupported";
}

/**
 * A `set` line for cmd.exe that assigns `value` literally, or null when
 * cmd.exe cannot hold the value.
 *
 * In a batch file `%` expands variables (written as `%%`), and outside quotes
 * `^ & | < > ( ) "` are operators unless escaped with `^`. Escaping every one
 * of them (instead of quoting the value) keeps a `"` inside a value from
 * switching quote mode, so no value can end the `set` command early. `!` is
 * literal because the shell is started with delayed expansion off.
 */
export function cmdSetLine(key: string, value: string): string | null {
  // Printable ASCII and tabs only: a batch file is read in the console's
  // code page, and a line break would end the command.
  if (!/^[\t\x20-\x7e]*$/.test(value)) return null;
  const escaped = value.replace(/%/g, "%%").replace(/[\^&|<>()"]/g, "^$&");
  const line = `@set ${key}=${escaped}`;
  return line.length > MAX_CMD_LINE ? null : line;
}

/** A PowerShell single-quoted string literal. */
function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** UTF-16LE base64, the encoding `powershell -EncodedCommand` expects. */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** The PowerShell script that loads, applies and deletes the env file. */
export function powerShellEnvScript(envFilePath: string): string {
  return [
    `$vibeEnvFile = ${psQuote(envFilePath)}`,
    "try {",
    "  $vibeEnvData = [System.IO.File]::ReadAllText($vibeEnvFile, [System.Text.Encoding]::UTF8) | ConvertFrom-Json",
    "  foreach ($vibeEnvProp in $vibeEnvData.PSObject.Properties) {",
    "    [System.Environment]::SetEnvironmentVariable($vibeEnvProp.Name, [string]$vibeEnvProp.Value, 'Process')",
    "  }",
    "} finally {",
    "  Remove-Item -LiteralPath ([System.IO.Path]::GetDirectoryName($vibeEnvFile)) -Recurse -Force -ErrorAction SilentlyContinue",
    "}",
    "Remove-Variable -Name vibeEnvFile, vibeEnvData, vibeEnvProp -ErrorAction SilentlyContinue",
  ].join("\n");
}

/**
 * Why a session's variables were not set, as a stable code the app translates
 * (BOFF-25788). The English `reason` stays as the fallback for older apps.
 * - `UNSUPPORTED_SHELL`: the shell is neither cmd.exe nor PowerShell.
 * - `UNSUPPORTED_VALUES`: cmd.exe cannot hold some values.
 * - `ATTACHED_SESSION`: the session attached to a running workspace.
 */
export type EnvironmentNotAppliedCode =
  "UNSUPPORTED_SHELL" | "UNSUPPORTED_VALUES" | "ATTACHED_SESSION";

export interface WindowsEnvLaunch {
  /** Program and arguments for `wezterm cli spawn -- …`. */
  program: string[];
  /** Variable names that could not be applied (never their values). */
  notApplied: string[];
  /** Value-free explanation with the next step, when something was not applied. */
  reason?: string;
  /** Machine-readable form of `reason`, set together with it. */
  code?: EnvironmentNotAppliedCode;
  /** Executable name of the shell (for example `nu`), set together with `reason`. */
  shellName?: string;
  /** Delete the env file now (spawn failed). */
  cleanup: () => void;
  /** Delete the env file later if the shell never read it. */
  scheduleFallbackCleanup: (delayMs?: number) => void;
}

function makePrivateDir(): string {
  // %TEMP% is inside the user's profile, readable by that user only.
  return mkdtempSync(join(tmpdir(), "vibe-wezterm-env-"));
}

function cleanupFns(dir: string | null) {
  const cleanup = () => {
    if (!dir) return;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* the shell already deleted it */
    }
  };
  const scheduleFallbackCleanup = (delayMs = DEFAULT_FALLBACK_CLEANUP_MS) => {
    if (!dir) return;
    const timer = setTimeout(cleanup, delayMs);
    if (typeof timer.unref === "function") timer.unref();
  };
  return { cleanup, scheduleFallbackCleanup };
}

/**
 * Prepare the program that starts `shell` in a new pane with `env` applied.
 * Writes the private env file (cmd.exe and PowerShell); the caller must call
 * `cleanup` when the spawn fails and `scheduleFallbackCleanup` when it works.
 */
export function prepareWindowsEnvLaunch(
  env: Record<string, string>,
  shell: string,
): WindowsEnvLaunch {
  const kind = windowsShellKind(shell);
  const keys = Object.keys(env);

  if (kind === "unsupported") {
    const name = windowsShellName(shell) || "this shell";
    return {
      program: [shell],
      notApplied: keys,
      code: "UNSUPPORTED_SHELL",
      ...(windowsShellName(shell)
        ? { shellName: windowsShellName(shell) }
        : {}),
      reason:
        `The vibe's environment variables were not set: VibeControls can pass them to cmd.exe and PowerShell on Windows, not to ${name}. ` +
        "Choose cmd.exe or PowerShell as the session's shell, or set the variables in that shell's own profile.",
      ...cleanupFns(null),
    };
  }

  const dir = makePrivateDir();
  const fns = cleanupFns(dir);
  try {
    if (kind === "powershell") {
      const filePath = join(dir, "env.json");
      writeFileSync(filePath, JSON.stringify(env), {
        encoding: "utf8",
        mode: 0o600,
      });
      return {
        program: [
          shell,
          "-NoExit",
          "-EncodedCommand",
          encodePowerShellCommand(powerShellEnvScript(filePath)),
        ],
        notApplied: [],
        ...fns,
      };
    }

    const lines: string[] = [];
    const notApplied: string[] = [];
    for (const [key, value] of Object.entries(env)) {
      const line = cmdSetLine(key, value);
      if (line === null) notApplied.push(key);
      else lines.push(line);
    }
    const filePath = join(dir, "env.cmd");
    // `(goto)` ends the batch before `del` runs, so cmd.exe does not complain
    // that the batch file it is reading has gone.
    lines.push('@(goto) 2>nul & del /f /q "%~f0" & rmdir "%~dp0." 2>nul');
    writeFileSync(filePath, `${lines.join("\r\n")}\r\n`, {
      encoding: "ascii",
      mode: 0o600,
    });
    return {
      program: [shell, "/v:off", "/k", filePath],
      notApplied,
      ...(notApplied.length > 0
        ? {
            code: "UNSUPPORTED_VALUES" as const,
            shellName: "cmd.exe",
            reason:
              `cmd.exe cannot hold the values of ${notApplied.join(", ")} (line breaks, non-ASCII characters or more than 8000 characters), so they were not set. ` +
              "Use PowerShell as the session's shell for these values, or shorten them.",
          }
        : {}),
      ...fns,
    };
  } catch (err) {
    fns.cleanup();
    throw err;
  }
}
