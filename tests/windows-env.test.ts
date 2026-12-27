import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";

import { WeztermSessionProvider } from "../src/index.js";
import {
  cmdSetLine,
  encodePowerShellCommand,
  powerShellEnvScript,
  prepareWindowsEnvLaunch,
  windowsShellKind,
  windowsShellName,
} from "../src/windows-env.js";

const SECRET = ["win", "secret", "tok", "777"].join("-");

describe("BOFF-25788: Windows shells", () => {
  it("recognises cmd.exe and PowerShell by executable name", () => {
    expect(windowsShellKind("C:\\Windows\\System32\\cmd.exe")).toBe("cmd");
    expect(windowsShellKind("CMD.EXE")).toBe("cmd");
    expect(windowsShellKind("powershell.exe")).toBe("powershell");
    expect(
      windowsShellKind('"C:\\Program Files\\PowerShell\\7\\pwsh.exe"'),
    ).toBe("powershell");
    expect(windowsShellKind("C:/Program Files/Git/bin/bash.exe")).toBe(
      "unsupported",
    );
    expect(windowsShellName("C:\\tools\\nu.exe")).toBe("nu");
  });
});

describe("BOFF-25788: cmd.exe set lines", () => {
  it("escapes every cmd operator so a value cannot end the set command", () => {
    expect(cmdSetLine("A", "plain")).toBe("@set A=plain");
    expect(cmdSetLine("A", "50%")).toBe("@set A=50%%");
    expect(cmdSetLine("A", 'x"&calc&"y')).toBe('@set A=x^"^&calc^&^"y');
    expect(cmdSetLine("A", "a|b<c>d^e(f)")).toBe("@set A=a^|b^<c^>d^^e^(f^)");
    expect(cmdSetLine("A", "bang!ok")).toBe("@set A=bang!ok");
    expect(cmdSetLine("A", " lead and trail ")).toBe("@set A= lead and trail ");
    expect(cmdSetLine("A", "")).toBe("@set A=");
  });

  it("refuses values cmd.exe cannot hold", () => {
    expect(cmdSetLine("A", "line1\nline2")).toBeNull();
    expect(cmdSetLine("A", "carriage\rreturn")).toBeNull();
    expect(cmdSetLine("A", "naïve")).toBeNull();
    expect(cmdSetLine("A", "x".repeat(8_100))).toBeNull();
  });
});

describe("BOFF-25788: prepareWindowsEnvLaunch", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it("cmd.exe: runs a self-deleting batch through /k, values only in the file", () => {
    const launch = prepareWindowsEnvLaunch(
      { VC_IO_VPLAIN: "plain", VC_IO_OVR: SECRET, MULTI: "a\nb" },
      "C:\\Windows\\System32\\cmd.exe",
    );
    cleanups.push(launch.cleanup);
    const [program, vOff, k, file] = launch.program;
    expect(program).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(vOff).toBe("/v:off");
    expect(k).toBe("/k");
    expect(launch.program.join(" ")).not.toContain(SECRET);
    const body = readFileSync(file!, "ascii");
    expect(body).toContain("@set VC_IO_VPLAIN=plain\r\n");
    expect(body).toContain(`@set VC_IO_OVR=${SECRET}\r\n`);
    expect(body).not.toContain("MULTI");
    expect(body).toContain('del /f /q "%~f0"');
    if (process.platform !== "win32") {
      expect(statSync(file!).mode & 0o777).toBe(0o600);
    }
    expect(launch.notApplied).toEqual(["MULTI"]);
    expect(launch.reason).toContain("MULTI");
    expect(launch.reason).toContain("PowerShell");
    expect(launch.reason).not.toContain("a\nb");
    expect(launch.code).toBe("UNSUPPORTED_VALUES");
    expect(launch.shellName).toBe("cmd.exe");
    launch.cleanup();
    expect(existsSync(dirname(file!))).toBe(false);
  });

  it("PowerShell: reads a JSON file through -EncodedCommand, any value works", () => {
    const env = { VC_IO_VPLAIN: "plain", MULTI: "a\nb", UNI: "naïve ✓" };
    const launch = prepareWindowsEnvLaunch(env, "pwsh.exe");
    cleanups.push(launch.cleanup);
    expect(launch.program.slice(0, 3)).toEqual([
      "pwsh.exe",
      "-NoExit",
      "-EncodedCommand",
    ]);
    const script = Buffer.from(launch.program[3]!, "base64").toString(
      "utf16le",
    );
    expect(script).toContain("SetEnvironmentVariable");
    expect(script).toContain("Remove-Item -LiteralPath");
    const match = /^\$vibeEnvFile = '(.*)'$/m.exec(script);
    expect(match).not.toBeNull();
    const file = match![1]!.replace(/''/g, "'");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(env);
    expect(launch.notApplied).toEqual([]);
    expect(launch.reason).toBeUndefined();
    expect(launch.code).toBeUndefined();
  });

  it("other shells: nothing written, every key reported with the next step", () => {
    const launch = prepareWindowsEnvLaunch(
      { A: SECRET, B: "x" },
      "C:\\tools\\nu.exe",
    );
    expect(launch.program).toEqual(["C:\\tools\\nu.exe"]);
    expect(launch.notApplied).toEqual(["A", "B"]);
    expect(launch.reason).toContain("nu");
    expect(launch.reason).toContain("cmd.exe or PowerShell");
    expect(launch.reason).not.toContain(SECRET);
    expect(launch.code).toBe("UNSUPPORTED_SHELL");
    expect(launch.shellName).toBe("nu");
    launch.cleanup();
    launch.scheduleFallbackCleanup(1);
  });

  it("quotes the env file path for PowerShell", () => {
    const script = powerShellEnvScript("C:\\Users\\O'Neil\\env.json");
    expect(script).toContain("$vibeEnvFile = 'C:\\Users\\O''Neil\\env.json'");
    expect(
      Buffer.from(encodePowerShellCommand("Write-Host ✓"), "base64").toString(
        "utf16le",
      ),
    ).toBe("Write-Host ✓");
  });

  it("the fallback cleanup deletes an unread file", async () => {
    const launch = prepareWindowsEnvLaunch({ A: "1" }, "cmd.exe");
    const file = launch.program[3]!;
    launch.scheduleFallbackCleanup(5);
    await Bun.sleep(30);
    expect(existsSync(dirname(file))).toBe(false);
  });
});

describe("BOFF-25788: create() on Windows applies variables inside the pane", () => {
  const originalSpawnSync = Bun.spawnSync;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  afterEach(() => {
    Bun.spawnSync = originalSpawnSync;
    Object.defineProperty(process, "platform", platform);
  });

  function providerWithMemoryStore() {
    const provider = new WeztermSessionProvider();
    const store = new Map<string, unknown[]>();
    const internal = provider as unknown as {
      sessionsStore: unknown;
      terminalsStore: unknown;
    };
    internal.sessionsStore = {
      async get() {
        return store.get("sessions") ?? [];
      },
      async set(v: unknown[]) {
        store.set("sessions", v);
      },
    };
    internal.terminalsStore = {
      async get() {
        return [];
      },
      async set() {},
    };
    return { provider, store };
  }

  async function createOnWindows(shell: string, env: Record<string, string>) {
    Object.defineProperty(process, "platform", { value: "win32" });
    const calls: Array<{ cmd: string[]; env?: Record<string, string> }> = [];
    let envFileBody = "";
    Bun.spawnSync = ((
      cmd: string[],
      opts?: { env?: Record<string, string> },
    ) => {
      calls.push({ cmd, env: opts?.env });
      if (cmd.includes("spawn")) {
        const k = cmd.indexOf("/k");
        if (k > 0) envFileBody = readFileSync(cmd[k + 1]!, "ascii");
        return {
          exitCode: 0,
          stdout: Buffer.from("7\n"),
          stderr: Buffer.from(""),
        } as ReturnType<typeof Bun.spawnSync>;
      }
      return {
        exitCode: 0,
        stdout: Buffer.from("[]"),
        stderr: Buffer.from(""),
      } as ReturnType<typeof Bun.spawnSync>;
    }) as typeof Bun.spawnSync;
    const { provider, store } = providerWithMemoryStore();
    const info = await provider.create({
      id: "winenv01",
      name: "win-env",
      shell,
      environment: env,
    });
    Object.defineProperty(process, "platform", platform);
    return { info, calls, envFileBody, store };
  }

  it("cmd.exe gets a set line per variable and the agent reports them applied", async () => {
    const { info, calls, envFileBody, store } = await createOnWindows(
      "cmd.exe",
      { VC_IO_VPLAIN: "plain", VC_IO_OVR: SECRET },
    );
    const spawn = calls.find((c) => c.cmd.includes("spawn"))!;
    expect(spawn.cmd.slice(spawn.cmd.lastIndexOf("--"))).toEqual([
      "--",
      "cmd.exe",
      "/v:off",
      "/k",
      expect.stringContaining("env.cmd"),
    ]);
    // Started through the Ctrl+C wrapper (BOFF-35971).
    expect(spawn.cmd.slice(spawn.cmd.indexOf("--") + 2).join(" ")).toMatch(
      /console-wrap\.(ts|js) -- cmd\.exe/,
    );
    expect(spawn.env).toBeUndefined();
    for (const c of calls) expect(c.cmd.join(" ")).not.toContain(SECRET);
    expect(envFileBody).toContain("@set VC_IO_VPLAIN=plain");
    expect(envFileBody).toContain(`@set VC_IO_OVR=${SECRET}`);
    expect(info.metadata).not.toHaveProperty("environmentApplied");
    expect(JSON.stringify(info)).not.toContain(SECRET);
    expect(JSON.stringify([...store.values()])).not.toContain(SECRET);
  });

  it("an unsupported shell is reported as not applied, with the reason", async () => {
    const { info, calls } = await createOnWindows("C:\\tools\\nu.exe", {
      VC_IO_VPLAIN: SECRET,
    });
    const spawn = calls.find((c) => c.cmd.includes("spawn"))!;
    expect(spawn.cmd.slice(spawn.cmd.lastIndexOf("--"))).toEqual([
      "--",
      "C:\\tools\\nu.exe",
    ]);
    expect(info.metadata?.environmentApplied).toBe(false);
    expect(String(info.metadata?.environmentNotAppliedReason)).toContain(
      "cmd.exe or PowerShell",
    );
    expect(info.metadata?.environmentNotAppliedCode).toBe("UNSUPPORTED_SHELL");
    expect(info.metadata?.environmentNotAppliedShell).toBe("nu");
    expect(info.metadata?.environmentNotAppliedVariables).toEqual([
      "VC_IO_VPLAIN",
    ]);
    expect(JSON.stringify(info)).not.toContain(SECRET);
  });
});
