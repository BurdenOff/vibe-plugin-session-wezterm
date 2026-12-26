import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  PDU_ERROR_RESPONSE,
  PDU_RESIZE,
  PDU_UNIT_RESPONSE,
  PaneSizer,
  decodeFrames,
  encodeResizeFrame,
  errorResponseText,
  leb128,
  resizePane,
} from "../src/pane-resize.js";
import type { ResizeResult } from "../src/pane-resize.js";
import type { PaneTarget } from "../src/pane-cli.js";
import type { ViewSize } from "../src/pane-view.js";

function only<T>(items: T[]): T {
  const [item] = items;
  if (item === undefined || items.length !== 1) throw new Error("want one");
  return item;
}

/** A frame as the mux server writes it. */
function frame(serial: number, ident: number, data: number[] = []): number[] {
  const head = [...leb128(serial), ...leb128(ident)];
  return [...leb128(head.length + data.length), ...head, ...data];
}

describe("BOFF-33846: wezterm mux protocol encoding", () => {
  it("writes unsigned leb128", () => {
    expect(leb128(0)).toEqual([0]);
    expect(leb128(127)).toEqual([127]);
    expect(leb128(128)).toEqual([0x80, 0x01]);
    expect(leb128(300)).toEqual([0xac, 0x02]);
    expect(leb128(1n << 63n)).toHaveLength(10);
    expect(() => leb128(-1)).toThrow(RangeError);
  });

  it("encodes a Resize request exactly like the wezterm codec", () => {
    // tab 3, pane 7, 30 rows x 120 cols, 960x480 px, 96 dpi, serial 5.
    const bytes = encodeResizeFrame(5, 3, 7, { cols: 120, rows: 30 });
    const payload = [3, 7, 30, 120, ...leb128(960), ...leb128(480), 96];
    expect([...bytes]).toEqual([2 + payload.length, 5, PDU_RESIZE, ...payload]);
    const { frames, rest } = decodeFrames(bytes);
    expect(rest).toHaveLength(0);
    expect(frames).toEqual([
      {
        serial: 5,
        ident: PDU_RESIZE,
        compressed: false,
        data: Uint8Array.from(payload),
      },
    ]);
  });

  it("splits several frames and keeps an incomplete tail", () => {
    const one = frame(1, 54, [9, 9]);
    const two = frame(5, PDU_UNIT_RESPONSE);
    const all = Uint8Array.from([...one, ...two]);
    const partial = decodeFrames(all.slice(0, one.length + 1));
    expect(partial.frames.map((f) => f.serial)).toEqual([1]);
    expect([...partial.rest]).toEqual([two[0]]);
    const full = decodeFrames(all);
    expect(full.frames.map((f) => [f.serial, f.ident])).toEqual([
      [1, 54],
      [5, PDU_UNIT_RESPONSE],
    ]);
    // A length byte whose value has not fully arrived waits too.
    expect(decodeFrames(Uint8Array.from([0x80])).frames).toEqual([]);
  });

  it("reads the compressed flag and rejects nonsense lengths", () => {
    const compressedLen = leb128((1n << 63n) | 3n);
    const decoded = decodeFrames(
      Uint8Array.from([...compressedLen, 2, PDU_ERROR_RESPONSE, 0xff]),
    );
    const compressed = only(decoded.frames);
    expect(compressed.compressed).toBe(true);
    expect(errorResponseText(compressed)).toBe(
      "wezterm-mux-server refused the resize",
    );
    // Length 1 cannot hold a serial and an id of one byte each.
    expect(() => decodeFrames(Uint8Array.from([1, 0x80, 0x80]))).toThrow(
      /malformed/,
    );
    expect(() =>
      decodeFrames(
        Uint8Array.from([
          0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
        ]),
      ),
    ).toThrow(/too large/);
  });

  it("reads the message of an ErrorResponse", () => {
    const text = [...new TextEncoder().encode("no such pane 7")];
    const f = only(
      decodeFrames(
        Uint8Array.from(frame(2, PDU_ERROR_RESPONSE, [text.length, ...text])),
      ).frames,
    );
    expect(errorResponseText(f)).toBe("no such pane 7");
    const empty = only(
      decodeFrames(Uint8Array.from(frame(2, PDU_ERROR_RESPONSE))).frames,
    );
    expect(errorResponseText(empty)).toBe(
      "wezterm-mux-server refused the resize",
    );
  });
});

describe("BOFF-33846: PaneSizer follows the wanted size", () => {
  const target: PaneTarget = { paneId: 4, wezterm: "wezterm" };

  function recorder(results: ResizeResult[] = []) {
    const calls: Array<{ tabId: number; size: ViewSize }> = [];
    const resize = (_t: PaneTarget, tabId: number, size: ViewSize) => {
      calls.push({ tabId, size });
      return Promise.resolve(results.shift() ?? { ok: true });
    };
    return { calls, resize };
  }

  it("does nothing until a size is wanted, the tab is known and the size differs", async () => {
    const { calls, resize } = recorder();
    const sizer = new PaneSizer(target, resize);
    expect(await sizer.sync({ tabId: 1, cols: 120, rows: 30 })).toBe(false);
    sizer.want({ cols: 120, rows: 30 });
    expect(await sizer.sync({ tabId: 1, cols: 120, rows: 30 })).toBe(false);
    sizer.want({ cols: 100, rows: 40 });
    expect(await sizer.sync({ tabId: undefined, cols: 120, rows: 30 })).toBe(
      false,
    );
    expect(calls).toEqual([]);
    expect(await sizer.sync({ tabId: 1, cols: 120, rows: 30 })).toBe(true);
    expect(calls).toEqual([{ tabId: 1, size: { cols: 100, rows: 40 } }]);
  });

  it("sends an accepted size once, and again after claim()", async () => {
    const { calls, resize } = recorder();
    const sizer = new PaneSizer(target, resize);
    sizer.want({ cols: 90, rows: 20 });
    expect(await sizer.sync({ tabId: 2, cols: 120, rows: 30 })).toBe(true);
    // The server reports another size (another client changed it): not
    // fought over until this viewer is used again.
    expect(await sizer.sync({ tabId: 2, cols: 80, rows: 24 })).toBe(false);
    sizer.want({ cols: 90, rows: 20 });
    expect(await sizer.sync({ tabId: 2, cols: 80, rows: 24 })).toBe(false);
    sizer.claim();
    expect(await sizer.sync({ tabId: 2, cols: 80, rows: 24 })).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("runs one resize at a time", async () => {
    let release: (r: ResizeResult) => void = () => undefined;
    let count = 0;
    const sizer = new PaneSizer(target, () => {
      count++;
      return new Promise<ResizeResult>((resolve) => {
        release = resolve;
      });
    });
    sizer.want({ cols: 50, rows: 10 });
    const first = sizer.sync({ tabId: 0, cols: 120, rows: 30 });
    expect(await sizer.sync({ tabId: 0, cols: 120, rows: 30 })).toBe(false);
    release({ ok: true });
    expect(await first).toBe(true);
    expect(count).toBe(1);
  });

  it("gives up after repeated failures, says why once, and retries for a new size", async () => {
    const errors: string[] = [];
    const fail: ResizeResult = { ok: false, reason: "no such pane 4" };
    const { calls, resize } = recorder([fail, fail, fail]);
    const sizer = new PaneSizer(target, resize, (r) => errors.push(r), 3);
    sizer.want({ cols: 70, rows: 20 });
    for (let i = 0; i < 5; i++) {
      expect(await sizer.sync({ tabId: 1, cols: 120, rows: 30 })).toBe(false);
    }
    expect(calls).toHaveLength(3);
    expect(errors).toEqual([
      "Could not resize the WezTerm pane (no such pane 4); the terminal keeps its current size.",
    ]);
    sizer.want({ cols: 71, rows: 20 });
    expect(await sizer.sync({ tabId: 1, cols: 120, rows: 30 })).toBe(true);
  });
});

// A stand-in for `wezterm cli --no-auto-start proxy`: reads the request
// frame and answers as FAKE_PROXY_MODE says.
const FAKE_PROXY = `#!/usr/bin/env bun
const mode = process.env.FAKE_PROXY_MODE ?? "ok";
if (process.argv[2] !== "cli" || process.argv[3] !== "--no-auto-start" || process.argv[4] !== "proxy") process.exit(3);
if (mode === "exit") process.exit(1);
const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(...chunk);
  if (chunks.length > 0 && chunks.length >= chunks[0] + 1) break;
}
const serial = chunks[1];
if (process.env.FAKE_PROXY_RECORD) await Bun.write(process.env.FAKE_PROXY_RECORD, JSON.stringify(chunks));
const out = [];
// An unrelated notification first (serial 0), as the server may send.
out.push(3, 0, 54, 1);
if (mode === "ok") out.push(2, serial, 10);
if (mode === "error") out.push(6, serial, 0, 3, 98, 97, 100);
if (mode === "odd") out.push(2, serial, 99);
if (mode !== "silent") process.stdout.write(Uint8Array.from(out));
await Bun.sleep(mode === "silent" ? 60000 : 2000);
`;

describe.skipIf(process.platform === "win32")(
  "BOFF-33846: resizePane through wezterm cli proxy",
  () => {
    const dirs: string[] = [];
    const orig = {
      mode: process.env.FAKE_PROXY_MODE,
      record: process.env.FAKE_PROXY_RECORD,
    };
    afterEach(() => {
      for (const d of dirs.splice(0))
        rmSync(d, { recursive: true, force: true });
      for (const [key, value] of [
        ["FAKE_PROXY_MODE", orig.mode],
        ["FAKE_PROXY_RECORD", orig.record],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    function fake(mode: string) {
      const dir = mkdtempSync(join(tmpdir(), "fake-wez-proxy-"));
      dirs.push(dir);
      const bin = join(dir, "wezterm");
      writeFileSync(bin, FAKE_PROXY);
      chmodSync(bin, 0o755);
      process.env.FAKE_PROXY_MODE = mode;
      process.env.FAKE_PROXY_RECORD = join(dir, "request.json");
      return { bin, record: join(dir, "request.json") };
    }

    it("sends the Resize frame and resolves ok on UnitResponse", async () => {
      const { bin, record } = fake("ok");
      expect(
        await resizePane({ paneId: 7, wezterm: bin }, 3, {
          cols: 100,
          rows: 40,
        }),
      ).toEqual({ ok: true });
      const sent = JSON.parse(await Bun.file(record).text()) as number[];
      expect(sent[2]).toBe(PDU_RESIZE);
      expect(sent.slice(3, 7)).toEqual([3, 7, 40, 100]);
    });

    it("reports the server's error message", async () => {
      const { bin } = fake("error");
      expect(
        await resizePane({ paneId: 7, wezterm: bin }, 3, { cols: 10, rows: 5 }),
      ).toEqual({ ok: false, reason: "bad" });
    });

    it("reports an unexpected reply and a proxy that ends early", async () => {
      expect(
        await resizePane({ paneId: 1, wezterm: fake("odd").bin }, 0, {
          cols: 10,
          rows: 5,
        }),
      ).toEqual({ ok: false, reason: "unexpected reply 99" });
      expect(
        await resizePane({ paneId: 1, wezterm: fake("exit").bin }, 0, {
          cols: 10,
          rows: 5,
        }),
      ).toEqual({
        ok: false,
        reason: "wezterm cli proxy ended before answering",
      });
    });

    it("reports a missing wezterm program", async () => {
      const result = await resizePane(
        { paneId: 1, wezterm: join(tmpdir(), "no-such-wezterm-33846") },
        0,
        { cols: 10, rows: 5 },
      );
      expect(result.ok).toBe(false);
    });
  },
);
