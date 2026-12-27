/**
 * BOFF-35909: `wezterm cli` calls never start a mux server by themselves, and
 * agent profiles of one account start the mux one at a time.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { weztermCliArgs } from "../src/mux-owner.js";
import { muxStartLockPath, withMuxStartLock } from "../src/mux-start-lock.js";

describe("weztermCliArgs", () => {
  it("puts --no-auto-start right after cli", () => {
    expect(weztermCliArgs(["list", "--format", "json"])).toEqual([
      "cli",
      "--no-auto-start",
      "list",
      "--format",
      "json",
    ]);
  });
});

describe("muxStartLockPath", () => {
  it("names the Linux user so accounts sharing /tmp do not share a lock", () => {
    expect(muxStartLockPath("/tmp", 1001)).toBe(
      join("/tmp", "vibe-wezterm-mux-start-1001.lock"),
    );
  });

  it("uses one name where the temporary folder is per user (Windows)", () => {
    expect(muxStartLockPath("C:\\Temp", null)).toBe(
      join("C:\\Temp", "vibe-wezterm-mux-start.lock"),
    );
  });
});

describe("withMuxStartLock", () => {
  let dir = "";
  let path = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wez-lock-"));
    path = join(dir, "start.lock");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs two starts one after the other, never together", async () => {
    const events: string[] = [];
    const start = (name: string) =>
      withMuxStartLock(
        async () => {
          events.push(`${name}:in`);
          await Bun.sleep(60);
          events.push(`${name}:out`);
          return name;
        },
        { path, pollMs: 10 },
      );
    const [a, b] = await Promise.all([start("a"), start("b")]);
    expect(a).toEqual({ value: "a", locked: true });
    expect(b).toEqual({ value: "b", locked: true });
    expect(events).toEqual(["a:in", "a:out", "b:in", "b:out"]);
    expect(existsSync(path)).toBe(false);
  });

  it("releases the lock when the start fails", async () => {
    await expect(
      withMuxStartLock(
        async () => {
          throw new Error("no server");
        },
        { path },
      ),
    ).rejects.toThrow("no server");
    expect(existsSync(path)).toBe(false);
  });

  it("removes a lock left by a crashed agent", async () => {
    mkdirSync(path);
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(path, old, old);
    const result = await withMuxStartLock(async () => "ran", {
      path,
      staleMs: 60_000,
    });
    expect(result).toEqual({ value: "ran", locked: true });
    expect(existsSync(path)).toBe(false);
  });

  it("goes on without the lock after the wait, and leaves the other holder's lock", async () => {
    mkdirSync(path);
    const result = await withMuxStartLock(async () => "ran", {
      path,
      waitMs: 50,
      pollMs: 10,
    });
    expect(result).toEqual({ value: "ran", locked: false });
    expect(existsSync(path)).toBe(true);
  });

  it("ends the wait when the folder cannot be written at all", async () => {
    let now = 0;
    let tries = 0;
    const result = await withMuxStartLock(
      async () => "ran",
      { path, waitMs: 1_000, pollMs: 100 },
      {
        mkdir: () => {
          tries++;
          throw new Error("EACCES");
        },
        remove: () => {},
        mtimeMs: () => null,
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    );
    expect(result).toEqual({ value: "ran", locked: false });
    expect(tries).toBe(11);
  });
});
