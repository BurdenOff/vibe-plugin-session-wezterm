/**
 * BOFF-35909: the plugin's stop hook for every reason the agent gives.
 * `vibe stop` now reaches the plugin on Windows as well (the agent asks the
 * daemon to stop instead of ending it). The agent hands this plugin
 * `reload` for `vibe stop`, because the plugin does not declare
 * `stopReasons: ["stop"]`; a plugin that declares it gets `stop`. This
 * plugin takes the same path for every reason, so each reason is tested.
 * Each reason ends only what this provider started: its ttyd servers, and its own
 * mux server when no session's pane is left (that rule is tested in
 * mux-owner.test.ts). No reason ends a session.
 */
import { describe, expect, mock, test } from "bun:test";

import { WeztermSessionProvider, createPlugin } from "../src/index.js";

interface Internals {
  ttydPids: Map<string, number>;
  ttydPorts: Map<string, number>;
  muxStore: { get: () => Promise<null>; delete: () => Promise<void> } | null;
  terminalsStore: { delete: () => Promise<void> } | null;
  stopTerminal: (sessionId: string) => Promise<void>;
}

function providerWithOwnTerminal() {
  const provider = new WeztermSessionProvider();
  const internals = provider as unknown as Internals;
  const stopped: string[] = [];
  let muxChecks = 0;
  let terminalsCleared = 0;
  internals.ttydPids.set("s-1", 4321);
  internals.ttydPorts.set("s-1", 7881);
  internals.stopTerminal = async (sessionId: string) => {
    stopped.push(sessionId);
  };
  internals.muxStore = {
    // No server recorded as this plugin's own: nothing to release, and the
    // check itself shows that the release step ran.
    get: async () => {
      muxChecks++;
      return null;
    },
    delete: async () => undefined,
  };
  internals.terminalsStore = {
    delete: async () => {
      terminalsCleared++;
    },
  };
  return {
    provider,
    stopped,
    muxChecks: () => muxChecks,
    terminalsCleared: () => terminalsCleared,
  };
}

describe("WeztermSessionProvider.shutdown for each stop reason", () => {
  for (const context of [
    { reason: "stop" },
    { reason: "shutdown" },
    { reason: "reload" },
    undefined,
  ]) {
    test(`${context?.reason ?? "no reason"}: stops its own terminals and checks its own mux server`, async () => {
      const t = providerWithOwnTerminal();
      await t.provider.shutdown(context);
      expect(t.stopped).toEqual(["s-1"]);
      expect(t.muxChecks()).toBe(1);
      expect(t.terminalsCleared()).toBe(1);
    });
  }

  test("a stop with nothing started by this provider ends nothing", async () => {
    const provider = new WeztermSessionProvider();
    const internals = provider as unknown as Internals;
    const stopTerminal = mock(async () => undefined);
    internals.stopTerminal = stopTerminal;
    await provider.shutdown({ reason: "stop" });
    expect(stopTerminal).not.toHaveBeenCalled();
  });
});

describe("the plugin's stop hook passes the agent's reason on", () => {
  for (const reason of ["stop", "shutdown", "reload"] as const) {
    test(reason, async () => {
      const original = WeztermSessionProvider.prototype.shutdown;
      const seen: unknown[] = [];
      WeztermSessionProvider.prototype.shutdown = async function (context) {
        seen.push(context);
      };
      try {
        const plugin = createPlugin({} as Parameters<typeof createPlugin>[0]);
        // An agent before BOFF-35909 types the reason as the SDK's; the
        // new `stop` arrives at run time either way.
        const stop = plugin.onServerStop as (ctx?: {
          reason: string;
        }) => Promise<void>;
        await stop({ reason });
        expect(seen).toEqual([{ reason }]);
      } finally {
        WeztermSessionProvider.prototype.shutdown = original;
      }
    });
  }
});

describe("stopContextOf", () => {
  test("reads the agent's reason and ignores anything else", async () => {
    const { stopContextOf } = await import("../src/index.js");
    expect(stopContextOf({ reason: "stop" })).toEqual({ reason: "stop" });
    expect(stopContextOf({ reason: 3 })).toBeUndefined();
    expect(stopContextOf({ logger: {} })).toBeUndefined();
    expect(stopContextOf(undefined)).toBeUndefined();
    expect(stopContextOf(null)).toBeUndefined();
  });
});
