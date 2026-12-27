/**
 * A full teardown stops only the wezterm-mux-server this plugin started, and
 * only once no panes are left in it (BOFF-33848).
 */
import { describe, expect, test } from "bun:test";

import {
  type MuxOwnerRecord,
  type MuxPane,
  currentWindowsAccount,
  isServerStartupPane,
  listMuxServerPids,
  ownedMuxPid,
  panesBesidesStartup,
  parseMuxPanes,
  pickStartedMuxPid,
  releaseOwnedMuxServer,
  stopOwnedMuxServer,
  waitForStartupPane,
} from "../src/mux-owner.js";

describe("listMuxServerPids", () => {
  test("reads tasklist CSV on Windows", () => {
    const seen: string[][] = [];
    const pids = listMuxServerPids(
      "win32",
      (cmd) => {
        seen.push(cmd);
        return [
          '"wezterm-mux-server.exe","4120","Console","1","21,400 K"',
          '"WEZTERM-MUX-SERVER.EXE","4188","Console","1","9,100 K"',
          '"wezterm-gui.exe","5000","Console","1","50,000 K"',
          "INFO: No tasks are running which match the specified criteria.",
          "",
        ].join("\r\n");
      },
      "BOX\\me",
    );
    expect(pids).toEqual([4120, 4188]);
    expect(seen[0]?.[0]).toBe("tasklist.exe");
    expect(seen[0]).toContain("IMAGENAME eq wezterm-mux-server.exe");
  });

  test("lists only this account's servers on Windows (BOFF-35909)", () => {
    // An elevated agent sees every account's processes; a teardown must
    // never be able to pick another account's server.
    const seen: string[][] = [];
    listMuxServerPids(
      "win32",
      (cmd) => {
        seen.push(cmd);
        return "";
      },
      "EC2AMAZ-1\\wse1",
    );
    const cmd = seen[0] ?? [];
    const filters = cmd.flatMap((arg, i) =>
      cmd[i - 1] === "/FI" ? [arg] : [],
    );
    expect(filters).toEqual([
      "IMAGENAME eq wezterm-mux-server.exe",
      "USERNAME eq EC2AMAZ-1\\wse1",
    ]);
  });

  test("lists nothing on Windows when the account is unknown", () => {
    let called = false;
    expect(
      listMuxServerPids(
        "win32",
        () => {
          called = true;
          return '"wezterm-mux-server.exe","4120","Console","1","21,400 K"';
        },
        null,
      ),
    ).toEqual([]);
    expect(called).toBe(false);
  });

  test("names the Windows account as DOMAIN\\user", () => {
    expect(currentWindowsAccount({ USERNAME: "wse1", USERDOMAIN: "BOX" })).toBe(
      "BOX\\wse1",
    );
    expect(currentWindowsAccount({ USERNAME: "wse1" })).toBe("wse1");
    expect(currentWindowsAccount({ USERDOMAIN: "BOX" })).toBeNull();
    expect(currentWindowsAccount({ USERNAME: "  " })).toBeNull();
  });

  test("uses pgrep with the 15-character name on Linux", () => {
    const seen: string[][] = [];
    const pids = listMuxServerPids("linux", (cmd) => {
      seen.push(cmd);
      return "311\n412\n";
    });
    expect(pids).toEqual([311, 412]);
    expect(seen[0]?.[0]).toBe("pgrep");
    expect(seen[0]?.at(-1)).toBe("wezterm-mux-ser");
  });

  test("uses the full name on macOS", () => {
    let last: string[] = [];
    listMuxServerPids("darwin", (cmd) => {
      last = cmd;
      return "";
    });
    expect(last.at(-1)).toBe("wezterm-mux-server");
  });

  test("is empty when the command fails", () => {
    expect(listMuxServerPids("linux", () => null)).toEqual([]);
    expect(listMuxServerPids("win32", () => null, "BOX\\me")).toEqual([]);
  });
});

describe("pickStartedMuxPid", () => {
  test("is the one server that did not run before", () => {
    expect(pickStartedMuxPid([], [900])).toBe(900);
    expect(pickStartedMuxPid([10], [10, 900])).toBe(900);
  });

  test("is null when it is not certain", () => {
    expect(pickStartedMuxPid([10], [10])).toBeNull();
    expect(pickStartedMuxPid([], [900, 901])).toBeNull();
    expect(pickStartedMuxPid([], [])).toBeNull();
  });
});

describe("stopOwnedMuxServer", () => {
  const record = { pid: 900, startedAt: "2026-12-24T20:00:00.000Z" };

  test("stops the server this plugin started once no panes are left", () => {
    const killed: number[] = [];
    expect(
      stopOwnedMuxServer({
        record,
        livePids: [10, 900],
        panesLeft: 0,
        kill: (pid) => {
          killed.push(pid);
          return true;
        },
      }),
    ).toBe("wezterm-mux-server (PID 900)");
    expect(killed).toEqual([900]);
  });

  test("leaves a server it did not start, one with the user's panes, and a reused PID", () => {
    const kill = () => {
      throw new Error("must not kill");
    };
    expect(
      stopOwnedMuxServer({ record: null, livePids: [10], panesLeft: 0, kill }),
    ).toBeNull();
    expect(
      stopOwnedMuxServer({ record, livePids: [900], panesLeft: 2, kill }),
    ).toBeNull();
    expect(
      stopOwnedMuxServer({ record, livePids: [10], panesLeft: 0, kill }),
    ).toBeNull();
  });

  test("reports nothing when the server would not stop", () => {
    expect(
      stopOwnedMuxServer({
        record,
        livePids: [900],
        panesLeft: 0,
        kill: () => false,
      }),
    ).toBeNull();
  });
});

describe("releaseOwnedMuxServer", () => {
  const record = { pid: 900, startedAt: "2026-12-24T20:00:00.000Z" };
  const memoryStore = (initial: typeof record | null) => {
    let value = initial;
    return {
      get: async () => value,
      delete: async () => {
        value = null;
        return true;
      },
      peek: () => value,
    };
  };
  const mustNotKill = () => {
    throw new Error("must not kill");
  };

  test("stops an idle server this plugin started and forgets it", async () => {
    const store = memoryStore(record);
    const killed: number[] = [];
    expect(
      await releaseOwnedMuxServer({
        store,
        livePids: () => [10, 900],
        panesLeft: () => 0,
        kill: (pid) => {
          killed.push(pid);
          return true;
        },
      }),
    ).toBe("wezterm-mux-server (PID 900)");
    expect(killed).toEqual([900]);
    expect(store.peek()).toBeNull();
  });

  test("keeps the server while panes are open or the mux cannot be asked", async () => {
    const store = memoryStore(record);
    expect(
      await releaseOwnedMuxServer({
        store,
        livePids: () => [900],
        panesLeft: () => 3,
        kill: mustNotKill,
      }),
    ).toBeNull();
    expect(
      await releaseOwnedMuxServer({
        store,
        livePids: () => [900],
        panesLeft: () => null,
        kill: mustNotKill,
      }),
    ).toBeNull();
    expect(store.peek()).toEqual(record);
  });

  test("forgets a record whose server is gone, and does nothing without one", async () => {
    const store = memoryStore(record);
    expect(
      await releaseOwnedMuxServer({
        store,
        livePids: () => [10],
        panesLeft: () => 0,
        kill: mustNotKill,
      }),
    ).toBeNull();
    expect(store.peek()).toBeNull();
    expect(
      await releaseOwnedMuxServer({
        store: null,
        livePids: () => [900],
        panesLeft: () => 0,
        kill: mustNotKill,
      }),
    ).toBeNull();
  });

  test("keeps the record when the server would not stop", async () => {
    const store = memoryStore(record);
    expect(
      await releaseOwnedMuxServer({
        store,
        livePids: () => [900],
        panesLeft: () => 0,
        kill: () => false,
      }),
    ).toBeNull();
    expect(store.peek()).toEqual(record);
  });
});

describe("the server's own startup pane never keeps it running (BOFF-35909)", () => {
  // Seen on Windows: a fresh wezterm-mux-server opens pane 0 (cmd.exe in the
  // "default" workspace) by itself. Counting it as a pane left behind kept
  // the server, its OpenConsole and cmd.exe running after `vibe stop`.
  const store = (value: MuxOwnerRecord | null) => ({
    value,
    async get() {
      return this.value;
    },
    async delete() {
      this.value = null;
      return true;
    },
  });

  const startupPane: MuxPane = { paneId: 0, workspace: "default" };
  const session = (paneId: number, id = "a1b2c3d4"): MuxPane => ({
    paneId,
    workspace: `vibe-${id}`,
  });

  test("an agent stop with no sessions left stops the server and its startup pane", async () => {
    const s = store({ pid: 4140, startedAt: "t" });
    const killed: number[] = [];
    expect(
      await releaseOwnedMuxServer({
        store: s,
        livePids: () => [4140],
        panesLeft: () => panesBesidesStartup([startupPane], "win32"),
        kill: (pid) => {
          killed.push(pid);
          return true;
        },
      }),
    ).toBe("wezterm-mux-server (PID 4140)");
    expect(killed).toEqual([4140]);
    expect(s.value).toBeNull();
  });

  test("sessions survive an agent stop: their panes keep the server", async () => {
    const s = store({ pid: 4140, startedAt: "t" });
    expect(
      await releaseOwnedMuxServer({
        store: s,
        livePids: () => [4140],
        panesLeft: () =>
          panesBesidesStartup([startupPane, session(1), session(2)], "win32"),
        kill: () => {
          throw new Error("must not kill");
        },
      }),
    ).toBeNull();
    expect(s.value?.pid).toBe(4140);
  });

  test("the startup pane is told by what it is, not by when it was seen", () => {
    // Pane 0 outside a session workspace is the server's own startup pane,
    // on every platform (BOFF-36143: --daemonize opens one too).
    expect(isServerStartupPane(startupPane)).toBe(true);
    // A session that won the race for pane 0 is still a session.
    expect(isServerStartupPane(session(0))).toBe(false);
    // Another profile's session opened right after the server started.
    expect(isServerStartupPane(session(1, "ffff0000"))).toBe(false);
    // A pane the user opened in the default workspace later.
    expect(isServerStartupPane({ paneId: 5, workspace: "default" })).toBe(
      false,
    );
  });

  test("a session of another profile in the same server keeps it running", () => {
    expect(
      panesBesidesStartup([startupPane, session(1, "ffff0000")], "win32"),
    ).toBe(1);
    expect(panesBesidesStartup([session(0)], "win32")).toBe(1);
    expect(panesBesidesStartup([], "win32")).toBe(0);
    expect(panesBesidesStartup(null, "win32")).toBeNull();
  });

  test("reads panes and workspaces from wezterm cli list JSON", () => {
    expect(
      parseMuxPanes(
        JSON.stringify([
          { pane_id: 0, workspace: "default", title: "cmd.exe" },
          { pane_id: 3, workspace: "vibe-a1b2c3d4" },
          { pane_id: "7", workspace: "x" },
          { workspace: "y" },
          null,
          { pane_id: 9 },
        ]),
      ),
    ).toEqual([
      { paneId: 0, workspace: "default", ttyName: null },
      { paneId: 3, workspace: "vibe-a1b2c3d4", ttyName: null },
      { paneId: 9, workspace: "", ttyName: null },
    ]);
    // Linux and macOS name the pane's terminal device (seen on wezterm
    // 20240203 on Ubuntu 24.04).
    expect(
      parseMuxPanes(
        JSON.stringify([
          { pane_id: 0, workspace: "default", tty_name: "/dev/pts/0" },
          { pane_id: 1, workspace: "vibe-a1b2c3d4", tty_name: "" },
        ]),
      ),
    ).toEqual([
      { paneId: 0, workspace: "default", ttyName: "/dev/pts/0" },
      { paneId: 1, workspace: "vibe-a1b2c3d4", ttyName: null },
    ]);
    expect(parseMuxPanes("{}")).toBeNull();
    expect(parseMuxPanes("not json")).toBeNull();
  });

  test("after starting the server, waits for its startup pane", async () => {
    const answers: Array<MuxPane[] | null> = [null, [], [startupPane]];
    let call = 0;
    const sleeps: number[] = [];
    expect(
      await waitForStartupPane({
        listPanes: () => answers[Math.min(call++, answers.length - 1)] ?? null,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        timeoutMs: 1000,
        stepMs: 100,
      }),
    ).toBe(true);
    expect(sleeps).toEqual([100, 100]);
  });

  test("gives up waiting for a startup pane after the timeout", async () => {
    let rounds = 0;
    expect(
      await waitForStartupPane({
        listPanes: () => {
          rounds++;
          return [];
        },
        sleep: async () => {},
        timeoutMs: 1000,
        stepMs: 250,
      }),
    ).toBe(false);
    expect(rounds).toBe(4);
  });

  test("on Windows the spawned process is the server, even when another account starts one at the same time", () => {
    expect(
      ownedMuxPid({
        platform: "win32",
        spawnedPid: 4140,
        before: [10],
        after: [10, 4140, 5200],
      }),
    ).toBe(4140);
    // Without a usable spawned PID the difference is used, and only when it
    // is certain.
    expect(
      ownedMuxPid({
        platform: "win32",
        spawnedPid: undefined,
        before: [10],
        after: [10, 4140, 5200],
      }),
    ).toBeNull();
    expect(
      ownedMuxPid({
        platform: "linux",
        spawnedPid: 77,
        before: [10],
        after: [10, 900],
      }),
    ).toBe(900);
  });
});
