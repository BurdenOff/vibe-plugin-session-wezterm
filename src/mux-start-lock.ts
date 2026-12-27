/**
 * One wezterm-mux-server start at a time per OS account (BOFF-35909).
 *
 * Every agent profile of an account runs its own WezTerm session plugin, and
 * they all share that account's one mux socket. Two profiles that come up
 * together both saw no server and both started one: one server took the
 * socket, the other kept running with nothing but its own cmd.exe window, and
 * no teardown could ever stop it, because the panes it saw through the socket
 * belonged to the other server. A start now happens only under a lock
 * directory in the account's temporary folder, and whoever gets the lock
 * asks again whether a server answers before it starts one.
 */
import { mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** File system and clock operations the lock uses (replaceable in tests). */
export interface MuxStartLockDeps {
  /** Create the directory; throws when it already exists. */
  mkdir: (path: string) => void;
  remove: (path: string) => void;
  /** Modification time of the path in ms, or null when it does not exist. */
  mtimeMs: (path: string) => number | null;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export interface MuxStartLockOptions {
  /** How long to wait for another start before going on without the lock. */
  waitMs?: number;
  /** A lock older than this is left over from a crashed agent and is removed. */
  staleMs?: number;
  /** Pause between attempts. */
  pollMs?: number;
}

const defaultDeps: MuxStartLockDeps = {
  mkdir: (path) => mkdirSync(path),
  remove: (path) => rmSync(path, { recursive: true, force: true }),
  mtimeMs: (path) => {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return null;
    }
  },
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * The lock directory of this OS account. The temporary folder is per user on
 * Windows and macOS; on Linux it is shared, so the user ID is part of the name.
 */
export function muxStartLockPath(
  dir: string = tmpdir(),
  uid: number | null = typeof process.getuid === "function"
    ? process.getuid()
    : null,
): string {
  return join(
    dir,
    uid === null
      ? "vibe-wezterm-mux-start.lock"
      : `vibe-wezterm-mux-start-${uid}.lock`,
  );
}

/**
 * Run `fn` while holding the start lock. When another profile holds it for
 * longer than `waitMs`, `fn` runs anyway (it asks for a running server first,
 * so the worst case is the old behaviour). The lock is always released.
 * Returns what `fn` returns and whether the lock was held.
 */
export async function withMuxStartLock<T>(
  fn: () => Promise<T>,
  opts: MuxStartLockOptions & { path?: string } = {},
  deps: MuxStartLockDeps = defaultDeps,
): Promise<{ value: T; locked: boolean }> {
  const path = opts.path ?? muxStartLockPath();
  const waitMs = opts.waitMs ?? 20_000;
  const staleMs = opts.staleMs ?? 60_000;
  const pollMs = opts.pollMs ?? 250;
  const deadline = deps.now() + waitMs;
  let locked = false;
  for (;;) {
    try {
      deps.mkdir(path);
      locked = true;
      break;
    } catch {
      const mtime = deps.mtimeMs(path);
      if (mtime !== null && deps.now() - mtime > staleMs) {
        deps.remove(path);
        continue;
      }
      // Held by another start, or the folder cannot be written (then the
      // wait ends at the deadline and the start goes on without the lock).
      if (deps.now() >= deadline) break;
      await deps.sleep(pollMs);
    }
  }
  try {
    return { value: await fn(), locked };
  } finally {
    if (locked) deps.remove(path);
  }
}
