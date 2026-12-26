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
  /**
   * Panes the server opened by itself when it started. wezterm-mux-server on
   * Windows always opens a cmd.exe pane in the "default" workspace; that pane
   * is part of the server, not a session, so it never keeps the server
   * running (BOFF-35909). Missing in records written before that fix.
   */
  startupPaneIds?: number[];
}

/** Runs a command and returns its stdout, or null when it failed. */
export type RunCommand = (cmd: string[]) => string | null;

const MUX_IMAGE = "wezterm-mux-server";

/** Process IDs of the current user's running wezterm-mux-server processes. */
export function listMuxServerPids(
  platform: NodeJS.Platform,
  run: RunCommand,
): number[] {
  if (platform === "win32") {
    // tasklist lists only processes the caller may see; for a standard user
    // that is their own session's processes.
    const out = run([
      "tasklist.exe",
      "/FI",
      `IMAGENAME eq ${MUX_IMAGE}.exe`,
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
 * Panes in the mux that belong to sessions or to the user: every pane but
 * the ones the server opened by itself at start. Null when the panes could
 * not be listed (BOFF-35909).
 */
export function panesBesidesStartup(
  paneIds: readonly number[] | null,
  record: MuxOwnerRecord | null,
  platform: NodeJS.Platform = process.platform,
): number | null {
  if (paneIds === null) return null;
  // Records written before BOFF-35909 have no list. On Windows the server's
  // own pane is always the first pane it opened, pane 0.
  const legacy = platform === "win32" ? [0] : [];
  const startup = new Set(record?.startupPaneIds ?? (record ? legacy : []));
  return paneIds.filter((id) => !startup.has(id)).length;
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
