/**
 * create() starts the wezterm-mux-server again when it is gone, before any
 * secret is written to disk, and falls back to a terminal-only session when
 * the server cannot start (BOFF-35909).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WeztermSessionProvider } from "../src/index.js";

function providerWithMemoryStore() {
  const persisted = new Map<string, string>();
  const provider = new WeztermSessionProvider();
  const internal = provider as unknown as {
    sessionsStore: {
      get: () => Promise<unknown[]>;
      set: (v: unknown[]) => Promise<void>;
    };
    sessionEnvs: Map<string, Record<string, string>>;
  };
  internal.sessionsStore = {
    async get() {
      const raw = persisted.get("sessions");
      return raw ? (JSON.parse(raw) as unknown[]) : [];
    },
    async set(v: unknown[]) {
      persisted.set("sessions", JSON.stringify(v));
    },
  };
  return { provider, internal };
}

describe("create() when the wezterm-mux-server cannot be started", () => {
  const originalSpawnSync = Bun.spawnSync;
  const originalTmp = process.env.TMPDIR;
  let tmp = "";
  let commands: string[][] = [];

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "wez-nomux-"));
    process.env.TMPDIR = tmp;
    commands = [];
    // Every wezterm command fails: no server answers and none can start.
    Bun.spawnSync = ((cmd: string[]) => {
      commands.push(cmd);
      return {
        exitCode: 1,
        stdout: Buffer.from(""),
        stderr: Buffer.from("failed to connect"),
      } as ReturnType<typeof Bun.spawnSync>;
    }) as typeof Bun.spawnSync;
  });

  afterEach(() => {
    Bun.spawnSync = originalSpawnSync;
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
    rmSync(tmp, { recursive: true, force: true });
  });

  it("creates a terminal-only session instead of failing", async () => {
    const { provider } = providerWithMemoryStore();
    const info = await provider.create({ id: "nomux001", name: "no mux" });
    expect(info.status).toBe("active");
    expect(info.metadata?.terminalOnly).toBe(true);
    expect(String(info.metadata?.weztermCreateError)).toMatch(
      /wezterm-mux-server is not running/,
    );
    expect(commands.some((cmd) => cmd.includes("spawn"))).toBe(false);
  });

  it("writes no environment file to disk", async () => {
    const { provider, internal } = providerWithMemoryStore();
    const info = await provider.create({
      id: "nomux002",
      name: "no mux env",
      shell: "/bin/sh",
      environment: { API_TOKEN: ["not", "written"].join("-") },
    });
    expect(info.metadata?.terminalOnly).toBe(true);
    expect(readdirSync(tmp)).toEqual([]);
    // The env stays only in memory, for the session that does exist.
    expect(internal.sessionEnvs.has("nomux002")).toBe(true);
  });
});
