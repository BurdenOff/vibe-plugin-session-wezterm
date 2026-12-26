import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  WeztermSessionProvider,
  paneAttachCommand,
  paneSizeConfigArgs,
  webTerminalMode,
} from "../src/index.js";

interface SpawnSyncCall {
  cmd: string[];
  stdin?: string;
}

/** A provider with in-memory storage and a scripted `wezterm`. */
function setupProvider() {
  const persisted = new Map<string, string>();
  const provider = new WeztermSessionProvider();
  const internal = provider as unknown as {
    sessionsStore: {
      get: () => Promise<unknown[]>;
      set: (v: unknown[]) => Promise<void>;
    };
    terminalsStore: {
      get: () => Promise<unknown[]>;
      set: (v: unknown[]) => Promise<void>;
    };
    ttydPids: Map<string, number>;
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
  internal.terminalsStore = {
    async get() {
      return [];
    },
    async set() {},
  };
  return { provider, internal };
}

describe("BOFF-33846: web terminal mode and attach command", () => {
  it("mirrors the pane by default and keeps the old shell mode on request", () => {
    expect(webTerminalMode({})).toBe("pane");
    expect(webTerminalMode({ VIBE_WEZTERM_WEB_TERMINAL: "pane" })).toBe("pane");
    expect(webTerminalMode({ VIBE_WEZTERM_WEB_TERMINAL: " Shell " })).toBe(
      "shell",
    );
    expect(webTerminalMode({ VIBE_WEZTERM_WEB_TERMINAL: "other" })).toBe(
      "pane",
    );
  });

  it("runs the attach bridge with Bun for the session's pane", () => {
    const cmd = paneAttachCommand(42);
    expect(cmd).not.toBeNull();
    const [bun, script, ...rest] = cmd ?? [];
    expect(bun).toMatch(/bun(\.exe)?$/i);
    expect(script).toMatch(/attach\.(js|ts)$/);
    expect(rest.slice(0, 3)).toEqual(["--pane", "42", "--wezterm"]);
    expect(rest[3]).toMatch(/wezterm/);
  });

  it("sizes new panes, clamped to sane limits", () => {
    expect(paneSizeConfigArgs()).toEqual([
      "--config",
      "initial_cols=120",
      "--config",
      "initial_rows=30",
    ]);
    expect(paneSizeConfigArgs({ cols: 100.7, rows: 40 })).toEqual([
      "--config",
      "initial_cols=100",
      "--config",
      "initial_rows=40",
    ]);
    expect(paneSizeConfigArgs({ cols: 5, rows: 9999 })).toEqual([
      "--config",
      "initial_cols=20",
      "--config",
      "initial_rows=200",
    ]);
    expect(paneSizeConfigArgs({ cols: Number.NaN, rows: 3 })).toEqual([
      "--config",
      "initial_cols=120",
      "--config",
      "initial_rows=5",
    ]);
  });
});

describe("BOFF-33846: commands and keys reach the pane as keystrokes", () => {
  const originalSpawn = Bun.spawn;
  const originalSpawnSync = Bun.spawnSync;
  let calls: SpawnSyncCall[] = [];
  let failSendText = false;

  beforeEach(() => {
    calls = [];
    failSendText = false;
    Bun.spawnSync = ((cmd: string[], opts?: { stdin?: Uint8Array }) => {
      const stdin = opts?.stdin
        ? new TextDecoder().decode(opts.stdin)
        : undefined;
      calls.push({ cmd, stdin });
      if (cmd.includes("spawn")) {
        return {
          exitCode: 0,
          stdout: Buffer.from("42\n"),
          stderr: Buffer.from(""),
        } as ReturnType<typeof Bun.spawnSync>;
      }
      if (cmd.includes("send-text") && failSendText) {
        return {
          exitCode: 1,
          stdout: Buffer.from(""),
          stderr: Buffer.from("no such pane"),
        } as ReturnType<typeof Bun.spawnSync>;
      }
      const list = JSON.stringify([
        {
          pane_id: 42,
          workspace: "vibe-sess0001",
          window_id: 1,
          cursor_x: 0,
          cursor_y: 0,
        },
      ]);
      return {
        exitCode: 0,
        stdout: Buffer.from(cmd.includes("list") ? list : ""),
        stderr: Buffer.from(""),
      } as ReturnType<typeof Bun.spawnSync>;
    }) as typeof Bun.spawnSync;
  });

  afterEach(() => {
    Bun.spawn = originalSpawn;
    Bun.spawnSync = originalSpawnSync;
  });

  const sendTexts = () => calls.filter((c) => c.cmd.includes("send-text"));
  const enter = process.platform === "win32" ? "\r" : "\n";

  it("creates the pane at the requested size and runs the initial command", async () => {
    const { provider } = setupProvider();
    await provider.create({
      id: "sess0001",
      name: "with command",
      command: "Get-Location",
      size: { cols: 100, rows: 40 },
    });
    const spawn = calls.find((c) => c.cmd.includes("spawn"));
    expect(spawn?.cmd.slice(1, 6)).toEqual([
      "--config",
      "initial_cols=100",
      "--config",
      "initial_rows=40",
      "cli",
    ]);
    const typed = sendTexts();
    expect(typed).toHaveLength(1);
    expect(typed[0]?.stdin).toBe(`Get-Location${enter}`);
    // The command travels on stdin, never in argv.
    expect(typed[0]?.cmd.join(" ")).not.toContain("Get-Location");
    expect(typed[0]?.cmd).toContain("--no-paste");
  });

  it("keeps the session when the initial command cannot be typed", async () => {
    const { provider } = setupProvider();
    failSendText = true;
    const info = await provider.create({
      id: "sess0001",
      name: "x",
      command: "dir",
    });
    expect(info.status).toBe("active");
  });

  it("sends exec commands with Enter, key names as keys, and Ctrl+C", async () => {
    const { provider } = setupProvider();
    await provider.create({ id: "sess0001", name: "keys" });
    calls = [];

    await provider.sendCommand("sess0001", "pwd");
    await provider.sendKeys("sess0001", "Enter");
    await provider.sendKeys("sess0001", "C-m");
    await provider.sendKeys("sess0001", "C-c Up");
    await provider.sendKeys("sess0001", "plain text");
    await provider.sendInterrupt("sess0001");

    expect(sendTexts().map((c) => c.stdin)).toEqual([
      `pwd${enter}`,
      "\r",
      "\r",
      "\x03\x1b[A",
      "plain text",
      "\x03",
    ]);
  });

  it("reports a failed send with the wezterm error", async () => {
    const { provider } = setupProvider();
    await provider.create({ id: "sess0001", name: "fail" });
    failSendText = true;
    await expect(provider.sendCommand("sess0001", "pwd")).rejects.toThrow(
      /Failed to send command to session sess0001: .*no such pane/,
    );
    await expect(provider.sendKeys("sess0001", "Enter")).rejects.toThrow(
      /Failed to send keys/,
    );
    await expect(provider.sendInterrupt("sess0001")).rejects.toThrow(
      /Failed to send interrupt/,
    );
  });

  it("starts ttyd on the attach bridge, or on a shell when asked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fake-ttyd-"));
    const fakeTtyd = join(dir, "ttyd");
    writeFileSync(fakeTtyd, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeTtyd, 0o755);
    const origPath = process.env.PATH;
    const origMode = process.env.VIBE_WEZTERM_WEB_TERMINAL;
    process.env.PATH = `${dir}:${origPath ?? ""}`;
    const spawned: string[][] = [];
    const envs: Array<Record<string, string> | undefined> = [];
    Bun.spawn = ((cmd: string[], opts?: { env?: Record<string, string> }) => {
      spawned.push(cmd);
      envs.push(opts?.env);
      return {
        pid: process.pid,
        exitCode: null,
        stderr: undefined,
      } as unknown as ReturnType<typeof Bun.spawn>;
    }) as typeof Bun.spawn;

    const { provider, internal } = setupProvider();
    try {
      await provider.create({ id: "sess0001", name: "web", shell: "/bin/sh" });
      delete process.env.VIBE_WEZTERM_WEB_TERMINAL;
      await provider.startTerminal("sess0001", 19901);
      const attachCmd = spawned[0] ?? [];
      expect(attachCmd.join(" ")).toMatch(
        /attach\.(js|ts) --pane 42 --wezterm /,
      );
      expect(attachCmd).toContain("--writable");
      // The bridge reaches the mux like the plugin does: no placeholder socket.
      expect(envs[0]?.WEZTERM_UNIX_SOCKET).toBe(
        process.env.WEZTERM_UNIX_SOCKET,
      );
      expect(envs[0]?.WEZTERM_PANE).toBe(process.env.WEZTERM_PANE);

      // The fake ttyd "pid" is this test process: forget it rather than
      // stopping it.
      internal.ttydPids.clear();
      process.env.VIBE_WEZTERM_WEB_TERMINAL = "shell";
      await provider.startTerminal("sess0001", 19902);
      const shellCmd = spawned[1] ?? [];
      expect(shellCmd[shellCmd.length - 1]).toBe("/bin/sh");
      expect(shellCmd.join(" ")).not.toContain("attach");
      expect(envs[1]?.WEZTERM_PANE).toBe("42");
    } finally {
      process.env.PATH = origPath;
      if (origMode === undefined) delete process.env.VIBE_WEZTERM_WEB_TERMINAL;
      else process.env.VIBE_WEZTERM_WEB_TERMINAL = origMode;
      internal.ttydPids.clear();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("tries the next port when another profile took the chosen one, and explains other failures plainly (BOFF-35861)", async () => {
    const origServer = process.env.VIBE_WEZTERM_TERMINAL_SERVER;
    process.env.VIBE_WEZTERM_TERMINAL_SERVER = "builtin";
    const spawned: string[][] = [];
    // First start: the server exits because its port was taken in the
    // meantime (another profile won the race). Second start: it runs.
    let outcomes: Array<"in-use" | "ok" | "crash"> = ["in-use", "ok"];
    Bun.spawn = ((cmd: string[]) => {
      spawned.push(cmd);
      const outcome = outcomes.shift() ?? "ok";
      if (outcome === "ok") {
        return {
          pid: process.pid,
          exitCode: null,
          stderr: undefined,
        } as unknown as ReturnType<typeof Bun.spawn>;
      }
      const text =
        outcome === "in-use"
          ? "error: port in use"
          : '187 | <div id="copied" hidden>Copied</div>\nerror: pane 42 is gone\n    at main (attach.js:1:1)\n';
      return {
        pid: 2 ** 22 + 12345,
        exitCode: outcome === "in-use" ? 3 : 1,
        stderr: new Response(text).body,
      } as unknown as ReturnType<typeof Bun.spawn>;
    }) as typeof Bun.spawn;

    const { provider, internal } = setupProvider();
    try {
      await provider.create({ id: "sess0002", name: "web", shell: "/bin/sh" });
      const info = await provider.startTerminal("sess0002");
      expect(spawned).toHaveLength(2);
      const portOf = (cmd: string[]) => Number(cmd[cmd.indexOf("--port") + 1]);
      const first = portOf(spawned[0] ?? []);
      const second = portOf(spawned[1] ?? []);
      expect(second).not.toBe(first);
      expect(info.port).toBe(second);
      internal.ttydPids.clear();

      // Any other failure is reported once, in plain words, without the
      // bundled source Bun prints around an uncaught error.
      outcomes = ["crash"];
      spawned.length = 0;
      (
        internal as unknown as { ttydPorts: Map<string, number> }
      ).ttydPorts.clear();
      const err = await provider.startTerminal("sess0002").then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(spawned).toHaveLength(1);
      expect(err?.message).toContain("error: pane 42 is gone");
      expect(err?.message).not.toContain("<div");
    } finally {
      if (origServer === undefined)
        delete process.env.VIBE_WEZTERM_TERMINAL_SERVER;
      else process.env.VIBE_WEZTERM_TERMINAL_SERVER = origServer;
      internal.ttydPids.clear();
    }
  }, 30_000);

  it("counts a server that exits after a slow start as a failed start and tries another port (BOFF-35861)", async () => {
    const origServer = process.env.VIBE_WEZTERM_TERMINAL_SERVER;
    process.env.VIBE_WEZTERM_TERMINAL_SERVER = "builtin";
    const spawned: string[][] = [];
    // First start: alive at the first check, never answers, then exits with
    // the port-in-use code (a loaded machine where another profile won the
    // port). Second start: it runs.
    let starts = 0;
    Bun.spawn = ((cmd: string[]) => {
      spawned.push(cmd);
      starts++;
      if (starts === 1) {
        const exitAt = Date.now() + 1500;
        return {
          pid: process.pid,
          get exitCode() {
            return Date.now() >= exitAt ? 3 : null;
          },
          stderr: undefined,
        } as unknown as ReturnType<typeof Bun.spawn>;
      }
      return {
        pid: process.pid,
        exitCode: null,
        stderr: undefined,
      } as unknown as ReturnType<typeof Bun.spawn>;
    }) as typeof Bun.spawn;

    const { provider, internal } = setupProvider();
    try {
      await provider.create({ id: "sess0003", name: "web", shell: "/bin/sh" });
      const info = await provider.startTerminal("sess0003");
      expect(spawned).toHaveLength(2);
      const portOf = (cmd: string[]) => Number(cmd[cmd.indexOf("--port") + 1]);
      expect(info.port).toBe(portOf(spawned[1] ?? []));
      expect(info.port).not.toBe(portOf(spawned[0] ?? []));
    } finally {
      if (origServer === undefined)
        delete process.env.VIBE_WEZTERM_TERMINAL_SERVER;
      else process.env.VIBE_WEZTERM_TERMINAL_SERVER = origServer;
      internal.ttydPids.clear();
    }
  }, 30_000);
});
