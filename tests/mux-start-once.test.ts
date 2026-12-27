/**
 * BOFF-35909: two agent profiles of one account that come up together start
 * one wezterm-mux-server between them, and no `wezterm cli` call starts one
 * by itself (a server started that way was never recorded, so no teardown
 * stopped it).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WeztermSessionProvider } from "../src/index.js";

/** The private start path under test. */
type MuxStarter = { ensureMuxServer(): Promise<void> };

describe("mux server start across agent profiles", () => {
  const originalSpawnSync = Bun.spawnSync;
  const originalTmp = process.env.TMPDIR;
  const originalPath = process.env.PATH;
  let tmp = "";
  let commands: string[][] = [];
  let starts = 0;
  let readyAt = Number.POSITIVE_INFINITY;

  beforeEach(() => {
    if (process.platform === "win32") return;
    tmp = mkdtempSync(join(tmpdir(), "wez-once-"));
    process.env.TMPDIR = tmp;
    // A resolvable wezterm-mux-server; it never runs, spawnSync is replaced.
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "wezterm-mux-server"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "wezterm-mux-server"), 0o755);
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    commands = [];
    starts = 0;
    readyAt = Number.POSITIVE_INFINITY;
    Bun.spawnSync = ((cmd: string[]) => {
      commands.push(cmd);
      const ok = (out = "") =>
        ({
          exitCode: 0,
          stdout: Buffer.from(out),
          stderr: Buffer.from(""),
        }) as ReturnType<typeof Bun.spawnSync>;
      const fail = () =>
        ({
          exitCode: 1,
          stdout: Buffer.from(""),
          stderr: Buffer.from("failed to connect"),
        }) as ReturnType<typeof Bun.spawnSync>;
      if (cmd.includes("--daemonize")) {
        starts++;
        // The new server answers a little later, like a real one.
        readyAt = Date.now() + 300;
        return ok();
      }
      if (cmd.includes("cli") && cmd.includes("list")) {
        return Date.now() >= readyAt ? ok("[]") : fail();
      }
      return fail();
    }) as typeof Bun.spawnSync;
  });

  afterEach(() => {
    if (process.platform === "win32") return;
    Bun.spawnSync = originalSpawnSync;
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
    process.env.PATH = originalPath;
    rmSync(tmp, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")(
    "two profiles starting together start one server",
    async () => {
      const a = new WeztermSessionProvider() as unknown as MuxStarter;
      const b = new WeztermSessionProvider() as unknown as MuxStarter;
      await Promise.all([a.ensureMuxServer(), b.ensureMuxServer()]);
      expect(starts).toBe(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "every wezterm cli call says --no-auto-start",
    async () => {
      const a = new WeztermSessionProvider() as unknown as MuxStarter;
      await a.ensureMuxServer();
      const cli = commands.filter((cmd) => cmd.includes("cli"));
      expect(cli.length).toBeGreaterThan(0);
      for (const cmd of cli) {
        expect(cmd[cmd.indexOf("cli") + 1]).toBe("--no-auto-start");
      }
    },
  );
});
