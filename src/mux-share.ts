/**
 * State that every agent profile of one OS account shares about the
 * wezterm-mux-server the plugin started for that account (BOFF-36143).
 *
 * All agent profiles of an account talk to the account's one mux socket, but
 * each profile has its own plugin storage. With the owner record only in that
 * storage, the server stayed when the profile that started it stopped first
 * (another profile still had a session) and the other profile stopped last:
 * the last one did not know the server was the plugin's. Two things fix that:
 *
 * - the owner record is also written to an account-wide file, so whichever
 *   profile stops last can stop the server;
 * - every running plugin instance leaves a marker named after its process,
 *   so a profile that stops never ends the server while another profile of
 *   the account still runs (it could open a session at any moment).
 *
 * The files live in a directory only the account can use: the per-user
 * temporary folder on Windows, and a 0700 directory under the home folder
 * elsewhere (the Linux temporary folder is shared by every account). Any
 * failure to read them counts as doubt, and doubt keeps the server.
 */
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import type { SharedMuxRecord, SharedMuxStore } from "./mux-owner.js";

const OWNER_FILE = "owner.json";
const USERS_DIR = "users";

/** The account's directory for the shared state. */
export function muxShareDir(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
  dirs: { home: () => string; tmp: () => string } = {
    home: homedir,
    tmp: tmpdir,
  },
): string {
  if (platform === "win32") return join(dirs.tmp(), "vibe-wezterm-mux");
  const state = env.XDG_STATE_HOME;
  const base =
    state && isAbsolute(state) ? state : join(dirs.home(), ".local", "state");
  return join(base, "vibe-wezterm-mux");
}

/** File operations the shared state uses (replaceable in tests). */
export interface MuxShareFs {
  mkdir: (path: string) => void;
  read: (path: string) => string;
  /** Write the whole file at once (no reader sees half a record). */
  write: (path: string, data: string) => void;
  list: (path: string) => string[];
  remove: (path: string) => void;
}

export const nodeMuxShareFs: MuxShareFs = {
  mkdir: (path) => {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(path, 0o700);
  },
  read: (path) => readFileSync(path, "utf8"),
  write: (path, data) => {
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, data, { mode: 0o600 });
    renameSync(temp, path);
  },
  list: (path) => readdirSync(path),
  remove: (path) => rmSync(path, { force: true }),
};

function isRecord(value: unknown): value is SharedMuxRecord {
  if (!value || typeof value !== "object") return false;
  const { pid, startedAt, releasedAt } = value as Record<string, unknown>;
  return (
    typeof pid === "number" &&
    Number.isInteger(pid) &&
    pid > 0 &&
    typeof startedAt === "string" &&
    (releasedAt === undefined || typeof releasedAt === "string")
  );
}

/** The account-wide owner record, kept in `owner.json`. */
export function sharedMuxStore(
  dir: string,
  fs: MuxShareFs = nodeMuxShareFs,
): SharedMuxStore {
  const path = join(dir, OWNER_FILE);
  return {
    get() {
      try {
        const parsed: unknown = JSON.parse(fs.read(path));
        return isRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    },
    set(record) {
      fs.mkdir(dir);
      fs.write(path, JSON.stringify(record));
    },
  };
}

/** Whether process `pid` runs; null when that cannot be told. */
export type IsAlive = (pid: number) => boolean | null;

/** Markers are `<pid>-<instance id>`; nothing else in the folder counts. */
const MARKER = /^(\d+)-([A-Za-z0-9]{1,64})$/;

/** The markers of the plugin instances that run for this account. */
export interface MuxUsers {
  /** Leave this instance's marker. */
  register(): void;
  /** Remove this instance's marker. */
  unregister(): void;
  /**
   * How many other instances run, or null when that cannot be told. Markers
   * of processes that no longer run are removed on the way.
   */
  others(): number | null;
}

export function muxUsers(opts: {
  dir: string;
  pid: number;
  instanceId: string;
  isAlive: IsAlive;
  fs?: MuxShareFs;
}): MuxUsers {
  const fs = opts.fs ?? nodeMuxShareFs;
  const usersDir = join(opts.dir, USERS_DIR);
  const self = `${opts.pid}-${opts.instanceId}`;
  if (!MARKER.test(self)) {
    throw new Error(
      "mux user marker needs a numeric pid and an alphanumeric id",
    );
  }
  return {
    register() {
      fs.mkdir(usersDir);
      fs.write(join(usersDir, self), "");
    },
    unregister() {
      try {
        fs.remove(join(usersDir, self));
      } catch {
        /* already gone */
      }
    },
    others() {
      let names: string[];
      try {
        names = fs.list(usersDir);
      } catch (err) {
        // No folder yet: no instance ever registered.
        return (err as { code?: string }).code === "ENOENT" ? 0 : null;
      }
      let count = 0;
      for (const name of names) {
        if (name === self) continue;
        const match = MARKER.exec(name);
        if (!match) continue;
        const alive = opts.isAlive(Number(match[1]));
        if (alive === false) {
          try {
            fs.remove(join(usersDir, name));
          } catch {
            /* another profile removed it */
          }
          continue;
        }
        // Running, or cannot be told: another profile may use the server.
        count++;
      }
      return count;
    },
  };
}

/**
 * Whether `pid` runs. Outside Windows signal 0 asks without sending
 * anything (EPERM: it runs as another account). On Windows tasklist is
 * asked instead of `process.kill`, which ends processes there.
 */
export function processAlive(
  pid: number,
  platform: NodeJS.Platform,
  run: (cmd: string[]) => string | null,
): boolean | null {
  if (platform === "win32") {
    const out = run([
      "tasklist.exe",
      "/FI",
      `PID eq ${pid}`,
      "/FO",
      "CSV",
      "/NH",
    ]);
    if (out === null) return null;
    for (const line of out.split(/\r?\n/)) {
      const cols = line.match(/"([^"]*)"/g)?.map((c) => c.slice(1, -1));
      if (cols && cols[1] === String(pid)) return true;
    }
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return null;
  }
}
