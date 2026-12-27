/**
 * BOFF-36143: the provider registers itself among the account's running
 * agent profiles and leaves again on every stop, and it shares the record
 * of a server it starts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WeztermSessionProvider } from "../src/index.js";

interface Internals {
  joinMuxUsers: () => void;
  muxStore: null;
  terminalsStore: null;
}

let stateHome = "";
let saved: string | undefined;

beforeEach(() => {
  stateHome = mkdtempSync(join(tmpdir(), "mux-users-provider-"));
  saved = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateHome;
});

afterEach(() => {
  if (saved === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = saved;
  rmSync(stateHome, { recursive: true, force: true });
});

const usersDir = () => join(stateHome, "vibe-wezterm-mux", "users");

describe("the provider among the account's agent profiles", () => {
  test("one marker per running instance, gone after the stop", async () => {
    if (process.platform === "win32") return;
    const provider = new WeztermSessionProvider();
    const internals = provider as unknown as Internals;
    internals.joinMuxUsers();
    // A second init without a stop replaces the marker instead of leaving
    // one behind that would keep the server forever.
    internals.joinMuxUsers();
    const markers = readdirSync(usersDir());
    expect(markers).toHaveLength(1);
    expect(markers[0]?.startsWith(`${process.pid}-`)).toBe(true);

    const other = new WeztermSessionProvider();
    (other as unknown as Internals).joinMuxUsers();
    expect(readdirSync(usersDir())).toHaveLength(2);

    await provider.shutdown({ reason: "reload" });
    expect(readdirSync(usersDir())).toHaveLength(1);
    await other.shutdown({ reason: "stop" });
    expect(readdirSync(usersDir())).toHaveLength(0);
  });

  test("a shared record whose server no longer runs is marked released on stop", async () => {
    if (process.platform === "win32") return;
    const provider = new WeztermSessionProvider();
    const internals = provider as unknown as Internals;
    internals.joinMuxUsers();
    // A PID that runs no wezterm-mux-server: the recorded server is gone.
    const owner = join(stateHome, "vibe-wezterm-mux", "owner.json");
    await Bun.write(
      owner,
      JSON.stringify({ pid: 2147483646, startedAt: new Date().toISOString() }),
    );
    await provider.shutdown({ reason: "stop" });
    const after = JSON.parse(readFileSync(owner, "utf8")) as {
      releasedAt?: string;
    };
    expect(typeof after.releasedAt).toBe("string");
  });
});
