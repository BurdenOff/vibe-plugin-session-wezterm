import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
  CTRL_C_METADATA_KEY,
  CTRL_C_UNAVAILABLE_KEY,
  consoleWrapperArgv,
  containsCtrlC,
  interruptUnsupportedReason,
  resolveWrapperRuntime,
  windowsComspec,
  windowsPaneShell,
} from "../src/console-ctrl.js";
import {
  kernel32SetIgnoreCtrlC,
  parseWrapArgs,
  runConsoleWrapper,
  shellEnv,
  systemDeps,
} from "../src/console-wrap.js";
import type { ConsoleWrapDeps } from "../src/console-wrap.js";
import { WeztermSessionProvider, attachRuntimeEnv } from "../src/index.js";

describe("BOFF-35971: the Windows pane program", () => {
  it("uses the chosen shell, then ComSpec, then cmd.exe", () => {
    expect(windowsPaneShell(" pwsh.exe ", { ComSpec: "C:\\x\\cmd.exe" })).toBe(
      "pwsh.exe",
    );
    expect(windowsPaneShell(undefined, { ComSpec: "C:\\x\\cmd.exe" })).toBe(
      "C:\\x\\cmd.exe",
    );
    expect(windowsPaneShell("  ", { COMSPEC: "C:\\y\\cmd.exe" })).toBe(
      "C:\\y\\cmd.exe",
    );
    expect(windowsPaneShell(undefined, {})).toBe("cmd.exe");
  });

  const bun = { kind: "bun", bun: "C:\\bun.exe" } as const;
  const standalone = {
    kind: "standalone",
    binary: "C:\\Program Files\\VibeControls\\vibe-windows-x64.exe",
  } as const;

  it("wraps the shell with Bun when the wrapper ships, and not otherwise", () => {
    expect(
      consoleWrapperArgv(bun, "C:\\p\\wrap.js", ["cmd.exe"], "cmd.exe"),
    ).toEqual({
      wrapped: true,
      argv: ["C:\\bun.exe", "C:\\p\\wrap.js", "--", "cmd.exe"],
    });
    const missing = consoleWrapperArgv(bun, null, ["cmd.exe"], "cmd.exe");
    expect(missing.wrapped).toBe(false);
    expect(missing.wrapped ? "" : missing.reason).toContain(
      "console-wrap script",
    );
  });

  it("starts the standalone binary as Bun through cmd.exe with BUN_BE_BUN=1", () => {
    expect(
      consoleWrapperArgv(
        standalone,
        "C:\\Users\\me\\plugins\\console-wrap.js",
        ["pwsh.exe", "-NoExit", "-EncodedCommand", "SQBFAFgA"],
        "C:\\Windows\\system32\\cmd.exe",
      ),
    ).toEqual({
      wrapped: true,
      argv: [
        "C:\\Windows\\system32\\cmd.exe",
        "/d",
        "/c",
        "set",
        "BUN_BE_BUN=1&&",
        "C:\\Program Files\\VibeControls\\vibe-windows-x64.exe",
        "C:\\Users\\me\\plugins\\console-wrap.js",
        "--",
        "pwsh.exe",
        "-NoExit",
        "-EncodedCommand",
        "SQBFAFgA",
      ],
    });
  });

  it("falls back when the launcher line is too long for cmd.exe", () => {
    const result = consoleWrapperArgv(
      standalone,
      "C:\\p\\wrap.js",
      ["pwsh.exe", "-EncodedCommand", "A".repeat(8100)],
      "cmd.exe",
    );
    expect(result).toEqual({
      wrapped: false,
      reason: "the command line is too long for cmd.exe",
    });
  });

  it("falls back to the direct start when cmd.exe cannot pass a path", () => {
    for (const bad of [
      "C:\\a&b\\wrap.js",
      "C:\\100%\\wrap.js",
      'C:\\"q"\\w.js',
    ]) {
      const result = consoleWrapperArgv(
        standalone,
        bad,
        ["cmd.exe"],
        "cmd.exe",
      );
      expect(result.wrapped).toBe(false);
      expect(result.wrapped ? "" : result.reason).toContain(bad);
    }
    // A real Bun gets the path as an argument, so it needs no such check.
    expect(
      consoleWrapperArgv(bun, "C:\\a&b\\wrap.js", ["cmd.exe"], "cmd.exe")
        .wrapped,
    ).toBe(true);
  });

  it("picks the agent's Bun, then Bun on PATH, then the standalone binary", () => {
    const none = () => null;
    expect(resolveWrapperRuntime("C:\\tools\\bun.exe", none)).toEqual({
      kind: "bun",
      bun: "C:\\tools\\bun.exe",
    });
    expect(resolveWrapperRuntime("/usr/local/bin/bun", none)).toEqual({
      kind: "bun",
      bun: "/usr/local/bin/bun",
    });
    expect(
      resolveWrapperRuntime(
        "C:\\x\\vibe-windows-x64.exe",
        () => "C:\\b\\bun.exe",
      ),
    ).toEqual({ kind: "bun", bun: "C:\\b\\bun.exe" });
    // The standalone binary, with no Bun on PATH (the MSI and the Windows
    // download): never handed a script without BUN_BE_BUN.
    expect(resolveWrapperRuntime("C:\\x\\vibe-windows-x64.exe", none)).toEqual({
      kind: "standalone",
      binary: "C:\\x\\vibe-windows-x64.exe",
    });
  });

  it("uses ComSpec for the launcher, else cmd.exe", () => {
    expect(windowsComspec({ ComSpec: " C:\\W\\cmd.exe " })).toBe(
      "C:\\W\\cmd.exe",
    );
    expect(windowsComspec({ COMSPEC: "D:\\cmd.exe" })).toBe("D:\\cmd.exe");
    expect(windowsComspec({})).toBe("cmd.exe");
  });

  it("gives the attach bridge BUN_BE_BUN only under the standalone binary", () => {
    expect(attachRuntimeEnv(standalone)).toEqual({ BUN_BE_BUN: "1" });
    expect(attachRuntimeEnv(bun)).toEqual({});
  });

  it("finds Ctrl+C in typed bytes", () => {
    expect(containsCtrlC("\x03")).toBe(true);
    expect(containsCtrlC("ab\x03\x1b[A")).toBe(true);
    expect(containsCtrlC("\r")).toBe(false);
  });
});

describe("BOFF-35971: which sessions cannot be interrupted", () => {
  const legacy = { weztermPaneId: 7, weztermWorkspace: "vibe-x" };

  it("names a Windows pane started without the wrapper and says what to do", () => {
    const reason = interruptUnsupportedReason("s1", "win32", legacy);
    expect(reason).toContain("Ctrl+C was sent to session s1");
    expect(reason).toContain("vibe session create");
    expect(reason).toContain("vibe session kill");
  });

  it("names a new pane started without the helper, with the reason", () => {
    const reason = interruptUnsupportedReason("s2", "win32", {
      ...legacy,
      [CTRL_C_METADATA_KEY]: false,
      [CTRL_C_UNAVAILABLE_KEY]: "the path C:\\a&b contains characters",
    });
    expect(reason).toContain("Ctrl+C was sent to session s2");
    expect(reason).toContain(
      "could not start the session through its Ctrl+C helper (the path C:\\a&b contains characters)",
    );
    expect(reason).toContain("vibe session kill");
    expect(reason).not.toContain("older version");
    expect(
      interruptUnsupportedReason("s2", "win32", {
        ...legacy,
        [CTRL_C_METADATA_KEY]: false,
      }),
    ).toContain("Ctrl+C helper. Use");
  });

  it("accepts wrapped panes, adopted workspaces, pane-less sessions and other systems", () => {
    expect(
      interruptUnsupportedReason("s1", "win32", {
        ...legacy,
        [CTRL_C_METADATA_KEY]: true,
      }),
    ).toBeNull();
    expect(
      interruptUnsupportedReason("s1", "win32", { ...legacy, adopted: true }),
    ).toBeNull();
    expect(
      interruptUnsupportedReason("s1", "win32", { terminalOnly: true }),
    ).toBeNull();
    expect(interruptUnsupportedReason("s1", "win32", undefined)).toBeNull();
    expect(interruptUnsupportedReason("s1", "linux", legacy)).toBeNull();
    expect(
      interruptUnsupportedReason("s1", "linux", {
        ...legacy,
        [CTRL_C_METADATA_KEY]: false,
      }),
    ).toBeNull();
    expect(interruptUnsupportedReason("s1", "darwin", legacy)).toBeNull();
  });
});

/** Records what the wrapper asks of the system. */
function fakeDeps(
  platform: NodeJS.Platform,
  options: {
    setFails?: boolean;
    spawnThrows?: boolean;
    exitCode?: number;
  } = {},
) {
  const events: string[] = [];
  const deps: ConsoleWrapDeps = {
    platform,
    setIgnoreCtrlC: (ignore) => {
      events.push(`ignore=${ignore}`);
      return !options.setFails;
    },
    spawnShell: (argv) => {
      events.push(`spawn ${argv.join(" ")}`);
      if (options.spawnThrows) throw new Error("ENOENT");
      return Promise.resolve(options.exitCode ?? 0);
    },
    ignoreSignal: (signal) => {
      events.push(`signal ${signal}`);
    },
    warn: (message) => {
      events.push(`warn ${message}`);
    },
  };
  return { deps, events };
}

describe("BOFF-35971: the console wrapper", () => {
  it("reads the shell after --", () => {
    expect(parseWrapArgs(["--", "cmd.exe", "/k"])).toEqual(["cmd.exe", "/k"]);
    expect(parseWrapArgs(["powershell.exe"])).toEqual(["powershell.exe"]);
    expect(parseWrapArgs(["--"])).toBeNull();
    expect(parseWrapArgs(["--", " "])).toBeNull();
  });

  it("on Windows clears the flag before the shell starts and ignores Ctrl+C itself after", async () => {
    const { deps, events } = fakeDeps("win32", { exitCode: 3 });
    expect(await runConsoleWrapper(["--", "cmd.exe"], deps)).toBe(3);
    expect(events).toEqual([
      "ignore=false",
      "spawn cmd.exe",
      "ignore=true",
      "signal SIGINT",
      "signal SIGBREAK",
    ]);
  });

  it("still starts the shell when the flag cannot be changed, and says so", async () => {
    const { deps, events } = fakeDeps("win32", { setFails: true });
    expect(await runConsoleWrapper(["--", "pwsh.exe"], deps)).toBe(0);
    expect(events[1]).toContain("could not enable Ctrl+C");
    expect(events).toContain("spawn pwsh.exe");
  });

  it("reports a shell that cannot start", async () => {
    const { deps, events } = fakeDeps("win32", { spawnThrows: true });
    expect(await runConsoleWrapper(["--", "nope.exe"], deps)).toBe(127);
    expect(events.at(-1)).toBe(
      "warn VibeControls: could not start nope.exe: ENOENT",
    );
  });

  it("prints usage without a shell", async () => {
    const { deps, events } = fakeDeps("win32");
    expect(await runConsoleWrapper([], deps)).toBe(2);
    expect(events).toEqual([
      "warn usage: bun console-wrap.js -- <shell> [args...]",
    ]);
  });

  it("only starts the shell elsewhere", async () => {
    const { deps, events } = fakeDeps("linux");
    expect(await runConsoleWrapper(["--", "bash"], deps)).toBe(0);
    expect(events).toEqual(["spawn bash"]);
  });
});

describe("BOFF-35971: the wrapper's system calls", () => {
  it("hands the shell the environment without BUN_BE_BUN", () => {
    expect(
      shellEnv({
        PATH: "C:\\x",
        BUN_BE_BUN: "1",
        Bun_Be_Bun: "1",
        GONE: undefined,
      }),
    ).toEqual({ PATH: "C:\\x" });
  });

  it("starts the shell without BUN_BE_BUN", async () => {
    process.env.BUN_BE_BUN = "1";
    try {
      const code = await systemDeps().spawnShell([
        process.execPath,
        "-e",
        "process.exit(process.env.BUN_BE_BUN === undefined ? 5 : 6)",
      ]);
      expect(code).toBe(5);
    } finally {
      delete process.env.BUN_BE_BUN;
    }
  });

  it("calls SetConsoleCtrlHandler(NULL, flag), loading kernel32 once", () => {
    const seen: Array<[null, number]> = [];
    let opened = 0;
    const set = kernel32SetIgnoreCtrlC(() => {
      opened += 1;
      return {
        symbols: {
          SetConsoleCtrlHandler: (handler: null, add: number) => {
            seen.push([handler, add]);
            return add === 1 ? 1 : 0;
          },
        },
      };
    });
    expect(set(true)).toBe(true);
    expect(set(false)).toBe(false);
    expect(seen).toEqual([
      [null, 1],
      [null, 0],
    ]);
    expect(opened).toBe(1);
  });

  it("reports false when kernel32 cannot be loaded", () => {
    const set = kernel32SetIgnoreCtrlC(() => {
      throw new Error("kernel32.dll not found");
    });
    expect(set(false)).toBe(false);
  });

  it("starts the shell, keeps signals and writes warnings", async () => {
    const deps = systemDeps();
    expect(deps.platform).toBe(process.platform);
    expect(
      await deps.spawnShell([process.execPath, "-e", "process.exit(4)"]),
    ).toBe(4);
    const before = process.listenerCount("SIGBREAK");
    deps.ignoreSignal("SIGBREAK");
    expect(process.listenerCount("SIGBREAK")).toBe(before + 1);
    process.removeAllListeners("SIGBREAK");
    const write = process.stderr.write;
    let written = "";
    process.stderr.write = ((chunk: string) => {
      written += chunk;
      return true;
    }) as typeof process.stderr.write;
    try {
      deps.warn("hello");
    } finally {
      process.stderr.write = write;
    }
    expect(written).toBe("hello\r\n");
  });
});

describe("BOFF-35971: Windows sessions start through the wrapper", () => {
  const originalSpawnSync = Bun.spawnSync;
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  let calls: Array<{ cmd: string[]; stdin?: string }> = [];

  function setupProvider() {
    const persisted = new Map<string, string>();
    const provider = new WeztermSessionProvider();
    const internal = provider as unknown as {
      sessionsStore: {
        get: () => Promise<unknown[]>;
        set: (v: unknown[]) => Promise<void>;
      };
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
    return { provider, persisted };
  }

  beforeEach(() => {
    calls = [];
    Object.defineProperty(process, "platform", { value: "win32" });
    Bun.spawnSync = ((cmd: string[], opts?: { stdin?: Uint8Array }) => {
      calls.push({
        cmd,
        stdin: opts?.stdin ? new TextDecoder().decode(opts.stdin) : undefined,
      });
      const list = JSON.stringify([
        { pane_id: 42, workspace: "vibe-sess0001", window_id: 1 },
      ]);
      return {
        exitCode: 0,
        stdout: Buffer.from(
          cmd.includes("spawn") ? "42\n" : cmd.includes("list") ? list : "",
        ),
        stderr: Buffer.from(""),
      } as ReturnType<typeof Bun.spawnSync>;
    }) as typeof Bun.spawnSync;
  });

  afterEach(() => {
    Bun.spawnSync = originalSpawnSync;
    if (platform) Object.defineProperty(process, "platform", platform);
  });

  it("spawns Bun + console-wrap + the shell and marks the session", async () => {
    const { provider } = setupProvider();
    const info = await provider.create({
      id: "sess0001",
      name: "win",
      shell: "powershell.exe",
    });
    const spawn = calls.find((c) => c.cmd.includes("spawn"));
    const program = spawn?.cmd.slice(spawn.cmd.indexOf("--") + 1) ?? [];
    expect(program[1]).toMatch(/console-wrap\.(ts|js)$/);
    expect(program.slice(2)).toEqual(["--", "powershell.exe"]);
    expect(info.metadata?.[CTRL_C_METADATA_KEY]).toBe(true);

    // Interrupts and C-c keys reach the pane and succeed.
    calls = [];
    await provider.sendInterrupt("sess0001");
    await provider.sendKeys("sess0001", "C-c");
    expect(
      calls.filter((c) => c.cmd.includes("send-text")).map((c) => c.stdin),
    ).toEqual(["\x03", "\x03"]);
  });

  /** Runs `fn` as the standalone `vibe` binary with no Bun on PATH. */
  async function asStandaloneBinary(
    execPath: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    const exec = Object.getOwnPropertyDescriptor(process, "execPath");
    const path = process.env.PATH;
    Object.defineProperty(process, "execPath", { value: execPath });
    process.env.PATH = "";
    try {
      await fn();
    } finally {
      if (exec) Object.defineProperty(process, "execPath", exec);
      process.env.PATH = path;
    }
  }

  it("starts the wrapper through cmd.exe with BUN_BE_BUN=1 under the standalone binary", async () => {
    const binary = "C:\\Program Files\\VibeControls\\vibe-windows-x64.exe";
    await asStandaloneBinary(binary, async () => {
      const { provider } = setupProvider();
      const info = await provider.create({
        id: "sess0001",
        name: "msi",
        shell: "cmd.exe",
      });
      const spawn = calls.find((c) => c.cmd.includes("spawn"));
      const program = spawn?.cmd.slice(spawn.cmd.indexOf("--") + 1) ?? [];
      expect(program[0]).toMatch(/cmd\.exe$/i);
      expect(program.slice(1, 5)).toEqual([
        "/d",
        "/c",
        "set",
        "BUN_BE_BUN=1&&",
      ]);
      expect(program[5]).toBe(binary);
      expect(program[6]).toMatch(/console-wrap\.(ts|js)$/);
      expect(program.slice(7)).toEqual(["--", "cmd.exe"]);
      // Never the binary with a script path and no BUN_BE_BUN: the CLI would
      // reject it and the pane would close at once.
      expect(program[0]).not.toBe(binary);
      expect(info.metadata?.[CTRL_C_METADATA_KEY]).toBe(true);
      await provider.sendInterrupt("sess0001");
    });
  });

  it("falls back to the direct start, and says so on interrupt, when cmd.exe cannot pass the binary's path", async () => {
    await asStandaloneBinary("C:\\R&D\\vibe-windows-x64.exe", async () => {
      const { provider } = setupProvider();
      const info = await provider.create({
        id: "sess0001",
        name: "odd-path",
        shell: "cmd.exe",
      });
      const spawn = calls.find((c) => c.cmd.includes("spawn"));
      expect(spawn?.cmd.slice(spawn.cmd.indexOf("--") + 1)).toEqual([
        "cmd.exe",
      ]);
      expect(info.metadata?.[CTRL_C_METADATA_KEY]).toBe(false);
      expect(String(info.metadata?.[CTRL_C_UNAVAILABLE_KEY])).toContain(
        "C:\\R&D\\vibe-windows-x64.exe",
      );
      calls = [];
      await expect(provider.sendInterrupt("sess0001")).rejects.toThrow(
        /could not start the session through its Ctrl\+C helper/,
      );
      // The byte was still typed.
      expect(
        calls.filter((c) => c.cmd.includes("send-text")).map((c) => c.stdin),
      ).toEqual(["\x03"]);
    });
  });

  it("reports that Ctrl+C cannot stop programs in an older session", async () => {
    const { provider, persisted } = setupProvider();
    await provider.create({ id: "sess0001", name: "old" });
    // An older plugin did not set the marker.
    const sessions = JSON.parse(persisted.get("sessions") ?? "[]") as Array<{
      metadata: Record<string, unknown>;
    }>;
    for (const s of sessions) delete s.metadata[CTRL_C_METADATA_KEY];
    persisted.set("sessions", JSON.stringify(sessions));

    calls = [];
    await expect(provider.sendInterrupt("sess0001")).rejects.toThrow(
      /Windows ignores it.*vibe session create/,
    );
    await expect(provider.sendKeys("sess0001", "C-c")).rejects.toThrow(
      /older version of the WezTerm plugin/,
    );
    // Keys without Ctrl+C are not affected, and the byte was still typed.
    await provider.sendKeys("sess0001", "Enter");
    expect(
      calls.filter((c) => c.cmd.includes("send-text")).map((c) => c.stdin),
    ).toEqual(["\x03", "\x03", "\r"]);
  });
});
