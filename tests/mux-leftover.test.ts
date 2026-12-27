/**
 * BOFF-36143: the wezterm-mux-server the plugin started must not outlive the
 * agents, and must never be ended while a person or another agent profile
 * still uses it, or when the plugin did not start it.
 *
 * Case 1 (Linux, macOS): `wezterm-mux-server --daemonize` opens a startup
 * pane (the login shell, pane 0, workspace "default") just as the Windows
 * server opens cmd.exe. It was counted as a pane in use, so `vibe stop`
 * without sessions left the server and that shell running.
 *
 * Case 2 (two profiles of one account): the profile that started the server
 * stopped first while the other still had a session (server rightly kept);
 * the other profile then ended its session and stopped, and the server
 * stayed, because only the first profile's storage knew it was the plugin's.
 */
import { describe, expect, test } from "bun:test";

import {
  commandBaseName,
  countMuxClients,
  isShellCommand,
  isIdleStartupPane,
  muxUseCount,
  pickOwnerRecord,
  releaseOwnedMuxServer,
  type MuxOwnerRecord,
  type MuxPane,
  type SharedMuxRecord,
  type SharedMuxStore,
} from "../src/mux-owner.js";

const linuxStartup: MuxPane = {
  paneId: 0,
  workspace: "default",
  ttyName: "/dev/pts/0",
};
const winStartup: MuxPane = { paneId: 0, workspace: "default", ttyName: null };
const session = (paneId: number): MuxPane => ({
  paneId,
  workspace: "vibe-a1b2c3d4",
  ttyName: `/dev/pts/${paneId}`,
});
const shellOnly = () => ["bash"];
const shellAndProgram = () => ["bash", "sleep"];

describe("the startup pane outside Windows (case 1)", () => {
  test("an idle startup shell does not keep the server", () => {
    expect(isIdleStartupPane(linuxStartup, "linux", shellOnly)).toBe(true);
    expect(
      isIdleStartupPane(
        { ...linuxStartup, ttyName: "/dev/ttys004" },
        "darwin",
        shellOnly,
      ),
    ).toBe(true);
    expect(
      muxUseCount({
        panes: [linuxStartup],
        clients: 0,
        platform: "linux",
        ttyProcesses: shellOnly,
      }),
    ).toBe(0);
  });

  test("a program someone runs in the startup pane keeps the server", () => {
    // Seen on the Linux test machine: `sleep 30` typed into pane 0 shows up
    // as a second process on /dev/pts/0.
    expect(isIdleStartupPane(linuxStartup, "linux", shellAndProgram)).toBe(
      false,
    );
    expect(
      muxUseCount({
        panes: [linuxStartup],
        clients: 0,
        platform: "linux",
        ttyProcesses: shellAndProgram,
      }),
    ).toBe(1);
  });

  test("a program that replaced the shell with exec keeps the server", () => {
    // `exec sleep 30` leaves one process on the device, but not a shell.
    expect(isIdleStartupPane(linuxStartup, "linux", () => ["sleep"])).toBe(
      false,
    );
    expect(isIdleStartupPane(linuxStartup, "linux", () => ["vim"])).toBe(false);
    // No process at all is not a known idle shell either.
    expect(isIdleStartupPane(linuxStartup, "linux", () => [])).toBe(false);
  });

  test("login shells, full paths and the account's own shell are shells", () => {
    expect(commandBaseName("-bash")).toBe("bash");
    expect(commandBaseName("/bin/zsh")).toBe("zsh");
    expect(commandBaseName("-/usr/local/bin/fish")).toBe("fish");
    expect(isShellCommand("-zsh")).toBe(true);
    expect(isShellCommand("/opt/homebrew/bin/xonsh")).toBe(false);
    expect(isShellCommand("xonsh", "/opt/homebrew/bin/xonsh")).toBe(true);
    expect(isShellCommand("sleep", "")).toBe(false);
    expect(isShellCommand("", "/bin/bash")).toBe(false);
    expect(isIdleStartupPane(linuxStartup, "darwin", () => ["-zsh"])).toBe(
      true,
    );
    expect(
      muxUseCount({
        panes: [linuxStartup],
        clients: 0,
        platform: "linux",
        ttyProcesses: () => ["xonsh"],
        shell: "/usr/bin/xonsh",
      }),
    ).toBe(0);
  });

  test("in doubt the startup pane counts as used", () => {
    const seen: string[] = [];
    const record = (tty: string) => {
      seen.push(tty);
      return ["bash"];
    };
    // ps failed.
    expect(isIdleStartupPane(linuxStartup, "linux", () => null)).toBe(false);
    // No terminal device named, or no way to ask.
    expect(
      isIdleStartupPane({ ...linuxStartup, ttyName: null }, "linux", record),
    ).toBe(false);
    expect(isIdleStartupPane(linuxStartup, "linux")).toBe(false);
    // Anything that is not a plain device path is never handed to ps.
    for (const ttyName of ["-e", "/dev/../etc", "pts/0", "/dev/pts/0 x"]) {
      expect(
        isIdleStartupPane({ ...linuxStartup, ttyName }, "linux", record),
      ).toBe(false);
    }
    expect(seen).toEqual([]);
  });

  test("Windows keeps its rule: the startup cmd.exe pane never keeps the server", () => {
    expect(isIdleStartupPane(winStartup, "win32")).toBe(true);
    expect(isIdleStartupPane(session(0), "win32")).toBe(false);
  });

  test("session panes always count", () => {
    expect(
      muxUseCount({
        panes: [linuxStartup, session(1), session(2)],
        clients: 0,
        platform: "linux",
        ttyProcesses: shellOnly,
      }),
    ).toBe(2);
    expect(isIdleStartupPane(session(0), "linux", shellOnly)).toBe(false);
  });
});

describe("attached WezTerm windows keep the server", () => {
  test("reads wezterm cli list-clients JSON", () => {
    // Seen on wezterm 20240203: the asking CLI call is not listed itself.
    expect(countMuxClients("[]")).toBe(0);
    expect(
      countMuxClients(
        JSON.stringify([
          { username: "dev", hostname: "box", pid: 4242, workspace: "default" },
        ]),
      ),
    ).toBe(1);
  });

  test("an unreadable answer is doubt", () => {
    for (const raw of [null, "", "   ", "not json", "{}", '"x"']) {
      expect(countMuxClients(raw)).toBeNull();
    }
  });

  test("a client counts as a use on every platform", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(
        muxUseCount({
          panes: [platform === "win32" ? winStartup : linuxStartup],
          clients: 1,
          platform,
          ttyProcesses: shellOnly,
        }),
      ).toBe(1);
    }
  });

  test("panes or clients that cannot be listed keep the server", () => {
    expect(
      muxUseCount({ panes: null, clients: 0, platform: "linux" }),
    ).toBeNull();
    expect(
      muxUseCount({
        panes: [linuxStartup],
        clients: null,
        platform: "linux",
        ttyProcesses: shellOnly,
      }),
    ).toBeNull();
  });
});

describe("pickOwnerRecord", () => {
  const rec = (pid: number, startedAt = "2026-12-27T10:00:00.000Z") => ({
    pid,
    startedAt,
  });
  const boot = Date.parse("2026-12-27T09:00:00.000Z");

  test("the shared record names the plugin's server for the account", () => {
    expect(
      pickOwnerRecord({ stored: null, shared: rec(900), livePids: [900] }),
    ).toEqual(rec(900));
    expect(
      pickOwnerRecord({ stored: rec(900), shared: rec(900), livePids: [900] }),
    ).toEqual(rec(900));
  });

  test("a profile's own record of another or a released server is stale", () => {
    expect(
      pickOwnerRecord({ stored: rec(700), shared: rec(900), livePids: [700] }),
    ).toBeNull();
    expect(
      pickOwnerRecord({
        stored: rec(900),
        shared: { ...rec(900), releasedAt: "2026-12-27T11:00:00.000Z" },
        livePids: [900],
      }),
    ).toBeNull();
  });

  test("without a shared record the profile's own record works as before", () => {
    expect(
      pickOwnerRecord({ stored: rec(900), shared: null, livePids: [900] }),
    ).toEqual(rec(900));
    expect(
      pickOwnerRecord({ stored: rec(900), shared: null, livePids: [10] }),
    ).toBeNull();
  });

  test("a record from before the machine started never counts", () => {
    const old = rec(900, "2026-12-26T10:00:00.000Z");
    expect(
      pickOwnerRecord({
        stored: null,
        shared: old,
        livePids: [900],
        bootTimeMs: boot,
      }),
    ).toBeNull();
    expect(
      pickOwnerRecord({
        stored: old,
        shared: null,
        livePids: [900],
        bootTimeMs: boot,
      }),
    ).toBeNull();
    expect(
      pickOwnerRecord({
        stored: null,
        shared: rec(900),
        livePids: [900],
        bootTimeMs: boot,
      }),
    ).toEqual(rec(900));
  });
});

/** One OS account with two agent profiles, A and B, sharing one server. */
function account(serverPid: number | null) {
  let shared: SharedMuxRecord | null = null;
  const live = new Set<number>(serverPid === null ? [] : [serverPid]);
  const running = new Set<string>();
  const killed: number[] = [];
  const kept: string[] = [];
  const sharedStore: SharedMuxStore = {
    get: () => shared,
    set: (record) => {
      shared = record;
    },
  };
  const profile = (name: string) => {
    let stored: MuxOwnerRecord | null = null;
    running.add(name);
    return {
      name,
      store: {
        get: async () => stored,
        delete: async () => {
          stored = null;
          return true;
        },
      },
      peek: () => stored,
      /** This profile started the server. */
      started(pid: number, startedAt = "2026-12-27T10:00:00.000Z") {
        stored = { pid, startedAt };
        shared = { pid, startedAt };
        live.add(pid);
      },
      /** The agent stops: it leaves the running set, then releases. */
      async stop(panesLeft: number | null) {
        running.delete(name);
        return releaseOwnedMuxServer({
          store: this.store,
          shared: sharedStore,
          livePids: () => [...live],
          otherUsers: () => running.size,
          panesLeft: () => panesLeft,
          kill: (pid) => {
            killed.push(pid);
            live.delete(pid);
            return true;
          },
          now: () => "2026-12-27T12:00:00.000Z",
          onKeep: (reason) => kept.push(`${name}: ${reason}`),
        });
      },
    };
  };
  return {
    profile,
    killed,
    kept,
    shared: () => shared,
    live: () => [...live],
  };
}

describe("two agent profiles of one account (case 2)", () => {
  test("the starter stops first while the other has a session; the other stops last and stops the server", async () => {
    const acct = account(null);
    const a = acct.profile("A");
    const b = acct.profile("B");
    a.started(4140);
    // A stops while B runs (with a session): kept.
    expect(await a.stop(1)).toBeNull();
    expect(acct.killed).toEqual([]);
    expect(acct.kept).toEqual(["A: 1 other agent profile(s) use it"]);
    // B ends its session and stops: B stops the server A started.
    expect(await b.stop(0)).toBe("wezterm-mux-server (PID 4140)");
    expect(acct.killed).toEqual([4140]);
    expect(acct.shared()?.releasedAt).toBe("2026-12-27T12:00:00.000Z");
    expect(acct.live()).toEqual([]);
  });

  test("a running profile keeps the server even with no session at all", async () => {
    const acct = account(null);
    const a = acct.profile("A");
    acct.profile("B");
    a.started(4140);
    expect(await a.stop(0)).toBeNull();
    expect(acct.killed).toEqual([]);
    // A's own record stays while the server runs.
    expect(a.peek()?.pid).toBe(4140);
  });

  test("the last profile keeps the server while a session or window uses it", async () => {
    const acct = account(null);
    const a = acct.profile("A");
    const b = acct.profile("B");
    a.started(4140);
    expect(await a.stop(0)).toBeNull();
    expect(await b.stop(2)).toBeNull();
    expect(await b.stop(null)).toBeNull();
    expect(acct.killed).toEqual([]);
    expect(acct.kept.slice(1)).toEqual([
      "B: 2 pane(s) or client(s) still use it",
      "B: could not tell what uses it",
    ]);
  });

  test("the starter's old record of a server another profile stopped is forgotten", async () => {
    const acct = account(null);
    const a = acct.profile("A");
    const b = acct.profile("B");
    a.started(4140);
    await a.stop(1);
    await b.stop(0);
    expect(acct.killed).toEqual([4140]);
    // A starts again and connects to a server the user started meanwhile,
    // which by chance got the same PID: A's stale record must not count.
    expect(a.peek()?.pid).toBe(4140);
    const killed: number[] = [];
    expect(
      await releaseOwnedMuxServer({
        store: a.store,
        shared: { get: () => acct.shared(), set: () => undefined },
        livePids: () => [4140],
        otherUsers: () => 0,
        panesLeft: () => 0,
        kill: (pid) => {
          killed.push(pid);
          return true;
        },
      }),
    ).toBeNull();
    expect(killed).toEqual([]);
    expect(a.peek()).toBeNull();
  });

  test("a server the plugin did not start is never stopped", async () => {
    const acct = account(5000);
    const a = acct.profile("A");
    expect(await a.stop(0)).toBeNull();
    expect(acct.killed).toEqual([]);
  });

  test("doubt about other profiles keeps the server", async () => {
    const killed: number[] = [];
    const record = { pid: 4140, startedAt: "2026-12-27T10:00:00.000Z" };
    const kept: string[] = [];
    expect(
      await releaseOwnedMuxServer({
        store: null,
        shared: { get: () => record, set: () => undefined },
        livePids: () => [4140],
        otherUsers: () => null,
        panesLeft: () => 0,
        kill: (pid) => {
          killed.push(pid);
          return true;
        },
        onKeep: (reason) => kept.push(reason),
      }),
    ).toBeNull();
    expect(killed).toEqual([]);
    expect(kept).toEqual([
      "could not tell whether other agent profiles use it",
    ]);
  });

  test("a shared record whose server is gone is marked released", async () => {
    let shared: SharedMuxRecord | null = {
      pid: 4140,
      startedAt: "2026-12-27T10:00:00.000Z",
    };
    expect(
      await releaseOwnedMuxServer({
        store: null,
        shared: {
          get: () => shared,
          set: (r) => {
            shared = r;
          },
        },
        livePids: () => [],
        panesLeft: () => 0,
        kill: () => {
          throw new Error("must not kill");
        },
        now: () => "T",
      }),
    ).toBeNull();
    expect(shared).toEqual({
      pid: 4140,
      startedAt: "2026-12-27T10:00:00.000Z",
      releasedAt: "T",
    });
  });

  test("a newer record another profile wrote right after the stop is kept", async () => {
    // Between the kill and the release mark another profile started a new
    // server and wrote its record: the mark must not overwrite it.
    let shared: SharedMuxRecord | null = {
      pid: 4140,
      startedAt: "2026-12-27T10:00:00.000Z",
    };
    const fresh = { pid: 5150, startedAt: "2026-12-27T12:00:01.000Z" };
    expect(
      await releaseOwnedMuxServer({
        store: null,
        shared: {
          get: () => shared,
          set: (r) => {
            shared = r;
          },
        },
        livePids: () => [4140],
        otherUsers: () => 0,
        panesLeft: () => 0,
        kill: () => {
          shared = fresh;
          return true;
        },
        now: () => "T",
      }),
    ).toBe("wezterm-mux-server (PID 4140)");
    expect(shared).toEqual(fresh);
  });

  test("a server that would not stop keeps both records", async () => {
    const acct = account(null);
    const a = acct.profile("A");
    a.started(4140);
    const result = await releaseOwnedMuxServer({
      store: a.store,
      shared: { get: () => acct.shared(), set: () => undefined },
      livePids: () => [4140],
      otherUsers: () => 0,
      panesLeft: () => 0,
      kill: () => false,
    });
    expect(result).toBeNull();
    expect(a.peek()?.pid).toBe(4140);
    expect(acct.shared()?.releasedAt).toBeUndefined();
  });
});
