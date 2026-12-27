/**
 * BOFF-36143: the state every agent profile of one OS account shares about
 * the wezterm-mux-server the plugin started (owner record and the markers of
 * running plugin instances).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  muxShareDir,
  muxUsers,
  nodeMuxShareFs,
  processAlive,
  sharedMuxStore,
  type MuxShareFs,
} from "../src/mux-share.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mux-share-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("muxShareDir", () => {
  const fixed = { home: () => "/home/dev", tmp: () => "C:\\Users\\dev\\Temp" };

  test("Windows: the per-user temporary folder", () => {
    expect(muxShareDir("win32", {}, fixed)).toBe(
      join("C:\\Users\\dev\\Temp", "vibe-wezterm-mux"),
    );
  });

  test("elsewhere: the account's state folder, never the shared /tmp", () => {
    expect(muxShareDir("linux", {}, fixed)).toBe(
      "/home/dev/.local/state/vibe-wezterm-mux",
    );
    expect(muxShareDir("darwin", { XDG_STATE_HOME: "/srv/state" }, fixed)).toBe(
      "/srv/state/vibe-wezterm-mux",
    );
    // A relative XDG_STATE_HOME is ignored, as the XDG spec says.
    expect(muxShareDir("linux", { XDG_STATE_HOME: "state" }, fixed)).toBe(
      "/home/dev/.local/state/vibe-wezterm-mux",
    );
  });
});

describe("sharedMuxStore", () => {
  test("writes and reads the owner record, private to the account", () => {
    const dir = join(tempDir(), "share");
    const store = sharedMuxStore(dir);
    expect(store.get()).toBeNull();
    store.set({ pid: 4140, startedAt: "2026-12-27T10:00:00.000Z" });
    expect(store.get()).toEqual({
      pid: 4140,
      startedAt: "2026-12-27T10:00:00.000Z",
    });
    store.set({ pid: 4140, startedAt: "t", releasedAt: "r" });
    expect(store.get()).toEqual({ pid: 4140, startedAt: "t", releasedAt: "r" });
    if (process.platform !== "win32") {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, "owner.json")).mode & 0o777).toBe(0o600);
    }
  });

  test("a damaged or foreign file reads as no record", () => {
    const dir = tempDir();
    const store = sharedMuxStore(dir);
    for (const body of [
      "not json",
      "[]",
      '{"pid":"4140","startedAt":"t"}',
      '{"pid":-1,"startedAt":"t"}',
      '{"pid":4140}',
      '{"pid":4140,"startedAt":"t","releasedAt":5}',
    ]) {
      writeFileSync(join(dir, "owner.json"), body);
      expect(store.get()).toBeNull();
    }
  });
});

/** In-memory file system with optional faults. */
function memoryFs(faults: { list?: string } = {}) {
  const files = new Map<string, string>();
  const fs: MuxShareFs = {
    mkdir: () => undefined,
    read: (path) => {
      const value = files.get(path);
      if (value === undefined) throw new Error("ENOENT");
      return value;
    },
    write: (path, data) => {
      files.set(path, data);
    },
    list: (path) => {
      if (faults.list) {
        const err = new Error(faults.list) as Error & { code: string };
        err.code = faults.list;
        throw err;
      }
      const prefix = `${path}/`;
      return [...files.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length));
    },
    remove: (path) => {
      files.delete(path);
    },
  };
  return { fs, files };
}

describe("muxUsers", () => {
  test("counts the other running instances and removes markers of ended ones", () => {
    const { fs, files } = memoryFs();
    const alive = new Set([100, 200]);
    const make = (pid: number, id: string) =>
      muxUsers({
        dir: "/s",
        pid,
        instanceId: id,
        isAlive: (p) => alive.has(p),
        fs,
      });
    const a = make(100, "aaaa");
    const b = make(200, "bbbb");
    const crashed = make(300, "cccc");
    a.register();
    b.register();
    crashed.register();
    files.set("/s/users/notes.txt", "");
    // Process 300 ended without a shutdown: its marker is pruned.
    expect(a.others()).toBe(1);
    expect(files.has("/s/users/300-cccc")).toBe(false);
    expect(files.has("/s/users/notes.txt")).toBe(true);
    b.unregister();
    expect(a.others()).toBe(0);
    expect(make(400, "dddd").others()).toBe(1);
  });

  test("a second plugin instance in the same process counts as another user", () => {
    const { fs } = memoryFs();
    const one = muxUsers({
      dir: "/s",
      pid: 1,
      instanceId: "x1",
      isAlive: () => true,
      fs,
    });
    const two = muxUsers({
      dir: "/s",
      pid: 1,
      instanceId: "x2",
      isAlive: () => true,
      fs,
    });
    one.register();
    two.register();
    expect(one.others()).toBe(1);
    expect(two.others()).toBe(1);
  });

  test("a process that cannot be checked counts as running", () => {
    const { fs } = memoryFs();
    muxUsers({
      dir: "/s",
      pid: 7,
      instanceId: "q",
      isAlive: () => null,
      fs,
    }).register();
    const me = muxUsers({
      dir: "/s",
      pid: 8,
      instanceId: "m",
      isAlive: () => null,
      fs,
    });
    expect(me.others()).toBe(1);
  });

  test("no folder means nobody registered; any other read error is doubt", () => {
    expect(
      muxUsers({
        dir: "/s",
        pid: 1,
        instanceId: "a",
        isAlive: () => true,
        fs: memoryFs({ list: "ENOENT" }).fs,
      }).others(),
    ).toBe(0);
    expect(
      muxUsers({
        dir: "/s",
        pid: 1,
        instanceId: "a",
        isAlive: () => true,
        fs: memoryFs({ list: "EACCES" }).fs,
      }).others(),
    ).toBeNull();
  });

  test("works on the real file system", () => {
    const dir = tempDir();
    const me = muxUsers({
      dir,
      pid: process.pid,
      instanceId: "self",
      isAlive: () => true,
      fs: nodeMuxShareFs,
    });
    expect(me.others()).toBe(0);
    me.register();
    const other = muxUsers({
      dir,
      pid: process.pid,
      instanceId: "other",
      isAlive: () => true,
    });
    expect(other.others()).toBe(1);
    me.unregister();
    me.unregister();
    expect(other.others()).toBe(0);
  });

  test("refuses a marker name that could leave the folder", () => {
    expect(() =>
      muxUsers({ dir: "/s", pid: 1, instanceId: "../x", isAlive: () => true }),
    ).toThrow();
  });
});

describe("processAlive", () => {
  test("Windows asks tasklist, never process.kill", () => {
    const seen: string[][] = [];
    const out = '"bun.exe","5120","Console","1","80,000 K"\r\n';
    expect(
      processAlive(5120, "win32", (cmd) => {
        seen.push(cmd);
        return out;
      }),
    ).toBe(true);
    expect(seen[0]).toContain("PID eq 5120");
    expect(
      processAlive(
        5120,
        "win32",
        () =>
          "INFO: No tasks are running which match the specified criteria.\r\n",
      ),
    ).toBe(false);
    // Another PID that merely contains the digits does not count.
    expect(processAlive(512, "win32", () => out)).toBe(false);
    expect(processAlive(5120, "win32", () => null)).toBeNull();
  });

  test("elsewhere signal 0 tells a running process from an ended one", async () => {
    if (process.platform === "win32") return;
    expect(processAlive(process.pid, "linux", () => null)).toBe(true);
    const child = Bun.spawn(["true"]);
    await child.exited;
    expect(processAlive(child.pid, "linux", () => null)).toBe(false);
  });
});
