import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
  CTRL_C_METADATA_KEY,
  consoleWrapperArgv,
  containsCtrlC,
  interruptUnsupportedReason,
  windowsPaneShell,
} from "../src/console-ctrl.js";
import {
  kernel32SetIgnoreCtrlC,
  parseWrapArgs,
  runConsoleWrapper,
  systemDeps,
} from "../src/console-wrap.js";
import type { ConsoleWrapDeps } from "../src/console-wrap.js";
import { WeztermSessionProvider } from "../src/index.js";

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

  it("wraps the shell when the wrapper ships, and not otherwise", () => {
    expect(
      consoleWrapperArgv("C:\\bun.exe", "C:\\p\\wrap.js", ["cmd.exe"]),
    ).toEqual(["C:\\bun.exe", "C:\\p\\wrap.js", "--", "cmd.exe"]);
    expect(consoleWrapperArgv("C:\\bun.exe", null, ["cmd.exe"])).toBeNull();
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
