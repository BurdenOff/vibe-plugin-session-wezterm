/**
 * Resize a WezTerm pane to the size of the browser terminal (BOFF-33846).
 *
 * `wezterm cli` has no command that sets a pane's size: a pane in
 * wezterm-mux-server keeps the size it was spawned with until a GUI client
 * resizes it. The web terminal is not a GUI client, so without this the
 * shell kept its spawn size (120x30) whatever the viewer's window was, long
 * lines were cut off in small windows and big windows stayed half empty.
 *
 * `wezterm cli proxy` connects stdin/stdout to the mux server's socket, so
 * this module sends the mux protocol's own Resize request through it, the
 * same request the WezTerm GUI sends when its window changes size.
 *
 * Frame format (wezterm codec): leb128 length (high bit set when the payload
 * is zstd-compressed), leb128 serial, leb128 PDU id, then the payload in
 * varbincode, which writes every unsigned integer as leb128. Resize is PDU
 * 14 with { containing_tab_id, pane_id, size: { rows, cols, pixel_width,
 * pixel_height, dpi } }; the server answers UnitResponse (10) or
 * ErrorResponse (0) with the same serial.
 */
import { spawn as spawnChild } from "node:child_process";

import type { PaneTarget } from "./pane-cli.js";
import type { ViewSize } from "./pane-view.js";

export const PDU_ERROR_RESPONSE = 0;
export const PDU_UNIT_RESPONSE = 10;
export const PDU_RESIZE = 14;

/** Cell size reported with the resize; only used for inline images. */
const CELL_WIDTH_PX = 8;
const CELL_HEIGHT_PX = 16;
const DPI = 96;
const RESIZE_TIMEOUT_MS = 5_000;
const COMPRESSED_BIT = 1n << 63n;

/** Unsigned leb128 bytes of `value`. */
export function leb128(value: number | bigint): number[] {
  let v = BigInt(value);
  if (v < 0n) throw new RangeError("leb128 needs an unsigned value");
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) byte |= 0x80;
    out.push(byte);
  } while (v !== 0n);
  return out;
}

/** One complete frame read from the mux server. */
export interface MuxFrame {
  serial: number;
  ident: number;
  compressed: boolean;
  data: Uint8Array;
}

/** The Resize request frame for one pane. */
export function encodeResizeFrame(
  serial: number,
  tabId: number,
  paneId: number,
  size: ViewSize,
): Uint8Array {
  const payload = [
    ...leb128(tabId),
    ...leb128(paneId),
    ...leb128(size.rows),
    ...leb128(size.cols),
    ...leb128(size.cols * CELL_WIDTH_PX),
    ...leb128(size.rows * CELL_HEIGHT_PX),
    ...leb128(DPI),
  ];
  const head = [...leb128(serial), ...leb128(PDU_RESIZE)];
  return Uint8Array.from([
    ...leb128(head.length + payload.length),
    ...head,
    ...payload,
  ]);
}

/** Read one leb128 value at `at`; null when the buffer ends first. */
function readLeb128(
  buf: Uint8Array,
  at: number,
): { value: bigint; next: number } | null {
  let value = 0n;
  let shift = 0n;
  for (let i = at; i < buf.length; i++) {
    const byte = buf[i] ?? 0;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: i + 1 };
    shift += 7n;
    if (shift > 63n) throw new Error("leb128 value is too large");
  }
  return null;
}

/**
 * Split the bytes received so far into complete frames. Returns the frames
 * and the bytes of an incomplete trailing frame, to be kept for later.
 */
export function decodeFrames(buf: Uint8Array): {
  frames: MuxFrame[];
  rest: Uint8Array;
} {
  const frames: MuxFrame[] = [];
  let at = 0;
  while (at < buf.length) {
    const len = readLeb128(buf, at);
    if (!len) break;
    const compressed = (len.value & COMPRESSED_BIT) !== 0n;
    const body = Number(len.value & ~COMPRESSED_BIT);
    if (len.next + body > buf.length) break;
    const serial = readLeb128(buf, len.next);
    const ident = serial ? readLeb128(buf, serial.next) : null;
    if (!serial || !ident || ident.next > len.next + body) {
      throw new Error("malformed frame from wezterm-mux-server");
    }
    frames.push({
      serial: Number(serial.value),
      ident: Number(ident.value),
      compressed,
      data: buf.slice(ident.next, len.next + body),
    });
    at = len.next + body;
  }
  return { frames, rest: buf.slice(at) };
}

/** The message of an uncompressed ErrorResponse (a varbincode String). */
export function errorResponseText(frame: MuxFrame): string {
  if (frame.compressed) return "wezterm-mux-server refused the resize";
  const len = readLeb128(frame.data, 0);
  if (!len) return "wezterm-mux-server refused the resize";
  return new TextDecoder().decode(
    frame.data.slice(len.next, len.next + Number(len.value)),
  );
}

export type ResizeResult = { ok: true } | { ok: false; reason: string };

let nextSerial = 1;

/**
 * Ask wezterm-mux-server to resize `paneId` (in tab `tabId`) to `size`.
 * Never starts a mux server (`--no-auto-start`).
 */
export function resizePane(
  opts: PaneTarget,
  tabId: number,
  size: ViewSize,
): Promise<ResizeResult> {
  const serial = nextSerial++;
  return new Promise<ResizeResult>((resolve) => {
    let settled = false;
    let pending: Uint8Array = new Uint8Array(0);
    const child = spawnChild(
      opts.wezterm,
      ["cli", "--no-auto-start", "proxy"],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
    );
    const finish = (result: ResizeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin?.end();
      if (child.exitCode === null) child.kill();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, reason: "wezterm-mux-server did not answer" }),
      RESIZE_TIMEOUT_MS,
    );
    child.on("error", (err) => finish({ ok: false, reason: err.message }));
    child.on("close", () =>
      finish({ ok: false, reason: "wezterm cli proxy ended before answering" }),
    );
    child.stdout?.on("data", (chunk: Buffer) => {
      const joined = new Uint8Array(pending.length + chunk.length);
      joined.set(pending, 0);
      joined.set(chunk, pending.length);
      let decoded: { frames: MuxFrame[]; rest: Uint8Array };
      try {
        decoded = decodeFrames(joined);
      } catch (err) {
        finish({
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      pending = decoded.rest;
      // Other frames (notifications for every client) are skipped.
      for (const frame of decoded.frames) {
        if (frame.serial !== serial) continue;
        if (frame.ident === PDU_UNIT_RESPONSE) finish({ ok: true });
        else if (frame.ident === PDU_ERROR_RESPONSE) {
          finish({ ok: false, reason: errorResponseText(frame) });
        } else {
          finish({ ok: false, reason: `unexpected reply ${frame.ident}` });
        }
      }
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.write(encodeResizeFrame(serial, tabId, opts.paneId, size));
  });
}

/** Pane size and tab, as the latest snapshot saw them. */
export interface PaneGeometry {
  tabId: number | undefined;
  cols: number;
  rows: number;
}

/**
 * Keeps the pane at the size of the viewer that was active last (the one
 * that connected, resized or typed most recently), like tmux's
 * `window-size latest`. Requests are coalesced: at most one resize runs at a
 * time, and only the newest wanted size is sent.
 */
export class PaneSizer {
  private wanted: ViewSize | null = null;
  /** The wanted size the server already accepted; not sent again. */
  private applied: ViewSize | null = null;
  private running = false;
  private failures = 0;

  constructor(
    private readonly target: PaneTarget,
    private readonly resize: (
      opts: PaneTarget,
      tabId: number,
      size: ViewSize,
    ) => Promise<ResizeResult> = resizePane,
    private readonly onError: (reason: string) => void = () => undefined,
    private readonly maxFailures = 3,
  ) {}

  /** Ask for `size`; applied on the next `sync` with the pane's geometry. */
  want(size: ViewSize): void {
    const w = this.wanted;
    if (w && w.cols === size.cols && w.rows === size.rows) return;
    this.wanted = { cols: size.cols, rows: size.rows };
    this.applied = null;
    // A new size is a fresh attempt, even after earlier failures.
    this.failures = 0;
  }

  /**
   * This viewer became the active one again (it typed): if another viewer
   * changed the pane's size since, the next `sync` takes it back.
   */
  claim(): void {
    this.applied = null;
  }

  /**
   * Resize the pane when it differs from the wanted size. Resolves true when
   * a resize was sent and accepted.
   */
  async sync(geometry: PaneGeometry): Promise<boolean> {
    const wanted = this.wanted;
    if (!wanted || this.running || geometry.tabId === undefined) return false;
    if (this.failures >= this.maxFailures || this.applied === wanted) {
      return false;
    }
    if (wanted.cols === geometry.cols && wanted.rows === geometry.rows) {
      return false;
    }
    this.running = true;
    try {
      const result = await this.resize(this.target, geometry.tabId, wanted);
      if (result.ok) {
        this.failures = 0;
        if (this.wanted === wanted) this.applied = wanted;
        return true;
      }
      this.failures++;
      if (this.failures >= this.maxFailures) {
        this.onError(
          `Could not resize the WezTerm pane (${result.reason}); the terminal keeps its current size.`,
        );
      }
      return false;
    } finally {
      this.running = false;
    }
  }
}
