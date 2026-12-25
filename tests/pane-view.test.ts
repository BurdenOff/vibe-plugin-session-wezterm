import { describe, expect, it } from "bun:test";
import { Terminal } from "@xterm/headless";

import {
  PaneRenderer,
  buildSnapshot,
  detectScroll,
  sgrStateAfter,
  splitPaneText,
  stripEscapes,
  truncateToWidth,
} from "../src/pane-view.js";
import type { PaneSnapshot } from "../src/pane-view.js";

/** A viewer: a headless xterm.js, the same emulator the browser runs. */
class Viewer {
  readonly term: Terminal;
  constructor(cols: number, rows: number) {
    this.term = new Terminal({
      cols,
      rows,
      scrollback: 5000,
      allowProposedApi: true,
    });
  }
  write(data: string): Promise<void> {
    return new Promise((resolve) => this.term.write(data, resolve));
  }
  /** Visible rows as plain text, right-trimmed. */
  screen(): string[] {
    const buf = this.term.buffer.active;
    const rows: string[] = [];
    for (let i = 0; i < this.term.rows; i++) {
      rows.push(
        (buf.getLine(buf.baseY + i)?.translateToString(true) ?? "").trimEnd(),
      );
    }
    return rows;
  }
  /** Scrollback rows above the screen as plain text. */
  scrollback(): string[] {
    const buf = this.term.buffer.active;
    const rows: string[] = [];
    for (let i = 0; i < buf.baseY; i++) {
      rows.push((buf.getLine(i)?.translateToString(true) ?? "").trimEnd());
    }
    return rows;
  }
  cursor(): { x: number; y: number } {
    const buf = this.term.buffer.active;
    return { x: buf.cursorX, y: buf.cursorY };
  }
}

function snap(
  screen: string[],
  opts: Partial<PaneSnapshot> & { rows?: number; cols?: number } = {},
): PaneSnapshot {
  const rows = opts.rows ?? screen.length;
  const padded = [
    ...screen,
    ...Array<string>(Math.max(0, rows - screen.length)).fill(""),
  ];
  return {
    screen: padded.slice(0, rows),
    history: opts.history ?? [],
    rows,
    cols: opts.cols ?? 40,
    cursorX: opts.cursorX ?? 0,
    cursorY: opts.cursorY ?? 0,
    cursorVisible: opts.cursorVisible ?? true,
  };
}

const plain = (lines: string[]) => lines.map((l) => stripEscapes(l).trimEnd());

describe("BOFF-33846: parsing wezterm output", () => {
  it("splits CRLF output and drops the trailing SGR reset row", () => {
    const text =
      "PS C:\\> \x1b[93mGet-Location\r\n\r\n\x1b[39mPath\r\n\x1b[39m\n";
    expect(splitPaneText(text)).toEqual([
      "PS C:\\> \x1b[93mGet-Location",
      "",
      "\x1b[39mPath",
    ]);
  });

  it("splits LF output and keeps a real empty last row", () => {
    expect(splitPaneText("a\nb\n\n")).toEqual(["a", "b", ""]);
    expect(splitPaneText("")).toEqual([]);
    expect(splitPaneText("\n")).toEqual([]);
  });

  it("drops an empty CRLF trailer", () => {
    expect(splitPaneText("a\r\nb\r\n\n")).toEqual(["a", "b"]);
  });

  it("builds a snapshot with the last rows as the screen", () => {
    const s = buildSnapshot("h1\nh2\nr1\nr2\nr3\n", {
      pane_id: 1,
      cursor_x: 4,
      cursor_y: 9,
      cursor_visibility: "Hidden",
      size: { rows: 3, cols: 50 },
    });
    expect(s.history).toEqual(["h1", "h2"]);
    expect(s.screen).toEqual(["r1", "r2", "r3"]);
    expect(s.cursorY).toBe(2);
    expect(s.cursorX).toBe(4);
    expect(s.cursorVisible).toBe(false);
    expect(s.cols).toBe(50);
  });

  it("pads a short screen and defaults the size", () => {
    const s = buildSnapshot("only\n", { pane_id: 2, cursor_x: 0, cursor_y: 0 });
    expect(s.rows).toBe(24);
    expect(s.cols).toBe(80);
    expect(s.screen[0]).toBe("only");
    expect(s.screen).toHaveLength(24);
    expect(s.history).toEqual([]);
    expect(s.cursorVisible).toBe(true);
  });
});

describe("BOFF-33846: text helpers", () => {
  it("strips CSI, OSC and two-byte escapes", () => {
    expect(
      stripEscapes(
        "\x1b[1;31mred\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x1b\\ \x1b7ok",
      ),
    ).toBe("red link ok");
  });

  it("truncates by display width and keeps escapes", () => {
    expect(truncateToWidth("\x1b[31mabcdef\x1b[0m", 3)).toBe("\x1b[31mabc");
    expect(truncateToWidth("ab", 5)).toBe("ab");
    expect(truncateToWidth("日本語", 4)).toBe("日本");
    expect(truncateToWidth("e\u0301x", 2)).toBe("e\u0301x");
    expect(truncateToWidth("\x1bZ", 1)).toBe("\x1bZ");
    // Charset selection (ESC ( B) takes no room and is kept whole.
    expect(truncateToWidth("ab\x1b(Bcd", 3)).toBe("ab\x1b(Bc");
    expect(stripEscapes("x\x1b(By\x1b)0z")).toBe("xyz");
    expect(truncateToWidth("a\x1b", 5)).toBe("a");
    expect(truncateToWidth("😀😀", 3)).toBe("😀");
  });

  it("tracks the SGR state rows inherit", () => {
    expect(sgrStateAfter("", "\x1b[93mGet")).toBe("\x1b[93m");
    expect(sgrStateAfter("\x1b[93m", "plain")).toBe("\x1b[93m");
    expect(sgrStateAfter("\x1b[93m", "x\x1b[0m")).toBe("");
    expect(sgrStateAfter("\x1b[93m", "x\x1b[m")).toBe("");
    expect(sgrStateAfter("\x1b[93m", "\x1b[0;32mx")).toBe("\x1b[32m");
    expect(sgrStateAfter("\x1b[1m", "\x1b[4m")).toBe("\x1b[1m\x1b[4m");
  });

  it("detects how far the pane scrolled", () => {
    const prev = ["a", "b", "c", "$ "];
    // window = one screen of history + the screen.
    const window = ["x", "y", "a", "b", "c", "d", "e", "$ "];
    expect(detectScroll(prev, 3, window, 4)).toBe(2);
    expect(
      detectScroll(prev, 3, ["x", "y", "z", "w", "a", "b", "c", "$ ls"], 4),
    ).toBe(0);
    expect(
      detectScroll(prev, 3, ["1", "2", "3", "4", "5", "6", "7", "8"], 4),
    ).toBe(-1);
    expect(detectScroll(prev, 0, window, 4)).toBe(0);
  });
});

describe("BOFF-33846: a viewer shows exactly the pane", () => {
  it("draws the first frame with colours, cursor and scrollback", async () => {
    const viewer = new Viewer(40, 6);
    const r = new PaneRenderer();
    const s = snap(
      ["PS C:\\> \x1b[93mGet-Location", "", "\x1b[39mPath", "----", "C:\\"],
      {
        rows: 6,
        history: ["older 1", "older 2"],
        cursorX: 3,
        cursorY: 4,
      },
    );
    await viewer.write(r.render(s, { cols: 40, rows: 6 }));
    expect(viewer.screen()).toEqual(plain(s.screen));
    expect(viewer.scrollback().slice(0, 2)).toEqual(["older 1", "older 2"]);
    expect(viewer.cursor()).toEqual({ x: 3, y: 4 });
    // Row 2 is empty and row 1 is yellow: the colour carried into "" must not leak.
    const line = viewer.term.buffer.active.getLine(
      viewer.term.buffer.active.baseY,
    );
    expect(line?.getCell(8)?.getFgColor()).toBe(11);
    expect(line?.getCell(0)?.getFgColor()).not.toBe(11);
  });

  it("only rewrites changed rows and stays quiet when nothing changed", async () => {
    const viewer = new Viewer(30, 4);
    const r = new PaneRenderer();
    await viewer.write(
      r.render(snap(["$ ", "", "", ""], { cursorX: 2 }), { cols: 30, rows: 4 }),
    );
    const typed = snap(["$ ls", "", "", ""], { cursorX: 4 });
    const out = r.render(typed, { cols: 30, rows: 4 });
    expect(out).toContain("$ ls");
    expect(out).not.toContain("\x1b[2J");
    await viewer.write(out);
    expect(viewer.screen()).toEqual(["$ ls", "", "", ""]);
    expect(r.render(typed, { cols: 30, rows: 4 })).toBe("");
    // Only the cursor moved.
    const moved = r.render(snap(["$ ls", "", "", ""], { cursorX: 1 }), {
      cols: 30,
      rows: 4,
    });
    expect(moved).not.toContain("$ ls");
    await viewer.write(moved);
    expect(viewer.cursor()).toEqual({ x: 1, y: 0 });
  });

  it("scrolls the viewer when the pane scrolls, so output reaches its scrollback", async () => {
    const viewer = new Viewer(30, 4);
    const r = new PaneRenderer();
    const first = snap(["l1", "l2", "l3", "$ "], { cursorX: 2, cursorY: 3 });
    await viewer.write(r.render(first, { cols: 30, rows: 4 }));
    const scrolled = snap(["l3", "out1", "out2", "$ "], {
      cursorX: 2,
      cursorY: 3,
      history: ["l1", "l2"],
    });
    const out = r.render(scrolled, { cols: 30, rows: 4 });
    expect(out).not.toContain("\x1b[2J");
    await viewer.write(out);
    expect(viewer.screen()).toEqual(["l3", "out1", "out2", "$"]);
    expect(viewer.scrollback()).toEqual(["l1", "l2"]);
  });

  it("redraws everything when the screen was cleared", async () => {
    const viewer = new Viewer(30, 3);
    const r = new PaneRenderer();
    await viewer.write(
      r.render(snap(["a", "b", "$ "], { cursorY: 2 }), { cols: 30, rows: 3 }),
    );
    const cleared = snap(["$ ", "", ""], {
      history: ["x", "y", "z"],
      cursorY: 0,
    });
    const out = r.render(cleared, { cols: 30, rows: 3 });
    expect(out).toContain("\x1b[2J");
    await viewer.write(out);
    expect(viewer.screen()).toEqual(["$", "", ""]);
  });

  it("follows the cursor when the viewer is shorter and narrower than the pane", async () => {
    const viewer = new Viewer(10, 3);
    const r = new PaneRenderer();
    const rows = ["r0", "r1", "r2", "r3", "r4 is a long row", "r5"];
    await viewer.write(
      r.render(snap(rows, { cursorY: 4, cursorX: 15 }), { cols: 10, rows: 3 }),
    );
    expect(viewer.screen()).toEqual(["r2", "r3", "r4 is a lo"]);
    expect(viewer.cursor()).toEqual({ x: 9, y: 2 });
    await viewer.write(
      r.render(snap(rows, { cursorY: 0 }), { cols: 10, rows: 3 }),
    );
    expect(viewer.screen()).toEqual(["r0", "r1", "r2"]);
    await viewer.write(
      r.render(snap(rows, { cursorY: 5 }), { cols: 10, rows: 3 }),
    );
    expect(viewer.screen()).toEqual(["r3", "r4 is a lo", "r5"]);
  });

  it("redraws when the viewer is resized and hides the cursor when the pane does", async () => {
    const viewer = new Viewer(20, 3);
    const r = new PaneRenderer();
    const s = snap(["one", "two", "three"], { cursorY: 2 });
    await viewer.write(r.render(s, { cols: 20, rows: 3 }));
    viewer.term.resize(20, 5);
    const out = r.render(s, { cols: 20, rows: 5 });
    expect(out).toContain("\x1b[2J");
    await viewer.write(out);
    expect(viewer.screen()).toEqual(["one", "two", "three", "", ""]);
    const hidden = r.render(
      { ...s, cursorVisible: false },
      { cols: 20, rows: 5 },
    );
    expect(hidden.endsWith("\x1b[?25l")).toBe(true);
  });

  it("brings a second viewer the same screen as the first", async () => {
    const pane = snap(["$ echo hi", "hi", "$ "], {
      cursorX: 2,
      cursorY: 2,
      history: ["boot"],
    });
    const a = new Viewer(30, 3);
    const b = new Viewer(30, 3);
    await a.write(new PaneRenderer().render(pane, { cols: 30, rows: 3 }));
    await b.write(new PaneRenderer().render(pane, { cols: 30, rows: 3 }));
    expect(a.screen()).toEqual(b.screen());
    expect(b.scrollback()[0]).toBe("boot");
  });

  it("preserves every line in scrollback when a burst exceeds one screen", async () => {
    const viewer = new Viewer(30, 4);
    const r = new PaneRenderer();
    const initial = snap(["boot", "$ burst", "", ""], {
      cursorX: 7,
      cursorY: 1,
    });
    await viewer.write(r.render(initial, { cols: 30, rows: 4 }));

    const lines = Array.from({ length: 120 }, (_, i) => `line-${i + 1}`);
    const after = snap([...lines.slice(-3), "$ "], {
      cursorX: 2,
      cursorY: 3,
      history: ["boot", ...lines.slice(0, -3)],
    });
    const out = r.render(after, { cols: 30, rows: 4 });
    expect(out).not.toContain("\x1b[2J");
    await viewer.write(out);

    expect(viewer.screen()).toEqual(["line-118", "line-119", "line-120", "$"]);
    expect(viewer.scrollback()).toEqual(["boot", ...lines.slice(0, 117)]);
  });
});
