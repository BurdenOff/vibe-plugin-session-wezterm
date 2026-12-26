/**
 * Port choice for web terminal servers (BOFF-35861).
 *
 * Every agent profile on a machine runs its own copy of this plugin, and each
 * copy starts terminal servers on 127.0.0.1. The ports therefore have to be
 * free for the whole machine, not only for this profile. The SDK's probe binds
 * the wildcard address, which on Windows succeeds while another process
 * listens on 127.0.0.1 with the same port, so a second profile was handed the
 * port of the first one's terminal and its server died on start.
 *
 * A port counts as free here only when nothing answers on it and both the
 * loopback and the wildcard address can be bound. The pane server also exits
 * with its own code when the port was taken after all (another profile won a
 * race), so the caller can try the next port instead of failing.
 */
import { createConnection, createServer } from "node:net";

/** Exit code of the pane server when its port is already in use. */
export const PORT_IN_USE_EXIT_CODE = 3;

/** How many ports one terminal start tries before it gives up. */
export const TERMINAL_START_ATTEMPTS = 5;

/** Whether `port` can be used for a new terminal server. */
export type PortProbe = (port: number) => Promise<boolean>;

/** Whether something accepts connections on host:port right now. */
export function portAnswers(
  host: string,
  port: number,
  timeoutMs = 300,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const finish = (answered: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(answered);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** Whether host:port can be bound by this process right now. */
export function portBindable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    try {
      server.listen({ host, port, exclusive: true });
    } catch {
      resolve(false);
    }
  });
}

/**
 * The machine-wide check: nothing listens on the loopback port (any user,
 * any profile), and both the loopback and the wildcard address can be bound.
 */
export async function isTerminalPortFree(
  host: string,
  port: number,
): Promise<boolean> {
  if (await portAnswers(host, port)) return false;
  if (!(await portBindable(host, port))) return false;
  return portBindable("0.0.0.0", port);
}

/**
 * The first port from `start` on that is not excluded and that `isFree`
 * accepts. Throws when the whole range is taken.
 */
export async function pickTerminalPort(opts: {
  start: number;
  range: number;
  exclude: ReadonlySet<number>;
  isFree: PortProbe;
}): Promise<number> {
  for (let i = 0; i < opts.range; i++) {
    const port = opts.start + i;
    if (opts.exclude.has(port)) continue;
    if (await opts.isFree(port)) return port;
  }
  throw new Error(
    `No free port for a terminal server between ${opts.start} and ${opts.start + opts.range - 1}. Close terminals you no longer need, or stop other programs that use these ports.`,
  );
}

/**
 * What servers print when their port is taken: Bun and Node name the errno;
 * ttyd's libwebsockets reports the failed bind, for example
 * `lws_socket_bind: ERROR on binding fd 12 to port 7681 (-1 98)`.
 */
const PORT_IN_USE_TEXT: readonly RegExp[] = [
  /EADDRINUSE|address already in use/i,
  /(?:is )?port \d+ in use/i,
  /ERROR on binding fd \d+ to port \d+/i,
];

/** Whether a terminal server that just exited failed because its port was taken. */
export function exitedForPortInUse(
  exitCode: number | null,
  stderr: string,
): boolean {
  if (exitCode === PORT_IN_USE_EXIT_CODE) return true;
  return PORT_IN_USE_TEXT.some((pattern) => pattern.test(stderr));
}

const SOURCE_LINE = /^\s*\d+\s*\|/;
const CARET_LINE = /^\s*\^+\s*$/;
const STACK_LINE = /^\s*at\s/;
const RUNTIME_LINE = /^\s*Bun v\d/;

/**
 * A plain reason from a terminal server's stderr. Bun prints the source lines
 * around an uncaught error before the error itself; those lines are bundled
 * page markup, not a reason, so they are dropped together with stack frames.
 */
export function terminalStartReason(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(
      (line) =>
        line.trim() !== "" &&
        !SOURCE_LINE.test(line) &&
        !CARET_LINE.test(line) &&
        !STACK_LINE.test(line) &&
        !RUNTIME_LINE.test(line),
    );
  const errorLine = lines.find((line) => /^\s*(\w*error)\b/i.test(line));
  const reason = (errorLine ?? lines[lines.length - 1] ?? "").trim();
  return reason ? reason.slice(0, 300) : "no error output";
}
