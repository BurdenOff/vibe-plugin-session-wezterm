import { afterEach, describe, expect, it } from "bun:test";
import { createServer, type Server } from "node:net";

import { describeServeFailure } from "../src/attach.js";
import {
  PORT_IN_USE_EXIT_CODE,
  exitedForPortInUse,
  isTerminalPortFree,
  pickTerminalPort,
  portAnswers,
  terminalStartReason,
} from "../src/terminal-port.js";

const servers: Server[] = [];

/** A listener on 127.0.0.1 only, like another profile's pane server. */
function listenLoopback(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    servers.push(server);
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("no address"));
    });
  });
}

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});

describe("isTerminalPortFree (BOFF-35861)", () => {
  it("reports a port held on 127.0.0.1 by another process as taken", async () => {
    const port = await listenLoopback();
    expect(await portAnswers("127.0.0.1", port)).toBe(true);
    expect(await isTerminalPortFree("127.0.0.1", port)).toBe(false);
  });

  it("reports a closed port as free", async () => {
    const port = await listenLoopback();
    const server = servers.pop();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    expect(await isTerminalPortFree("127.0.0.1", port)).toBe(true);
  });
});

describe("pickTerminalPort (BOFF-35861)", () => {
  it("skips a port another profile listens on even when a wildcard bind would succeed", async () => {
    // On Windows the wildcard probe succeeds while 127.0.0.1:7881 is held by
    // the default profile's pane server; only the answer on the loopback
    // port shows that it is taken.
    const loopbackListeners = new Set([7881]);
    const checked: number[] = [];
    const port = await pickTerminalPort({
      start: 7881,
      range: 10,
      exclude: new Set(),
      isFree: async (candidate) => {
        checked.push(candidate);
        return !loopbackListeners.has(candidate);
      },
    });
    expect(port).toBe(7882);
    expect(checked).toEqual([7881, 7882]);
  });

  it("never re-picks ports this profile handed out or already tried", async () => {
    const port = await pickTerminalPort({
      start: 7881,
      range: 10,
      exclude: new Set([7881, 7882, 7884]),
      isFree: async () => true,
    });
    expect(port).toBe(7883);
  });

  it("says plainly when every port in the range is taken", async () => {
    await expect(
      pickTerminalPort({
        start: 7881,
        range: 3,
        exclude: new Set(),
        isFree: async () => false,
      }),
    ).rejects.toThrow(
      "No free port for a terminal server between 7881 and 7883",
    );
  });
});

describe("terminal start failures (BOFF-35861)", () => {
  it("recognises a taken port from the exit code or from the error text", () => {
    expect(exitedForPortInUse(PORT_IN_USE_EXIT_CODE, "")).toBe(true);
    expect(
      exitedForPortInUse(
        1,
        "error: Failed to start server. Is port 7881 in use?",
      ),
    ).toBe(true);
    expect(
      exitedForPortInUse(1, "listen EADDRINUSE: address already in use"),
    ).toBe(true);
    expect(exitedForPortInUse(1, "error: pane 4 not found")).toBe(false);
  });

  it("recognises ttyd's bind failure on Linux as a taken port", () => {
    // Seen with ttyd 1.7.7 (libwebsockets 4.3.3) on the Linux test machine
    // when another process held the port.
    const stderr = [
      "[2026/12/26 20:53:58:5215] N: __lws_lc_tag:  ++ [vh|1|default|127.0.0.1|127.0.0.1|47917] (2)",
      "[2026/12/26 20:53:58:5216] E: [null wsi]: lws_socket_bind: ERROR on binding fd 12 to port 47917 (-1 98)",
      "[2026/12/26 20:53:58:5216] E: [vh|1|default|127.0.0.1|127.0.0.1|47917]: lws_create_vhost: init server failed",
    ].join("\n");
    expect(exitedForPortInUse(1, stderr)).toBe(true);
    expect(
      exitedForPortInUse(
        1,
        "[2026/12/26 20:53:58:5216] E: lws_create_context: failed to create vhost",
      ),
    ).toBe(false);
  });

  it("drops bundled source lines and stack frames from the reason", () => {
    const stderr = [
      '186 |   <meta charset="utf-8">',
      '187 | <div id="copied" hidden>Copied</div>',
      "                ^",
      "error: Failed to start server. Is port 7881 in use?",
      ' syscall: "listen",',
      "      at startPaneServer (C:\\Users\\x\\dist\\attach.js:187:3)",
      "",
      "Bun v1.4.4 (Windows x64)",
    ].join("\r\n");
    const reason = terminalStartReason(stderr);
    expect(reason).toBe("error: Failed to start server. Is port 7881 in use?");
    expect(reason).not.toContain("<div");
  });

  it("falls back to a plain note when the server wrote nothing", () => {
    expect(terminalStartReason("")).toBe("no error output");
  });

  it("the pane server exits with its own code when its port is taken", () => {
    const inUse = Object.assign(
      new Error("Failed to start server. Is port 7881 in use?"),
      { code: "EADDRINUSE" },
    );
    expect(describeServeFailure(inUse, 7881)).toEqual({
      message: "error: port 7881 is already in use on this machine",
      exitCode: PORT_IN_USE_EXIT_CODE,
    });
    expect(describeServeFailure(new Error("bad pane\nstack"), 7881)).toEqual({
      message: "error: bad pane",
      exitCode: 1,
    });
  });
});
