/**
 * WezTerm pane attach bridge (BOFF-33846).
 *
 * Run by ttyd, once per browser connection, in place of a fresh shell:
 *
 *   bun dist/attach.js --pane <pane id> --wezterm <path to wezterm>
 *
 * On Windows the plugin runs it as the terminal server itself instead of
 * ttyd (see pane-server.ts):
 *
 *   bun dist/attach.js --serve --port <port> --pane <pane id> --wezterm <path>
 *
 * It shows the session's WezTerm pane in the terminal ttyd gives it and sends
 * what the user types to that pane, so every viewer, every reconnect and the
 * CLI (`vibe session exec` / `capture`) work on the same shell. When the
 * connection drops, only this bridge ends; the pane and its programs keep
 * running in wezterm-mux-server.
 */
import { readPane, sendToPane } from "./pane-cli.js";
import type { PaneTarget } from "./pane-cli.js";
import { PaneSizer } from "./pane-resize.js";
import type { ResizeResult } from "./pane-resize.js";
import { startPaneServer } from "./pane-server.js";
import { PORT_IN_USE_EXIT_CODE } from "./terminal-port.js";
import { PaneRenderer } from "./pane-view.js";
import type { ViewSize } from "./pane-view.js";

/** Scrollback copied into the viewer when it connects. */
const HISTORY_ON_CONNECT = 2000;
const FAST_POLL_MS = 50;
const IDLE_POLL_MS = 400;
const IDLE_AFTER_QUIET_FRAMES = 20;
const MAX_CONSECUTIVE_FAILURES = 10;

export interface AttachOptions extends PaneTarget {
  /** Serve the pane over HTTP/WebSocket instead of using stdin/stdout. */
  serve?: { host: string; port: number };
}

const USAGE =
  "usage: attach --pane <wezterm pane id> [--wezterm <path to wezterm>] [--serve --port <port> [--host 127.0.0.1]]";

/** Parse the command line. Throws with a usage message. */
export function parseAttachArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): AttachOptions {
  let pane: string | undefined;
  let wezterm: string | undefined = env.VIBE_WEZTERM_BIN;
  let serve = false;
  let host = "127.0.0.1";
  let port: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--pane") pane = argv[++i];
    else if (arg === "--wezterm") wezterm = argv[++i];
    else if (arg === "--serve") serve = true;
    else if (arg === "--host") host = argv[++i] ?? host;
    else if (arg === "--port") port = argv[++i];
  }
  const paneId = Number(pane);
  if (!pane || !Number.isInteger(paneId) || paneId < 0) {
    throw new Error(USAGE);
  }
  const options: AttachOptions = {
    paneId,
    wezterm: wezterm && wezterm.length > 0 ? wezterm : "wezterm",
  };
  if (serve) {
    const portNumber = Number(port);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      throw new Error(USAGE);
    }
    options.serve = { host, port: portNumber };
  }
  return options;
}

/** The terminal the bridge talks to: ttyd's pty, or streams in tests. */
export interface AttachIo {
  input: NodeJS.ReadableStream & {
    isTTY?: boolean;
    setRawMode?: (raw: boolean) => unknown;
  };
  output: {
    write(data: string): unknown;
    columns?: number;
    rows?: number;
    on(event: "resize", listener: () => void): unknown;
  };
}

/** Run the bridge until the pane ends or the viewer disconnects. */
export async function runAttach(
  opts: AttachOptions,
  io: AttachIo = { input: process.stdin, output: process.stdout },
  resize?: (
    target: AttachOptions,
    tabId: number,
    size: ViewSize,
  ) => Promise<ResizeResult>,
): Promise<number> {
  const viewSize = (): ViewSize => ({
    cols: io.output.columns || 80,
    rows: io.output.rows || 24,
  });
  // The pane takes this viewer's size when it connects, resizes or types,
  // so the viewer that is used last decides it (BOFF-33846).
  // stderr is the viewer's own terminal here, so a failed resize is not
  // printed (it would garble the mirrored screen); the pane keeps its size.
  const sizer = new PaneSizer(opts, resize);
  sizer.want(viewSize());
  const renderer = new PaneRenderer();
  const encoder = new TextEncoder();
  let running = true;
  let wake: (() => void) | null = null;
  const wakeUp = () => {
    const w = wake;
    wake = null;
    w?.();
  };

  // Typed input: forwarded in order, batched while a send is in flight.
  let pending: Uint8Array[] = [];
  let sending = false;
  let sendFailures = 0;
  const flushInput = async () => {
    if (sending) return;
    sending = true;
    while (pending.length > 0) {
      const chunks = pending;
      pending = [];
      const size = chunks.reduce((n, c) => n + c.length, 0);
      const data = new Uint8Array(size);
      let at = 0;
      for (const c of chunks) {
        data.set(c, at);
        at += c.length;
      }
      const sent = await sendToPane(opts, data);
      sendFailures = sent ? 0 : sendFailures + 1;
    }
    sending = false;
    wakeUp();
  };

  if (io.input.isTTY && io.input.setRawMode) io.input.setRawMode(true);
  io.input.on("data", (chunk: Buffer | string) => {
    sizer.claim();
    pending.push(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
    void flushInput();
  });
  io.input.on("end", () => {
    running = false;
    wakeUp();
  });
  io.input.resume();
  io.output.on("resize", () => {
    sizer.want(viewSize());
    wakeUp();
  });

  let failures = 0;
  let quiet = 0;
  // The first read brings the scrollback; later reads bring one screen of
  // history, which is what scroll detection compares against.
  let historyLines = HISTORY_ON_CONNECT;
  while (running) {
    const snap = await readPane(opts, historyLines);
    if (snap === null) {
      io.output.write(
        "\x1b[0m\r\n[This VibeControls session has ended. Start a new session to keep working.]\r\n",
      );
      return 0;
    }
    if (snap === "error" || sendFailures >= MAX_CONSECUTIVE_FAILURES) {
      failures++;
      if (failures >= MAX_CONSECUTIVE_FAILURES) {
        io.output.write(
          "\x1b[0m\r\n[Lost the connection to the WezTerm session (wezterm-mux-server is not answering). Restart the terminal from VibeControls; if it keeps happening, run `vibe restart` on this machine.]\r\n",
        );
        return 1;
      }
    } else {
      failures = 0;
      void sizer
        .sync({ tabId: snap.tabId, cols: snap.cols, rows: snap.rows })
        .then((resized) => {
          if (resized) wakeUp();
        });
      const out = renderer.render(snap, viewSize());
      if (out.length > 0) {
        io.output.write(out);
        quiet = 0;
      } else {
        quiet++;
      }
      historyLines = snap.rows;
    }
    const delay =
      quiet > IDLE_AFTER_QUIET_FRAMES || failures > 0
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
  return 0;
}

/**
 * The message and exit code for a terminal server that could not start
 * listening. A taken port gets its own exit code, so the plugin tries the next
 * port instead of failing the terminal (BOFF-35861).
 */
export function describeServeFailure(
  err: unknown,
  port: number,
): { message: string; exitCode: number } {
  const text = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code: unknown }).code)
      : "";
  if (code === "EADDRINUSE" || /in use|EADDRINUSE/i.test(text)) {
    return {
      message: `error: port ${port} is already in use on this machine`,
      exitCode: PORT_IN_USE_EXIT_CODE,
    };
  }
  return { message: `error: ${text.split(/\r?\n/)[0]}`, exitCode: 1 };
}

if (import.meta.main) {
  // Set only so the standalone `vibe` binary runs this script; the wezterm
  // processes started from here must not inherit it.
  delete process.env.BUN_BE_BUN;
  let options: AttachOptions;
  try {
    options = parseAttachArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(
      `${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(2);
  }
  let run: Promise<number>;
  if (options.serve) {
    try {
      run = startPaneServer({
        paneId: options.paneId,
        wezterm: options.wezterm,
        host: options.serve.host,
        port: options.serve.port,
        credential: process.env.VIBE_TTYD_CREDENTIAL || undefined,
      }).done;
    } catch (err) {
      // A plain line for the plugin, which shows it to the person, instead of
      // Bun's uncaught-error dump with bundled page source (BOFF-35861).
      const failure = describeServeFailure(err, options.serve.port);
      process.stderr.write(`${failure.message}\n`);
      process.exit(failure.exitCode);
    }
  } else {
    run = runAttach(options);
  }
  run.then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stdout.write(
        `\r\n[The terminal bridge stopped: ${err instanceof Error ? err.message : String(err)}. Restart the terminal from VibeControls.]\r\n`,
      );
      process.exit(1);
    },
  );
}
