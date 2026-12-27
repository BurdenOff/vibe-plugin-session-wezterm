import { afterEach, describe, expect, it } from "bun:test";

import { WeztermSessionProvider } from "../src/index.js";

describe("BOFF-25784: getScrollback reads above the screen", () => {
  const originalSpawnSync = Bun.spawnSync;
  afterEach(() => {
    Bun.spawnSync = originalSpawnSync;
  });

  it("asks get-text for N scrollback rows and returns the last N lines", async () => {
    const provider = new WeztermSessionProvider();
    const session = {
      id: "scroll01",
      name: "scroll",
      status: "active",
      provider: "session-wezterm",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      metadata: { weztermPaneId: 9, weztermWorkspace: "vibe-scroll01" },
    };
    (provider as unknown as { sessionsStore: unknown }).sessionsStore = {
      async get() {
        return [session];
      },
      async set() {},
    };
    const calls: string[][] = [];
    const rows = [
      ...Array.from({ length: 40 }, (_, i) => String(i + 1)),
      "SEQ_DONE_42",
      "> ",
    ];
    Bun.spawnSync = ((cmd: string[]) => {
      calls.push(cmd);
      return {
        exitCode: 0,
        stdout: Buffer.from(rows.join("\n")),
        stderr: Buffer.from(""),
      } as ReturnType<typeof Bun.spawnSync>;
    }) as typeof Bun.spawnSync;

    const out = await provider.getScrollback("scroll01", 60);
    const getText = calls.find((c) => c.includes("get-text"));
    expect(getText).toBeDefined();
    expect(getText).toContain("--start-line=-60");
    expect(getText).toContain("9");
    expect(out.split("\n")[0]).toBe("1");
    expect(out.split("\n")).toContain("SEQ_DONE_42");

    const last = await provider.getScrollback("scroll01", 2);
    expect(last).toBe("SEQ_DONE_42\n>");
  });
});
