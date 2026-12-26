/**
 * WezTerm sessions have no mouse mode switch (BOFF-35863). On Windows the
 * terminal menu offered "Turn on mouse mode", the agent reported success
 * because toggleMouse answered `true`, and nothing changed. The provider now
 * tells the agent not to offer the switch and reports the real state.
 */
import { describe, expect, it } from "bun:test";

import { WeztermSessionProvider } from "../src/index.js";

/**
 * The agent's rule for POST /terminal/<sid>/__vibe/mouse (vibecontrols-agent
 * src/ws/terminal.ws.ts): toggle, toggle again if the state is not the one
 * asked for, and answer 409 when the state still differs.
 */
async function agentMouseRequest(
  provider: WeztermSessionProvider,
  enabled: boolean,
): Promise<{ status: number; mouseEnabled?: boolean }> {
  let state = await provider.toggleMouse("sess0001");
  if (state !== enabled) state = await provider.toggleMouse("sess0001");
  if (state !== enabled) return { status: 409 };
  return { status: 200, mouseEnabled: state };
}

describe("mouse mode on WezTerm sessions (BOFF-35863)", () => {
  it("does not ask the agent to offer a mouse mode switch", () => {
    const provider = new WeztermSessionProvider();
    expect(provider.getCapabilities().features.mouse).toBe(false);
  });

  it("never reports that mouse mode was turned on", async () => {
    const provider = new WeztermSessionProvider();
    expect(await provider.toggleMouse("sess0001")).toBe(false);
    expect(await provider.toggleMouse("sess0001")).toBe(false);
    expect(await agentMouseRequest(provider, true)).toEqual({ status: 409 });
    expect(await agentMouseRequest(provider, false)).toEqual({
      status: 200,
      mouseEnabled: false,
    });
  });
});
