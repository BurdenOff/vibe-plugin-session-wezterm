/**
 * Which wezterm-mux-server this plugin started, so that a full teardown
 * (`vibe uninstall`, `vibe nuke`) stops that server and nothing else
 * (BOFF-33848).
 *
 * wezterm-mux-server is a per-user OS process the user may also run for
 * their own WezTerm. The plugin starts one only when none answers; it
 * records the PID of the server it started, and on teardown stops it only
 * when that PID is still a wezterm-mux-server and no panes are left in it.
 */

/** The record kept in the plugin's storage namespace. */
export interface MuxOwnerRecord {
  pid: number;
  startedAt: string;
}

/** One pane of the mux, as `wezterm cli list --format json` reports it. */
export interface MuxPane {
  paneId: number;
  workspace: string;
}

/** Runs a command and returns its stdout, or null when it failed. */
export type RunCommand = (cmd: string[]) => string | null;

const MUX_IMAGE = "wezterm-mux-server";

/**
 * The Windows account this process runs as, in the `DOMAIN\user` form that
 * tasklist's USERNAME filter takes, or null when it cannot be told.
 */
export function currentWindowsAccount(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const user = env.USERNAME?.trim();
  if (!user) return null;
  const domain = env.USERDOMAIN?.trim();
  return domain ? `${domain}\\${user}` : user;
}

/**
 * Process IDs of the current user's running wezterm-mux-server processes.
 *
 * Only this account's servers are listed: an elevated agent sees every
 * account's processes, and a PID recorded before a reboot can belong to
 * another account's server by then, so an unfiltered list could make a
 * teardown end someone else's server (BOFF-35909). When the account cannot
 * be told on Windows, nothing is listed, so nothing is stopped.
 */
export function listMuxServerPids(
  platform: NodeJS.Platform,
  run: RunCommand,
  windowsAccount: string | null = platform === "win32"
    ? currentWindowsAccount()
    : null,
): number[] {
  if (platform === "win32") {
    if (!windowsAccount) return [];
    const out = run([
      "tasklist.exe",
      "/FI",
      `IMAGENAME eq ${MUX_IMAGE}.exe`,
      "/FI",
      `USERNAME eq ${windowsAccount}`,
      "/FO",
      "CSV",
      "/NH",
    ]);
    if (!out) return [];
    const pids: number[] = [];
    for (const line of out.split(/\r?\n/)) {
      // "wezterm-mux-server.exe","1234","Console","1","12,345 K"
      const cols = line.match(/"([^"]*)"/g)?.map((c) => c.slice(1, -1));
      if (!cols || cols.length < 2) continue;
      if (cols[0]?.toLowerCase() !== `${MUX_IMAGE}.exe`) continue;
      const pid = Number.parseInt(cols[1] ?? "", 10);
      if (Number.isInteger(pid) && pid > 0) pids.push(pid);
    }
    return pids;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const out = run([
    "pgrep",
    ...(uid !== null ? ["-u", String(uid)] : []),
    "-x",
    // pgrep matches the 15-character kernel comm name on Linux.
    platform === "linux" ? MUX_IMAGE.slice(0, 15) : MUX_IMAGE,
  ]);
  if (!out) return [];
  return out
    .split(/\s+/)
    .map((s) => Number.parseInt(s, 10))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

/**
 * The PID of the server this plugin just started: the one wezterm-mux-server
 * that runs now and did not run before. Null when that is not certain.
 */
export function pickStartedMuxPid(
  before: readonly number[],
  after: readonly number[],
): number | null {
  const fresh = after.filter((pid) => !before.includes(pid));
  return fresh.length === 1 ? (fresh[0] ?? null) : null;
}

/**
 * The PID of the server this plugin started. On Windows the plugin starts
 * wezterm-mux-server itself (no --daemonize fork), so the PID of the spawned
 * process is the server; the tasklist difference is only a fallback there,
 * because tasklist also shows other accounts' servers that may start at the
 * same moment (BOFF-35909).
 */
export function ownedMuxPid(opts: {
  platform: NodeJS.Platform;
  spawnedPid: number | undefined;
  before: readonly number[];
  after: readonly number[];
}): number | null {
  if (
    opts.platform === "win32" &&
    opts.spawnedPid !== undefined &&
    opts.after.includes(opts.spawnedPid)
  ) {
    return opts.spawnedPid;
  }
  return pickStartedMuxPid(opts.before, opts.after);
}

/**
 * The panes in the JSON of `wezterm cli list --format json`. Entries without
 * a numeric pane ID are skipped; anything but an array gives null, so a
 * caller never mistakes an unreadable answer for "no panes".
 */
export function parseMuxPanes(raw: string): MuxPane[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const panes: MuxPane[] = [];
  for (const entry of parsed as unknown[]) {
    if (!entry || typeof entry !== "object") continue;
    const { pane_id: paneId, workspace } = entry as {
      pane_id?: unknown;
      workspace?: unknown;
    };
    if (typeof paneId !== "number" || !Number.isInteger(paneId)) continue;
    panes.push({
      paneId,
      workspace: typeof workspace === "string" ? workspace : "",
    });
  }
  return panes;
}

/** Workspaces of VibeControls sessions are named `vibe-<id>`. */
const SESSION_WORKSPACE_PREFIX = "vibe-";

/**
 * Whether `pane` is the one wezterm-mux-server opens by itself when it starts
 * with an empty mux. On Windows that is always a cmd.exe pane with ID 0 (pane
 * IDs count up from 0 in each server) outside any session workspace. It is
 * recognised by what it is, not by when it was seen, so a slow start or a
 * session another profile opened meanwhile cannot be mistaken for it
 * (BOFF-35909). A pane in a `vibe-*` workspace is always a session.
 */
export function isServerStartupPane(
  pane: MuxPane,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    platform === "win32" &&
    pane.paneId === 0 &&
    !pane.workspace.startsWith(SESSION_WORKSPACE_PREFIX)
  );
}

/**
 * Panes in the mux that belong to sessions or to the user: every pane but
 * the server's own startup pane. Null when the panes could not be listed.
 */
export function panesBesidesStartup(
  panes: readonly MuxPane[] | null,
  platform: NodeJS.Platform = process.platform,
): number | null {
  if (panes === null) return null;
  return panes.filter((pane) => !isServerStartupPane(pane, platform)).length;
}

/**
 * After this plugin started wezterm-mux-server on Windows: wait until the
 * server has opened its startup pane, so that pane gets ID 0 and the first
 * session never races it. The server answers the CLI before it opens that
 * pane. Returns whether the pane was seen; a server that opens none (a user
 * `mux-startup` handler) just costs the wait.
 */
export async function waitForStartupPane(deps: {
  listPanes: () => readonly MuxPane[] | null;
  sleep: (ms: number) => Promise<void>;
  timeoutMs?: number;
  stepMs?: number;
}): Promise<boolean> {
  const step = deps.stepMs ?? 200;
  const rounds = Math.max(1, Math.ceil((deps.timeoutMs ?? 5000) / step));
  for (let i = 0; i < rounds; i++) {
    const panes = deps.listPanes();
    if (panes && panes.length > 0) return true;
    await deps.sleep(step);
  }
  return false;
}

export interface StopOwnedMuxDeps {
  record: MuxOwnerRecord | null;
  /** Running wezterm-mux-server PIDs right now. */
  livePids: readonly number[];
  /** Panes still open in the mux after the plugin closed its own. */
  panesLeft: number;
  /** Ends the process; returns whether it is gone. */
  kill: (pid: number) => boolean;
}

/**
 * Stop the wezterm-mux-server this plugin started, if it still runs and
 * serves no other panes. Returns what was stopped, for the teardown report,
 * or null.
 */
export function stopOwnedMuxServer(deps: StopOwnedMuxDeps): string | null {
  const { record } = deps;
  if (!record) return null;
  // The PID is gone or now belongs to another program: nothing of ours.
  if (!deps.livePids.includes(record.pid)) return null;
  // Panes the user opened in the same server are theirs: keep it.
  if (deps.panesLeft > 0) return null;
  return deps.kill(record.pid) ? `${MUX_IMAGE} (PID ${record.pid})` : null;
}

/** The slice of the plugin's storage that holds the owner record. */
export interface MuxOwnerStore {
  get(): Promise<MuxOwnerRecord | null>;
  delete(): Promise<boolean>;
}

export interface ReleaseOwnedMuxDeps {
  store: MuxOwnerStore | null;
  /** Running wezterm-mux-server PIDs right now. */
  livePids: () => readonly number[];
  /**
   * Panes still open in the mux besides the server's own startup panes of
   * `record`, or null when the mux could not be asked. Null keeps the
   * server: a failed listing must never end the user's panes.
   */
  panesLeft: (record: MuxOwnerRecord) => number | null;
  kill: (pid: number) => boolean;
}

/**
 * Agent shutdown (`vibe uninstall --keep-data`, `vibe stop`, `vibe kill`):
 * stop the server this plugin started when no panes are left in it, and
 * forget the record once that server is gone. The record is kept while the
 * server still runs, so a later teardown can still stop it. Returns what was
 * stopped, or null (BOFF-33848).
 */
export async function releaseOwnedMuxServer(
  deps: ReleaseOwnedMuxDeps,
): Promise<string | null> {
  const record = (await deps.store?.get()) ?? null;
  if (!record) return null;
  const livePids = deps.livePids();
  if (!livePids.includes(record.pid)) {
    await deps.store?.delete();
    return null;
  }
  const panesLeft = deps.panesLeft(record);
  if (panesLeft === null) return null;
  const stopped = stopOwnedMuxServer({
    record,
    livePids,
    panesLeft,
    kill: deps.kill,
  });
  if (stopped) await deps.store?.delete();
  return stopped;
}

/**
 * The arguments of a `wezterm cli` call that never starts a server. Without
 * `--no-auto-start`, `wezterm cli list` starts a wezterm-mux-server by itself
 * when none runs; the plugin then took that server for one the user had
 * started, never recorded it as its own, and `vibe stop` and `vibe uninstall`
 * left it running with its cmd.exe window. Two agent profiles that came up
 * together also started two servers that way (BOFF-35909). Options of
 * `wezterm` itself (`--config`) go before the result.
 */
export function weztermCliArgs(args: readonly string[]): string[] {
  return ["cli", "--no-auto-start", ...args];
}
