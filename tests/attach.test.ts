import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";

import { parseAttachArgs, runAttach } from "../src/attach.js";

describe("BOFF-33846: attach bridge arguments", () => {
  it("reads the pane id and the wezterm path", () => {
    expect(
      parseAttachArgs(["--pane", "7", "--wezterm", "/opt/wez"], {}),
    ).toEqual({
      paneId: 7,
      wezterm: "/opt/wez",
    });
  });

  it("falls back to VIBE_WEZTERM_BIN, then to wezterm on PATH", () => {
    expect(
      parseAttachArgs(["--pane", "0"], {
        VIBE_WEZTERM_BIN: "C:\\W\\wezterm.exe",
      }).wezterm,
    ).toBe("C:\\W\\wezterm.exe");
    expect(parseAttachArgs(["--pane", "3"], {}).wezterm).toBe("wezterm");
    expect(parseAttachArgs(["--pane", "3", "--wezterm", ""], {}).wezterm).toBe(
      "wezterm",
    );
  });

  it("refuses a missing or invalid pane id with a usage line", () => {
    expect(() => parseAttachArgs([], {})).toThrow(/usage: attach --pane/);
    expect(() => parseAttachArgs(["--pane", "x"], {})).toThrow(/usage/);
    expect(() => parseAttachArgs(["--pane", "-1"], {})).toThrow(/usage/);
  });
});

/** A stand-in for `wezterm` that serves a pane from files in FAKE_WEZ_DIR. */
const FAKE_WEZTERM = `#!/bin/sh
d="$FAKE_WEZ_DIR"
# The bridge must never let wezterm start a second mux server.
[ "$2" = "--no-auto-start" ] || exit 3
case "$3" in
  list) [ -f "$d/list-fails" ] && exit 1; cat "$d/list.json" ;;
  get-text) cat "$d/screen.txt" ;;
  send-text) cat >> "$d/input.log" ;;
  *) exit 2 ;;
esac
`;

class FakeOutput extends EventEmitter {
  data = "";
  columns = 30;
  rows = 4;
  write(chunk: string): boolean {
    this.data += chunk;
    return true;
  }
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

describe.skipIf(process.platform === "win32")(
  "BOFF-33846: attach bridge against a pane",
  () => {
    const dirs: string[] = [];
    const origDir = process.env.FAKE_WEZ_DIR;
    afterEach(() => {
      for (const d of dirs.splice(0))
        rmSync(d, { recursive: true, force: true });
      if (origDir === undefined) delete process.env.FAKE_WEZ_DIR;
      else process.env.FAKE_WEZ_DIR = origDir;
    });

    function setup() {
      const dir = mkdtempSync(join(tmpdir(), "fake-wez-"));
      dirs.push(dir);
      const bin = join(dir, "wezterm");
      writeFileSync(bin, FAKE_WEZTERM);
      chmodSync(bin, 0o755);
      process.env.FAKE_WEZ_DIR = dir;
      const pane = (id: number) =>
        JSON.stringify([
          {
            pane_id: id,
            cursor_x: 2,
            cursor_y: 1,
            cursor_visibility: "Visible",
            size: { rows: 4, cols: 30 },
          },
        ]);
      writeFileSync(join(dir, "list.json"), pane(5));
      writeFileSync(
        join(dir, "screen.txt"),
        "older\r\n$ echo hi\r\nhi\r\n$ \r\n\r\n\x1b[0m\n",
      );
      return { dir, bin, pane };
    }

    it("shows the pane, types into it, and ends when the pane ends", async () => {
      const { dir, bin, pane } = setup();
      const input = new PassThrough();
      const output = new FakeOutput();
      const done = runAttach({ paneId: 5, wezterm: bin }, { input, output });

      await until(() => output.data.includes("$ echo hi"));
      expect(output.data).toContain("hi");

      input.write("ls\r");
      await until(
        () =>
          existsSync(join(dir, "input.log")) &&
          readFileSync(join(dir, "input.log"), "utf8") === "ls\r",
      );

      // The viewer is resized: the next frame redraws for the new size.
      output.columns = 40;
      output.emit("resize");

      // The pane goes away (session ended in the CLI or the app).
      writeFileSync(join(dir, "list.json"), pane(6));
      expect(await done).toBe(0);
      expect(output.data).toContain("This VibeControls session has ended");
    });

    it("stops when the viewer disconnects", async () => {
      const { bin } = setup();
      const input = new PassThrough();
      const output = new FakeOutput();
      const done = runAttach({ paneId: 5, wezterm: bin }, { input, output });
      await until(() => output.data.includes("$ echo hi"));
      input.end();
      input.resume();
      expect(await done).toBe(0);
    });

    it("explains what to do when the mux server stops answering", async () => {
      const { dir, bin } = setup();
      writeFileSync(join(dir, "list-fails"), "");
      const input = new PassThrough();
      const output = new FakeOutput();
      expect(
        await runAttach({ paneId: 5, wezterm: bin }, { input, output }),
      ).toBe(1);
      expect(output.data).toContain("wezterm-mux-server is not answering");
      expect(output.data).toContain("vibe restart");
    }, 15_000);

    it("treats a missing wezterm program like a mux that does not answer", async () => {
      const dir = mkdtempSync(join(tmpdir(), "no-wez-"));
      dirs.push(dir);
      const output = new FakeOutput();
      const code = await runAttach(
        { paneId: 1, wezterm: join(dir, "missing-wezterm") },
        { input: new PassThrough(), output },
      );
      expect(code).toBe(1);
      expect(output.data).toContain(
        "Lost the connection to the WezTerm session",
      );
    }, 15_000);
  },
);
