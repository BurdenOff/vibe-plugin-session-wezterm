/**
 * Web terminal server for one WezTerm pane, used on Windows (BOFF-33846).
 *
 * On Windows ttyd is not dependable: the 1.7.4 to 1.7.7 builds crash on the
 * first browser connection, and 1.7.3 drops or crashes on a second viewer
 * while the first one is receiving output (measured on Windows Server 2025:
 * a third of the extra connections failed). The pane mirror does not need a
 * pseudo console at all, so on Windows this server takes ttyd's place: it
 * speaks ttyd's HTTP and WebSocket protocol on 127.0.0.1 (so the agent's
 * terminal proxy and the app need no change), serves its own xterm.js page,
 * and keeps one renderer per viewer over a single poll of the pane.
 *
 * Started by the plugin as `bun dist/attach.js --serve --port <port> --pane
 * <id> --wezterm <path>`; it exits when the session's pane ends.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { readPane, sendToPane } from "./pane-cli.js";
import type { PaneTarget } from "./pane-cli.js";
import { PaneSizer } from "./pane-resize.js";
import type { ResizeResult } from "./pane-resize.js";
import { PaneRenderer } from "./pane-view.js";
import type { PaneSnapshot, ViewSize } from "./pane-view.js";

const HISTORY_ON_CONNECT = 2000;
// Fetch enough history on live polls to catch bursts larger than one screen
// (e.g. printing 120+ lines inside a single 50 ms poll) without gaps in scrollback.
const LIVE_HISTORY_LINES = 500;
const FAST_POLL_MS = 50;
const IDLE_POLL_MS = 400;
const IDLE_AFTER_QUIET_POLLS = 20;
const MAX_CONSECUTIVE_FAILURES = 10;
const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::", "[::]", "*"]);

export interface PaneServerOptions extends PaneTarget {
  host: string;
  port: number;
  /** `user:password`; when set every request needs HTTP basic auth. */
  credential?: string;
}

/** ttyd's message types (first byte of every WebSocket frame). */
const OUTPUT = "0";
const SET_WINDOW_TITLE = "1";
const INPUT = "0";
const RESIZE = "1";

interface Viewer {
  renderer: PaneRenderer;
  view: ViewSize | null;
  /** True until the viewer got its first frame (with scrollback). */
  fresh: boolean;
  /** When the viewer last connected, resized or typed (higher is newer). */
  activeAt: number;
}

interface SocketData {
  id: number;
}

/** Load the browser assets once: xterm.js and its fit and link add-ons. */
function loadAssets(): { css: string; scripts: string[] } {
  const require = createRequire(import.meta.url);
  const read = (spec: string) => readFileSync(require.resolve(spec), "utf8");
  return {
    css: read("@xterm/xterm/css/xterm.css"),
    scripts: [
      read("@xterm/xterm/lib/xterm.js"),
      read("@xterm/addon-fit/lib/addon-fit.js"),
      read("@xterm/addon-web-links/lib/addon-web-links.js"),
    ],
  };
}

/** Make text safe inside an inline <script> or <style> element. */
function inlineSafe(text: string): string {
  return text.replace(/<\/(script|style)/gi, "<\\/$1");
}

/**
 * The browser page. Self-contained (assets inline) because the agent serves
 * it at `/terminal/<session>` without a trailing slash, where relative asset
 * URLs would resolve outside the session. The socket URL is built the way
 * ttyd's page builds it: the page URL plus `/ws`.
 */
export function renderTerminalPage(assets: {
  css: string;
  scripts: string[];
}): string {
  const client = `
(function () {
  var THEMES = {
    dark: { background: "#1e1e1e", foreground: "#cccccc", cursor: "#cccccc", selectionBackground: "#264f78" },
    light: { background: "#ffffff", foreground: "#1e1e1e", cursor: "#1e1e1e", selectionBackground: "#add6ff" }
  };
  var term = new Terminal({ fontSize: 14, scrollback: 10000, cursorBlink: true, allowProposedApi: false,
    macOptionClickForcesSelection: true, rightClickSelectsWord: true, theme: THEMES.dark });
  // The agent adds its terminal page helper to this page as it does to the
  // Linux and macOS page (right-click menu with Copy, Paste, Select all,
  // Open link, Copy link and Scroll to bottom; OSC 52; the ready message the
  // app waits for). The helper finds the terminal through window.term, the
  // name ttyd's page uses, so publish it before the terminal opens.
  // A fault in the helper must never stop this page from opening the
  // terminal, so the assignment (which runs the helper's setter) is guarded.
  try { window.term = term; } catch (e) { /* the terminal works without the helper */ }
  var isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "");
  var linkMod = isMac ? "Cmd" : "Ctrl";
  var hint = null;
  function hideHint() { if (hint) hint.hidden = true; }
  function showHint(text, x, y) {
    if (!hint) {
      hint = document.createElement("div");
      hint.id = "hint";
      hint.setAttribute("role", "tooltip");
      document.body.appendChild(hint);
    }
    hint.textContent = text;
    hint.style.left = Math.max(0, Math.min(x + 12, window.innerWidth - 280)) + "px";
    hint.style.top = Math.max(0, y + 16) + "px";
    hint.hidden = false;
  }
  var fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  // Links open with Ctrl+click (Cmd+click on macOS) as on the Linux page, so
  // a click that only focuses the terminal never opens a tab. Only http and
  // https addresses open, in a new tab without access back to this page.
  term.loadAddon(new WebLinksAddon.WebLinksAddon(function (event, uri) {
    if (!(isMac ? event.metaKey : event.ctrlKey)) return;
    var url;
    try { url = new URL(uri); } catch (e) { return; }
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    hideHint();
    var w = window.open(url.href, "_blank", "noopener,noreferrer");
    if (w) { try { w.opener = null; } catch (e) { /* already detached */ } }
  }, {
    hover: function (event, uri) { showHint(linkMod + "+click to open " + uri, event.clientX, event.clientY); },
    leave: hideHint
  }));
  term.open(document.getElementById("terminal"));
  // Copy on select, as on the Linux page: when a mouse selection ends, the
  // selected text goes to the clipboard and a short note says so. Ctrl+C
  // and the right-click menu still copy as well.
  var copiedTimer = null;
  function copied(text) {
    var note = document.getElementById("copied");
    note.textContent = text;
    note.hidden = false;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(function () { note.hidden = true; }, 1500);
  }
  term.element.addEventListener("mouseup", function (event) {
    if (event.button !== 0) return;
    setTimeout(function () {
      if (!term.hasSelection()) return;
      var text = term.getSelection();
      if (!text || !navigator.clipboard || !navigator.clipboard.writeText) return;
      navigator.clipboard.writeText(text).then(function () { copied("Copied"); }, function () {
        copied("The browser blocked the copy: press " + (isMac ? "Cmd+C" : "Ctrl+C") + " to copy the selection.");
      });
    }, 0);
  });
  var status = document.getElementById("status");
  var socket = null;
  var retry = 0;
  var closedByPane = false;
  var encoder = new TextEncoder();
  var decoder = new TextDecoder();
  function show(text) { status.textContent = text; status.hidden = !text; }
  function send(type, payload) {
    if (socket && socket.readyState === 1) socket.send(encoder.encode(type + payload));
  }
  function sendSize() { send("${RESIZE}", JSON.stringify({ columns: term.cols, rows: term.rows })); }
  function refit() { try { fit.fit(); } catch (e) { /* hidden iframe */ } }
  function connect() {
    var base = location.href.replace(/#.*$/, "").replace(/\\?.*$/, "").replace(/\\/$/, "");
    socket = new WebSocket(base.replace(/^http/, "ws") + "/ws", ["tty"]);
    socket.binaryType = "arraybuffer";
    socket.onopen = function () {
      retry = 0;
      show("");
      refit();
      socket.send(encoder.encode(JSON.stringify({ AuthToken: "", columns: term.cols, rows: term.rows })));
      term.focus();
    };
    socket.onmessage = function (event) {
      var data = new Uint8Array(event.data);
      var type = String.fromCharCode(data[0]);
      var body = decoder.decode(data.subarray(1));
      if (type === "${OUTPUT}") term.write(body);
      else if (type === "${SET_WINDOW_TITLE}") document.title = body;
    };
    socket.onclose = function (event) {
      socket = null;
      if (event.code === 1000 && event.reason === "pane-ended") {
        closedByPane = true;
        show("This session has ended.");
        return;
      }
      retry += 1;
      var wait = Math.min(10, retry);
      show("Disconnected. Reconnecting in " + wait + " s (press Enter to retry now)...");
      setTimeout(function () { if (!socket && !closedByPane) connect(); }, wait * 1000);
    };
  }
  term.onData(function (data) {
    if (!socket) { if (data === "\\r" && !closedByPane) connect(); return; }
    send("${INPUT}", data);
  });
  term.onResize(sendSize);
  // Ctrl+Shift+C copies; Ctrl+C with a selection copies instead of
  // interrupting. Ctrl+V and Ctrl+Shift+V return false WITHOUT
  // preventDefault: xterm then sends no literal ^V and the browser fires its
  // one native paste event, which xterm turns into a single paste. Reading
  // the clipboard here instead pasted twice (with the native event) or not
  // at all (preventDefault plus navigator.clipboard.readText, which an
  // embedded iframe without clipboard-read permission may not call).
  term.attachCustomKeyEventHandler(function (event) {
    if (event.type !== "keydown") return true;
    var key = event.key.toLowerCase();
    var copyCombo = (event.ctrlKey || event.metaKey) && (key === "c") && (event.shiftKey || term.hasSelection());
    if (copyCombo && term.hasSelection()) {
      if (navigator.clipboard) navigator.clipboard.writeText(term.getSelection()).catch(function () {});
      term.clearSelection();
      return false;
    }
    if (event.ctrlKey && !event.altKey && key === "v") return false;
    return true;
  });
  window.addEventListener("resize", refit);
  if (window.ResizeObserver) new ResizeObserver(refit).observe(document.getElementById("terminal"));
  // Font size and theme chosen in VibeControls (sent by the page that embeds this one).
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || msg.type !== "vt-terminal-appearance") return;
    if (typeof msg.fontSize === "number" && msg.fontSize >= 8 && msg.fontSize <= 40) term.options.fontSize = msg.fontSize;
    if (msg.theme === "light" || msg.theme === "dark") {
      term.options.theme = THEMES[msg.theme];
      document.body.style.background = THEMES[msg.theme].background;
    }
    refit();
  });
  refit();
  connect();
})();`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>VibeControls terminal</title>
<style>${inlineSafe(assets.css)}</style>
<style>
  html, body { height: 100%; margin: 0; background: #1e1e1e; overflow: hidden; }
  #terminal { position: absolute; inset: 0; padding: 4px; box-sizing: border-box; }
  #status { position: absolute; left: 50%; top: 12px; transform: translateX(-50%); z-index: 10;
    padding: 6px 12px; border-radius: 6px; background: rgba(0, 0, 0, 0.75); color: #eeeeee;
    font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
  #hint { position: fixed; z-index: 20; pointer-events: none; padding: 2px 8px; border-radius: 4px;
    background: #cccccc; color: #1e1e1e; font: 12px system-ui, sans-serif; opacity: 0.95; }
  #copied { position: absolute; right: 16px; bottom: 12px; z-index: 10; padding: 4px 10px; border-radius: 6px;
    background: rgba(0, 0, 0, 0.75); color: #eeeeee; font: 12px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<div id="terminal"></div>
<div id="status" role="status" hidden></div>
<div id="copied" role="status" hidden></div>
${assets.scripts.map((s) => `<script>${inlineSafe(s)}</script>`).join("\n")}
<script>${inlineSafe(client)}</script>
</body>
</html>`;
}

/** True when the request carries the configured basic-auth credential. */
export function isAuthorized(
  header: string | null,
  credential: string | undefined,
): boolean {
  if (!credential) return true;
  if (!header?.startsWith("Basic ")) return false;
  return header.slice(6).trim() === Buffer.from(credential).toString("base64");
}

/** Parse the first or a resize message's `{columns, rows}`. */
export function parseSize(text: string): ViewSize | null {
  try {
    const raw = JSON.parse(text) as { columns?: unknown; rows?: unknown };
    const cols = Number(raw.columns);
    const rows = Number(raw.rows);
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return null;
    if (cols < 1 || rows < 1) return null;
    return {
      cols: Math.min(1000, Math.floor(cols)),
      rows: Math.min(500, Math.floor(rows)),
    };
  } catch {
    return null;
  }
}

export interface PaneServerHandle {
  port: number;
  /** Resolves with the exit code when the pane ends or the server stops. */
  done: Promise<number>;
  stop(): void;
}

/** Start the server. Throws when the host is a wildcard address. */
export function startPaneServer(
  opts: PaneServerOptions,
  deps: {
    assets?: { css: string; scripts: string[] };
    resize?: (
      target: PaneTarget,
      tabId: number,
      size: ViewSize,
    ) => Promise<ResizeResult>;
  } = {},
): PaneServerHandle {
  const host = opts.host.trim();
  if (WILDCARD_HOSTS.has(host)) {
    throw new Error(
      `Refusing to bind the terminal server to wildcard host "${host}"`,
    );
  }
  const page = renderTerminalPage(deps.assets ?? loadAssets());
  const viewers = new Map<number, Viewer>();
  const sockets = new Map<number, Bun.ServerWebSocket<SocketData>>();
  let nextId = 1;
  let activity = 0;
  let stopped = false;
  // The pane follows the viewer that was active last (BOFF-33846).
  const sizer = new PaneSizer(opts, deps.resize, (reason) => {
    process.stderr.write(`${reason}\n`);
  });
  const follow = (viewer: Viewer) => {
    viewer.activeAt = ++activity;
    if (viewer.view) sizer.want(viewer.view);
  };
  let finish: (code: number) => void = () => undefined;
  const done = new Promise<number>((resolve) => {
    finish = resolve;
  });
  let wake: (() => void) | null = null;
  const wakeUp = () => {
    const w = wake;
    wake = null;
    w?.();
  };

  // Typed input from every viewer, forwarded in arrival order.
  let pending: Uint8Array[] = [];
  let sending = false;
  let sendFailures = 0;
  const flushInput = async () => {
    if (sending) return;
    sending = true;
    while (pending.length > 0) {
      const chunks = pending;
      pending = [];
      const data = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const c of chunks) {
        data.set(c, at);
        at += c.length;
      }
      sendFailures = (await sendToPane(opts, data)) ? 0 : sendFailures + 1;
    }
    sending = false;
    wakeUp();
  };

  const unauthorized = () =>
    new Response("Unauthorized", {
      status: 401,
      headers: { "WWW-Authenticate": 'Basic realm="VibeControls terminal"' },
    });

  const server = Bun.serve<SocketData>({
    hostname: host,
    port: opts.port,
    fetch(req, srv) {
      if (!isAuthorized(req.headers.get("authorization"), opts.credential)) {
        return unauthorized();
      }
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
          .split(",")
          .map((p) => p.trim());
        const ok = srv.upgrade(req, {
          data: { id: nextId++ },
          headers: protocols.includes("tty")
            ? { "Sec-WebSocket-Protocol": "tty" }
            : undefined,
        });
        return ok
          ? undefined
          : new Response("Expected a WebSocket upgrade", { status: 400 });
      }
      if (url.pathname === "/token") {
        return Response.json({ token: "" });
      }
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return new Response(page, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }
      return new Response("Not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.set(ws.data.id, ws);
        viewers.set(ws.data.id, {
          renderer: new PaneRenderer(),
          view: null,
          fresh: true,
          activeAt: 0,
        });
        ws.sendBinary(
          new TextEncoder().encode(`${SET_WINDOW_TITLE}VibeControls session`),
        );
      },
      message(ws, message) {
        const viewer = viewers.get(ws.data.id);
        if (!viewer) return;
        const text =
          typeof message === "string"
            ? message
            : Buffer.from(message).toString("utf8");
        if (viewer.view === null) {
          // First message: ttyd's JSON hello with the viewer's size.
          viewer.view = parseSize(text) ?? { cols: 80, rows: 24 };
          follow(viewer);
          wakeUp();
          return;
        }
        const type = text.charAt(0);
        if (type === INPUT) {
          if (viewer.activeAt !== activity) follow(viewer);
          pending.push(new TextEncoder().encode(text.slice(1)));
          void flushInput();
        } else if (type === RESIZE) {
          const size = parseSize(text.slice(1));
          if (size) {
            viewer.view = size;
            follow(viewer);
            wakeUp();
          }
        }
      },
      close(ws) {
        sockets.delete(ws.data.id);
        viewers.delete(ws.data.id);
        // Hand the size to the viewer that was active most recently.
        let latest: Viewer | null = null;
        for (const v of viewers.values()) {
          if (v.view && (!latest || v.activeAt > latest.activeAt)) latest = v;
        }
        if (latest?.view) sizer.want(latest.view);
      },
    },
  });

  const endAll = (code: number, notice: string, reason: string) => {
    const bytes = new TextEncoder().encode(`${OUTPUT}${notice}`);
    for (const ws of sockets.values()) {
      ws.sendBinary(bytes);
      ws.close(1000, reason);
    }
    stop();
    finish(code);
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    server.stop(true);
    wakeUp();
  };

  const loop = async () => {
    let failures = 0;
    let quiet = 0;
    // One screen of history is what scroll detection compares against.
    let screenRows = 50;
    while (!stopped) {
      const active = [...viewers.values()].filter((v) => v.view !== null);
      if (active.length > 0) {
        const wantsHistory = active.some((v) => v.fresh);
        const snap: PaneSnapshot | null | "error" = await readPane(
          opts,
          wantsHistory
            ? HISTORY_ON_CONNECT
            : Math.max(screenRows, LIVE_HISTORY_LINES),
        );
        if (snap === null) {
          endAll(
            0,
            "\x1b[0m\r\n[This VibeControls session has ended. Start a new session to keep working.]\r\n",
            "pane-ended",
          );
          return;
        }
        if (snap === "error" || sendFailures >= MAX_CONSECUTIVE_FAILURES) {
          failures++;
          if (failures >= MAX_CONSECUTIVE_FAILURES) {
            endAll(
              1,
              "\x1b[0m\r\n[Lost the connection to the WezTerm session (wezterm-mux-server is not answering). Restart the terminal from VibeControls; if it keeps happening, run `vibe restart` on this machine.]\r\n",
              "mux-unreachable",
            );
            return;
          }
        } else {
          failures = 0;
          screenRows = snap.rows;
          void sizer
            .sync({ tabId: snap.tabId, cols: snap.cols, rows: snap.rows })
            .then((resized) => {
              if (resized) wakeUp();
            });
          let wrote = false;
          for (const [id, viewer] of viewers) {
            if (!viewer.view) continue;
            const out = viewer.renderer.render(snap, viewer.view);
            viewer.fresh = false;
            if (out.length > 0) {
              sockets
                .get(id)
                ?.sendBinary(new TextEncoder().encode(OUTPUT + out));
              wrote = true;
            }
          }
          quiet = wrote ? 0 : quiet + 1;
        }
      }
      const delay =
        active.length === 0 || quiet > IDLE_AFTER_QUIET_POLLS || failures > 0
          ? IDLE_POLL_MS
          : FAST_POLL_MS;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wake = null;
          resolve();
        }, delay);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    finish(0);
  };
  void loop();

  return {
    port: server.port ?? opts.port,
    done,
    stop,
  };
}
