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
  /**
   * The pane's terminal device (`/dev/pts/3`, `/dev/ttys004`), or null when
   * the server did not name one (Windows panes have none).
   */
  ttyName?: string | null;
}

/**
 * The command names (`ps -o comm=`) of the processes that run on the
 * terminal device `ttyName`, or null when that cannot be told. Used outside
 * Windows to see whether the server's startup pane runs anything besides
 * its own shell.
 */
export type TtyProcesses = (ttyName: string) => string[] | null;

/**
 * Interactive shells the startup pane may run. A login shell shows as
 * `-bash`; macOS ps may print a full path. The account's own `$SHELL` is
 * added by the caller.
 */
const KNOWN_SHELLS = new Set([
  "bash",
  "zsh",
  "fish",
  "sh",
  "dash",
  "ksh",
  "mksh",
  "tcsh",
  "csh",
  "nu",
  "elvish",
]);

/** The bare program name of a `ps -o comm=` entry. */
export function commandBaseName(comm: string): string {
  const trimmed = comm.trim().replace(/^-/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

/** Whether `comm` names an interactive shell (`extraShell`: `$SHELL`). */
export function isShellCommand(comm: string, extraShell?: string): boolean {
  const name = commandBaseName(comm);
  if (name === "") return false;
  if (KNOWN_SHELLS.has(name)) return true;
  return (
    extraShell !== undefined &&
    extraShell !== "" &&
    name === commandBaseName(extraShell)
  );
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
    const {
      pane_id: paneId,
      workspace,
      tty_name: ttyName,
    } = entry as {
      pane_id?: unknown;
      workspace?: unknown;
      tty_name?: unknown;
    };
    if (typeof paneId !== "number" || !Number.isInteger(paneId)) continue;
    panes.push({
      paneId,
      workspace: typeof workspace === "string" ? workspace : "",
      ttyName: typeof ttyName === "string" && ttyName !== "" ? ttyName : null,
    });
  }
  return panes;
}

/** Workspaces of VibeControls sessions are named `vibe-<id>`. */
const SESSION_WORKSPACE_PREFIX = "vibe-";

/**
 * Whether `pane` is the one wezterm-mux-server opens by itself when it starts
 * with an empty mux: pane 0 (pane IDs count up from 0 in each server) outside
 * any session workspace. On Windows that is a cmd.exe pane, elsewhere the
 * user's login shell in the `default` workspace; the server opens it on
 * every platform, with `--daemonize` too (BOFF-36143). It is recognised by
 * what it is, not by when it was seen, so a slow start or a session another
 * profile opened meanwhile cannot be mistaken for it (BOFF-35909). A pane in
 * a `vibe-*` workspace is always a session.
 */
export function isServerStartupPane(pane: MuxPane): boolean {
  return (
    pane.paneId === 0 && !pane.workspace.startsWith(SESSION_WORKSPACE_PREFIX)
  );
}

/** A terminal device name as the server reports it, and nothing else. */
const TTY_NAME = /^\/dev\/[A-Za-z0-9][A-Za-z0-9/._-]*$/;

/**
 * Whether `pane` is the server's startup pane and nobody uses it, so it need
 * not keep the server running.
 *
 * - Windows: the startup cmd.exe pane never keeps the server (BOFF-35909;
 *   people reach that server only through an attached client, which
 *   {@link muxUseCount} counts).
 * - Elsewhere (BOFF-36143): only while exactly one process runs on the
 *   pane's terminal device and that process is a shell. A program someone
 *   started there (an editor, a build, a `sleep`), also one that replaced
 *   the shell with `exec`, keeps the server. When the device or its
 *   processes cannot be told, the pane counts as used: in doubt the server
 *   stays.
 */
export function isIdleStartupPane(
  pane: MuxPane,
  platform: NodeJS.Platform = process.platform,
  ttyProcesses?: TtyProcesses,
  extraShell?: string,
): boolean {
  if (!isServerStartupPane(pane)) return false;
  if (platform === "win32") return true;
  const tty = pane.ttyName;
  if (!tty || !TTY_NAME.test(tty) || !ttyProcesses) return false;
  const processes = ttyProcesses(tty);
  return (
    processes !== null &&
    processes.length === 1 &&
    isShellCommand(processes[0] ?? "", extraShell)
  );
}

/**
 * Panes in the mux that belong to sessions or to the user: every pane but
 * an idle startup pane of the server (see {@link isIdleStartupPane}). Null
 * when the panes could not be listed.
 */
export function panesBesidesStartup(
  panes: readonly MuxPane[] | null,
  platform: NodeJS.Platform = process.platform,
  ttyProcesses?: TtyProcesses,
  extraShell?: string,
): number | null {
  if (panes === null) return null;
  return panes.filter(
    (pane) => !isIdleStartupPane(pane, platform, ttyProcesses, extraShell),
  ).length;
}

/**
 * The number of clients attached to the mux, from the JSON of
 * `wezterm cli list-clients --format json`: a WezTerm window that someone
 * connected (`wezterm connect unix`) or another program. The CLI call that
 * asks is not listed itself. Anything but an array gives null, so an
 * unreadable answer, or a WezTerm too old to list clients, keeps the server
 * (BOFF-36143).
 */
export function countMuxClients(raw: string | null): number | null {
  if (raw === null) return null;
  const text = raw.trim();
  if (text === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return Array.isArray(parsed) ? parsed.length : null;
}

/**
 * How many things still use the mux: the panes besides an idle startup pane
 * plus the attached clients. Null, which keeps the server, when either
 * could not be asked (BOFF-36143).
 */
export function muxUseCount(opts: {
  panes: readonly MuxPane[] | null;
  clients: number | null;
  platform?: NodeJS.Platform;
  ttyProcesses?: TtyProcesses;
  /** The account's `$SHELL`, accepted as a shell besides the known ones. */
  shell?: string;
}): number | null {
  const panes = panesBesidesStartup(
    opts.panes,
    opts.platform ?? process.platform,
    opts.ttyProcesses,
    opts.shell,
  );
  if (panes === null || opts.clients === null) return null;
  return panes + opts.clients;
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

/**
 * The owner record every agent profile of the OS account shares
 * (BOFF-36143). Each profile has its own plugin storage, so a record kept
 * only there left the server running when the profile that started it
 * stopped first: the last profile to stop knew nothing about it. The shared
 * record names the server the plugin started for the account; once that
 * server is stopped it stays with `releasedAt`, so a profile's own older
 * record of the same PID is known to be stale.
 */
export interface SharedMuxRecord extends MuxOwnerRecord {
  releasedAt?: string;
}

/** Where the shared owner record lives (see mux-share.ts). */
export interface SharedMuxStore {
  /** The record, or null when there is none or it cannot be read. */
  get(): SharedMuxRecord | null;
  set(record: SharedMuxRecord): void;
}

/** Slack for clock steps when a record is compared with the boot time. */
const BOOT_SLACK_MS = 60_000;

function startedSinceBoot(
  record: MuxOwnerRecord,
  bootTimeMs: number | undefined,
): boolean {
  if (bootTimeMs === undefined) return true;
  const started = Date.parse(record.startedAt);
  // A record without a readable time cannot be placed: keep the old rule.
  if (Number.isNaN(started)) return true;
  return started >= bootTimeMs - BOOT_SLACK_MS;
}

/**
 * Which server, if any, this plugin may treat as the one it started.
 *
 * - With a shared record: only the server it names, while that record is
 *   not released and the server runs. A profile's own record counts only
 *   when it names the same PID; any other own record is stale (the server
 *   was stopped by another profile, or replaced).
 * - Without a shared record (records written before BOFF-36143): the
 *   profile's own record, as before.
 *
 * A record written before the machine last started names a PID of an
 * earlier boot and never counts: that PID may now be anyone's server.
 */
export function pickOwnerRecord(opts: {
  stored: MuxOwnerRecord | null;
  shared: SharedMuxRecord | null;
  livePids: readonly number[];
  bootTimeMs?: number;
}): MuxOwnerRecord | null {
  const usable = (record: MuxOwnerRecord | null): MuxOwnerRecord | null =>
    record &&
    opts.livePids.includes(record.pid) &&
    startedSinceBoot(record, opts.bootTimeMs)
      ? record
      : null;
  if (opts.shared) {
    if (opts.shared.releasedAt) return null;
    const shared = usable(opts.shared);
    return shared ? { pid: shared.pid, startedAt: shared.startedAt } : null;
  }
  return usable(opts.stored);
}

export interface ReleaseOwnedMuxDeps {
  store: MuxOwnerStore | null;
  /** The account-wide owner record; null before init or in old tests. */
  shared?: SharedMuxStore | null;
  /** Running wezterm-mux-server PIDs right now. */
  livePids: () => readonly number[];
  /**
   * How many OTHER agent profiles of this account run the plugin now, or
   * null when that cannot be told. Any other profile, or doubt, keeps the
   * server: it may open a session in it at any moment (BOFF-36143).
   */
  otherUsers?: () => number | null;
  /**
   * What still uses the mux besides the server's own idle startup pane
   * (session panes, the user's panes, attached clients), or null when the
   * mux could not be asked. Null keeps the server: a failed listing must
   * never end the user's panes.
   */
  panesLeft: (record: MuxOwnerRecord) => number | null;
  kill: (pid: number) => boolean;
  /** When the machine started, in ms since the epoch. */
  bootTimeMs?: number;
  now?: () => string;
  /** Told why a server this plugin started was kept, for the agent log. */
  onKeep?: (reason: string) => void;
}

/**
 * Agent shutdown (`vibe uninstall --keep-data`, `vibe stop`, `vibe kill`,
 * `vibe nuke`): stop the server this plugin started for the account when
 * nothing uses it any more and no other agent profile of the account runs
 * the plugin, and forget the record once that server is gone. The record is
 * kept while the server still runs, so a later teardown can still stop it.
 * Returns what was stopped, or null (BOFF-33848, BOFF-36143).
 */
export async function releaseOwnedMuxServer(
  deps: ReleaseOwnedMuxDeps,
): Promise<string | null> {
  const stored = (await deps.store?.get()) ?? null;
  const shared = deps.shared?.get() ?? null;
  if (!stored && !shared) return null;
  const livePids = deps.livePids();
  const record = pickOwnerRecord({
    stored,
    shared,
    livePids,
    bootTimeMs: deps.bootTimeMs,
  });
  const now = deps.now ?? (() => new Date().toISOString());
  // Mark the shared record of server `pid` as released. The file is read
  // again first: another profile may have started a new server and written
  // its record meanwhile, and that record must never be overwritten.
  const markReleased = (pid: number): void => {
    const current = deps.shared?.get() ?? null;
    if (current && current.pid === pid && !current.releasedAt) {
      deps.shared?.set({ ...current, releasedAt: now() });
    }
  };
  // Forget what no longer names a running server of ours.
  if (shared && !shared.releasedAt && shared.pid !== record?.pid) {
    markReleased(shared.pid);
  }
  if (stored && stored.pid !== record?.pid) await deps.store?.delete();
  if (!record) return null;

  const others = deps.otherUsers ? deps.otherUsers() : 0;
  if (others === null || others > 0) {
    deps.onKeep?.(
      others === null
        ? "could not tell whether other agent profiles use it"
        : `${others} other agent profile(s) use it`,
    );
    return null;
  }
  const panesLeft = deps.panesLeft(record);
  if (panesLeft === null) {
    deps.onKeep?.("could not tell what uses it");
    return null;
  }
  const stopped = stopOwnedMuxServer({
    record,
    livePids,
    panesLeft,
    kill: deps.kill,
  });
  if (!stopped) {
    if (panesLeft > 0) {
      deps.onKeep?.(`${panesLeft} pane(s) or client(s) still use it`);
    }
    return null;
  }
  // Shared record first, before anything that waits, so a profile that
  // starts a new server right after the kill keeps its new record.
  markReleased(record.pid);
  await deps.store?.delete();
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
