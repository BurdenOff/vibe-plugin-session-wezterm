/**
 * Mirror of a WezTerm pane for a web terminal (BOFF-33846).
 *
 * WezTerm has no "attach in this terminal" command (tmux has `tmux attach`),
 * so before this the web terminal ran ttyd with a brand-new shell: every
 * browser tab, reconnect or second viewer got an empty shell, and the
 * session's real pane (the one `vibe session exec` and `capture` use) was
 * never shown. The attach bridge (src/attach.ts) runs inside ttyd instead and
 * draws the pane itself: it reads the pane's screen with `wezterm cli
 * get-text --escapes` and the cursor with `wezterm cli list`, and forwards
 * typed input with `wezterm cli send-text`. This module holds the pure part:
 * parsing what wezterm prints and turning successive snapshots into the
 * smallest stream of terminal output that keeps the viewer's screen equal to
 * the pane.
 */

/** One `wezterm cli list --format json` entry, reduced to what is used. */
export interface PaneListEntry {
  pane_id: number;
  tab_id?: number;
  cursor_x: number;
  cursor_y: number;
  cursor_visibility?: string;
  size?: { rows?: number; cols?: number };
}

export interface PaneSnapshot {
  /** Pane rows top to bottom, as wezterm printed them (with SGR escapes). */
  screen: string[];
  /** Scrollback lines just above the screen, oldest first. */
  history: string[];
  rows: number;
  cols: number;
  /** The tab that holds the pane (needed to resize it). */
  tabId?: number;
  cursorX: number;
  cursorY: number;
  cursorVisible: boolean;
}

export interface ViewSize {
  cols: number;
  rows: number;
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
// CSI (ESC [ params final), OSC (ESC ] ... BEL | ESC \), or any other
// escape (ESC, optional intermediates such as "(" in the charset selector
// ESC ( B that wezterm emits, then a final byte). Built from ESC/BEL so the pattern holds no raw control
// characters.
const ESCAPE_SOURCE = `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}[ -/]*[0-Z\\\\-~]`;
const ESCAPE_GLOBAL = new RegExp(ESCAPE_SOURCE, "g");
const ESCAPE_AT = new RegExp(ESCAPE_SOURCE, "y");
const SGR = new RegExp(`${ESC}\\[([0-9;:]*)m`, "g");

/** Text with every escape sequence removed. */
export function stripEscapes(text: string): string {
  return text.replace(ESCAPE_GLOBAL, "");
}

/**
 * Split `wezterm cli get-text` output into lines. On Windows it ends every
 * row with CRLF and may print a final SGR reset after the last row; that
 * trailer is not a row.
 */
export function splitPaneText(text: string): string[] {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  const crlf = body.includes("\r\n");
  if (body.length === 0) return [];
  const lines = body.split(/\r?\n/);
  const last = lines[lines.length - 1] ?? "";
  if (
    lines.length > 1 &&
    stripEscapes(last) === "" &&
    (last.length > 0 || crlf)
  ) {
    lines.pop();
  }
  return lines;
}

/**
 * Build a snapshot from `get-text --start-line -<history> --escapes` output
 * and the pane's `list` entry. The last `rows` lines are the screen; wezterm
 * prints fewer history lines when the scrollback is shorter than asked.
 */
export function buildSnapshot(text: string, pane: PaneListEntry): PaneSnapshot {
  const rows = Math.max(1, Math.floor(pane.size?.rows ?? 24));
  const cols = Math.max(1, Math.floor(pane.size?.cols ?? 80));
  const lines = splitPaneText(text);
  let screen: string[];
  let history: string[];
  if (lines.length >= rows) {
    screen = lines.slice(lines.length - rows);
    history = lines.slice(0, lines.length - rows);
  } else {
    screen = [...lines, ...Array<string>(rows - lines.length).fill("")];
    history = [];
  }
  return {
    screen,
    history,
    rows,
    cols,
    ...(typeof pane.tab_id === "number" ? { tabId: pane.tab_id } : {}),
    cursorX: Math.max(0, Math.floor(pane.cursor_x)),
    cursorY: Math.min(rows - 1, Math.max(0, Math.floor(pane.cursor_y))),
    cursorVisible: (pane.cursor_visibility ?? "Visible") !== "Hidden",
  };
}

/** Display width of one code point (wide East Asian and emoji count 2). */
function codePointWidth(cp: number): number {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp >= 0x300 && cp <= 0x36f) return 0;
  if (cp === 0x200b || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/**
 * Cut a line to at most `cols` display columns, keeping every escape
 * sequence (they take no room) so colours stay correct.
 */
export function truncateToWidth(line: string, cols: number): string {
  let out = "";
  let width = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] === ESC) {
      ESCAPE_AT.lastIndex = i;
      const match = ESCAPE_AT.exec(line);
      if (match) {
        out += match[0];
        i += match[0].length;
        continue;
      }
      i += 1;
      continue;
    }
    const cp = line.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const w = codePointWidth(cp);
    if (width + w > cols) break;
    out += ch;
    width += w;
    i += ch.length;
  }
  return out;
}

/**
 * The SGR (colour/attribute) state a terminal is in after `line`, starting
 * from `state`. wezterm carries attributes across rows (a colour set on one
 * row stays on for the next), so each row is drawn with the state the rows
 * above left behind.
 */
export function sgrStateAfter(state: string, line: string): string {
  let current = state;
  for (const match of line.matchAll(SGR)) {
    const params = match[1] ?? "";
    if (params === "" || params === "0") {
      current = "";
    } else if (params.startsWith("0;")) {
      current = `${ESC}[${params.slice(2)}m`;
    } else {
      current += match[0];
    }
  }
  return current;
}

function cup(row: number, col: number): string {
  return `${ESC}[${row};${col}H`;
}

/** Smallest scroll (lines) that explains how `prev` became `cur`, or -1. */
export function detectScroll(
  prevScreen: readonly string[],
  prevCursorY: number,
  window: readonly string[],
  historyCount: number,
): number {
  const settled = Math.min(prevCursorY, prevScreen.length);
  if (settled <= 0) return 0;
  for (let k = 0; k <= historyCount; k++) {
    let ok = true;
    for (let i = 0; i < settled; i++) {
      if (window[historyCount + i - k] !== prevScreen[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return k;
  }
  return -1;
}

/**
 * Turns pane snapshots into terminal output for one viewer. Holds what the
 * viewer currently shows, so each frame only rewrites rows that changed, and
 * scrolls the viewer when the pane scrolled so earlier output lands in the
 * browser's own scrollback.
 */
export class PaneRenderer {
  private shown: string[] | null = null;
  private prevRaw: string[] = [];
  private prevCursorY = 0;
  private prevRows = 0;
  private prevCols = 0;
  private view: ViewSize = { cols: 0, rows: 0 };
  private top = 0;
  private cursor = "";

  /** Output for the next frame; an empty string when nothing changed. */
  render(snap: PaneSnapshot, view: ViewSize): string {
    const viewCols = Math.max(1, Math.floor(view.cols));
    const viewRows = Math.max(1, Math.floor(view.rows));
    const visibleRows = Math.min(viewRows, snap.rows);

    // Rows of the pane drawn with the attribute state they inherit.
    let state = "";
    for (const line of snap.history) state = sgrStateAfter(state, line);
    const drawn: string[] = [];
    for (const line of snap.screen) {
      drawn.push(
        `${ESC}[0m${state}${truncateToWidth(line, viewCols)}${ESC}[0m${ESC}[K`,
      );
      state = sgrStateAfter(state, line);
    }

    // Which pane rows the viewer sees when it is shorter than the pane: keep
    // the cursor in view.
    let top = this.top;
    if (snap.rows <= viewRows) top = 0;
    else {
      const maxTop = snap.rows - visibleRows;
      if (snap.cursorY < top) top = snap.cursorY;
      if (snap.cursorY >= top + visibleRows)
        top = snap.cursorY - visibleRows + 1;
      top = Math.min(Math.max(0, top), maxTop);
    }

    let out = "";
    const geometryChanged =
      this.shown === null ||
      viewCols !== this.view.cols ||
      viewRows !== this.view.rows ||
      snap.rows !== this.prevRows ||
      snap.cols !== this.prevCols ||
      top !== this.top;

    if (this.shown === null && snap.history.length > 0) {
      // First frame: put the pane's scrollback into the viewer's scrollback,
      // then push it off the screen so the frame starts on a clean page.
      let hstate = "";
      for (const line of snap.history) {
        out += `${ESC}[0m${hstate}${truncateToWidth(line, viewCols)}${ESC}[0m\r\n`;
        hstate = sgrStateAfter(hstate, line);
      }
      out += "\r\n".repeat(viewRows);
    }

    let shown: string[];
    let wroteAll = false;
    if (geometryChanged) {
      out += `${ESC}[0m${ESC}[H${ESC}[2J`;
      shown = Array<string>(visibleRows).fill("");
    } else {
      shown = this.shown ?? Array<string>(visibleRows).fill("");
      if (top === 0 && snap.rows <= viewRows) {
        const window = [...snap.history, ...snap.screen];
        const historyCount = snap.history.length;
        const settled = Math.min(this.prevCursorY, this.prevRaw.length);
        const k = detectScroll(
          this.prevRaw,
          this.prevCursorY,
          window,
          historyCount,
        );
        if (k > settled) {
          // A burst pushed all previously settled rows plus new lines that were
          // never drawn yet. Write those missed lines and the new screen from
          // row `settled + 1` down so xterm pushes every line into scrollback
          // in exact order with no blank gap or lost output.
          const missedStart = historyCount - k + settled;
          let bstate = "";
          for (let i = 0; i < missedStart; i++) {
            bstate = sgrStateAfter(bstate, window[i] ?? "");
          }
          const emitRows: string[] = [];
          for (let i = missedStart; i < historyCount; i++) {
            const line = window[i] ?? "";
            emitRows.push(
              `${ESC}[0m${bstate}${truncateToWidth(line, viewCols)}${ESC}[0m${ESC}[K`,
            );
            bstate = sgrStateAfter(bstate, line);
          }
          for (let r = 0; r < visibleRows; r++) {
            emitRows.push(drawn[top + r] ?? `${ESC}[0m${ESC}[K`);
          }
          out += `${ESC}[0m${ESC}[1;${snap.rows}r${cup(settled + 1, 1)}${ESC}[J${emitRows.join("\r\n")}${ESC}[r`;
          shown = drawn.slice(top, top + visibleRows);
          wroteAll = true;
        } else if (k > 0) {
          out += `${ESC}[0m${ESC}[1;${snap.rows}r${cup(snap.rows, 1)}${"\n".repeat(k)}${ESC}[r`;
          shown = [...shown.slice(k), ...Array<string>(k).fill("")].slice(
            0,
            visibleRows,
          );
        } else if (k < 0) {
          out += `${ESC}[0m${ESC}[H${ESC}[2J`;
          shown = Array<string>(visibleRows).fill("");
        }
      }
    }

    if (!wroteAll) {
      const blank = `${ESC}[0m${ESC}[K`;
      for (let r = 0; r < visibleRows; r++) {
        const want = drawn[top + r] ?? blank;
        if (shown[r] !== want) {
          out += cup(r + 1, 1) + want;
          shown[r] = want;
        }
      }
    }

    const cursorRow = snap.cursorY - top + 1;
    const cursorCol = Math.min(snap.cursorX, viewCols - 1) + 1;
    const cursor = `${cup(cursorRow, cursorCol)}${ESC}[?25${snap.cursorVisible ? "h" : "l"}`;
    if (out.length > 0 || cursor !== this.cursor) {
      out = (out.length > 0 ? `${ESC}[?25l` : "") + out + cursor;
    }

    this.shown = shown;
    this.prevRaw = snap.screen;
    this.prevCursorY = snap.cursorY;
    this.prevRows = snap.rows;
    this.prevCols = snap.cols;
    this.view = { cols: viewCols, rows: viewRows };
    this.top = top;
    this.cursor = cursor;
    return out;
  }
}
