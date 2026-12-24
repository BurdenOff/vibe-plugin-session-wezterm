/**
 * The `wezterm cli` calls the web terminal makes (BOFF-33846): read a pane's
 * screen and cursor, and type into it. Shared by the attach bridge (POSIX,
 * inside ttyd) and the pane server (Windows).
 */
import { spawn as spawnChild, type ChildProcess } from "node:child_process";

import { buildSnapshot } from "./pane-view.js";
import type { PaneListEntry, PaneSnapshot } from "./pane-view.js";

const CLI_TIMEOUT_MS = 10_000;

export interface PaneTarget {
  paneId: number;
  wezterm: string;
}

interface CliResult {
  code: number | null;
  stdout: string;
}

/**
 * Every call passes `--no-auto-start`: when the mux server is unreachable the
 * bridge reports it instead of starting a second, empty mux server that would
 * take over wezterm's socket and hide the session from everything else.
 */
async function runCli(
  wezterm: string,
  args: string[],
  input?: Uint8Array,
): Promise<CliResult> {
  // node:child_process, not Bun.spawn: under ttyd's ConPTY on Windows the
  // Bun variant lost viewers that the child_process variant kept.
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: CliResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child: ChildProcess;
    try {
      child = spawnChild(wezterm, args, {
        stdio: [input ? "pipe" : "ignore", "pipe", "ignore"],
        windowsHide: true,
        // Windows: wezterm.exe gets no console of its own (no window flashes).
        detached: process.platform === "win32",
      });
    } catch {
      // wezterm missing or not executable: reported like a failed call.
      resolve({ code: null, stdout: "" });
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: null, stdout: "" });
    }, CLI_TIMEOUT_MS);
    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", () => finish({ code: null, stdout: "" }));
    child.on("close", (code) => finish({ code, stdout }));
    if (input && child.stdin) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(Buffer.from(input));
    }
  });
}

/** One snapshot of the pane, or null when the pane no longer exists. */
export async function readPane(
  opts: PaneTarget,
  historyLines: number,
): Promise<PaneSnapshot | null | "error"> {
  const [list, text] = await Promise.all([
    runCli(opts.wezterm, [
      "cli",
      "--no-auto-start",
      "list",
      "--format",
      "json",
    ]),
    runCli(opts.wezterm, [
      "cli",
      "--no-auto-start",
      "get-text",
      "--pane-id",
      String(opts.paneId),
      "--escapes",
      "--start-line",
      String(-historyLines),
    ]),
  ]);
  if (list.code !== 0) return "error";
  let panes: PaneListEntry[];
  try {
    panes = JSON.parse(list.stdout) as PaneListEntry[];
  } catch {
    return "error";
  }
  const pane = panes.find((p) => p.pane_id === opts.paneId);
  if (!pane) return null;
  if (text.code !== 0) return "error";
  return buildSnapshot(text.stdout, pane);
}

/** Type `data` into the pane. True when wezterm accepted it. */
export async function sendToPane(
  opts: PaneTarget,
  data: Uint8Array,
): Promise<boolean> {
  const result = await runCli(
    opts.wezterm,
    [
      "cli",
      "--no-auto-start",
      "send-text",
      "--pane-id",
      String(opts.paneId),
      "--no-paste",
    ],
    data,
  );
  return result.code === 0;
}
