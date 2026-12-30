/**
 * @vibecontrols/vibe-plugin-session-wezterm
 *
 * WezTerm + ttyd session provider plugin for VibeControls Agent.
 * Implements the full SessionProvider interface (23 methods + 8 aliases) using
 * WezTerm workspaces for terminal session management and ttyd for
 * browser-accessible web terminals.
 *
 * Cross-platform: works on Windows, macOS, and Linux.
 * Uses `wezterm-mux-server` for headless operation (similar to tmux's server).
 */

// Subprocess type not needed — we track PIDs only for restart resilience
import { spawn as spawnChild } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, uptime } from "node:os";
import { dirname, join as joinPath } from "node:path";
import { fileURLToPath } from "node:url";
import { Elysia } from "elysia";
import type {
  HostServices,
  ProfileContext,
  VibePlugin,
  VibePluginFactory,
} from "@vibecontrols/plugin-sdk/contract";
import {
  installBinary,
  resolveBinary,
  type BinaryDownload,
  type ToolPlatform,
} from "@vibecontrols/plugin-sdk/install";
import { createLifecycleHooks } from "@vibecontrols/plugin-sdk/lifecycle";
import { TypedStore } from "@vibecontrols/plugin-sdk/storage";
import {
  gracefulKill,
  isProcessAlive,
  sleep,
} from "@vibecontrols/plugin-sdk/subprocess";
import { BoundLogger } from "@vibecontrols/plugin-sdk/log";
import { TelemetryEmitter } from "@vibecontrols/plugin-sdk/telemetry";
import { ProviderRegistry } from "@vibecontrols/plugin-sdk/providers";
import {
  buildPosixEnvWrapperArgs,
  sanitizeSessionEnvironment,
  writeSelfUnlinkingEnvFile,
} from "./env-security.js";
import { prepareWindowsEnvLaunch } from "./windows-env.js";
import {
  countMuxClients,
  listMuxServerPids,
  muxUseCount,
  ownedMuxPid,
  parseMuxPanes,
  releaseOwnedMuxServer,
  waitForStartupPane,
  weztermCliArgs,
  type MuxOwnerRecord,
  type MuxPane,
  type SharedMuxStore,
} from "./mux-owner.js";
import {
  muxShareDir,
  muxUsers,
  processAlive,
  sharedMuxStore,
  type MuxUsers,
} from "./mux-share.js";
import { withMuxStartLock } from "./mux-start-lock.js";
import { commandInput, encodeKeys } from "./keys.js";
import {
  CTRL_C_METADATA_KEY,
  CTRL_C_UNAVAILABLE_KEY,
  consoleWrapperArgv,
  containsCtrlC,
  interruptUnsupportedReason,
  resolveWrapperRuntime,
  windowsComspec,
  windowsPaneShell,
  type WrapperRuntime,
} from "./console-ctrl.js";
import {
  TERMINAL_START_ATTEMPTS,
  exitedForPortInUse,
  isTerminalPortFree,
  pickTerminalPort,
  terminalStartReason,
} from "./terminal-port.js";
import {
  TTYD_WINDOWS_VERSION,
  installTtydWindows,
  installWeztermPortable,
  resolveTtydWindows,
  weztermPortableDir,
} from "./windows-tools.js";
import { createSingleFlight, type SingleFlight } from "./single-flight.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type SessionStatus = "active" | "inactive" | "terminated" | "error";

interface SessionConfig {
  /** Optional external ID (e.g. backend UUID). If provided the plugin uses it instead of generating one. */
  id?: string;
  name: string;
  command?: string;
  workingDirectory?: string;
  environment?: Record<string, string>;
  shell?: string;
  size?: { cols: number; rows: number };
  projectId?: string;
  /** Optional provider-native session name. */
  externalName?: string;
}

interface SessionInfo {
  id: string;
  name: string;
  status: SessionStatus;
  provider: string;
  command?: string;
  workingDirectory?: string;
  pid?: number;
  projectId?: string;
  createdAt: string;
  updatedAt?: string;
  terminal?: TerminalInfo;
  metadata?: Record<string, unknown>;
}

interface TerminalInfo {
  url: string;
  port: number;
  pid: number;
  /** Host the ttyd terminal-server binds to (ttyd transport). */
  host?: string;
  /** WebSocket path ttyd serves the PTY stream on (ttyd transport). */
  wsPath?: string;
  /** WebSocket subprotocols ttyd negotiates (ttyd transport). */
  subprotocols?: string[];
}

interface HealthCheckResult {
  ok: boolean;
  sessions: number;
  terminals: number;
  message?: string;
}

interface SystemSessionInfo {
  id: string;
  name: string;
  windows: number;
  attached: boolean;
  createdAt?: string;
}

interface SystemTerminalInfo {
  pid: number;
  port: number;
  sessionId?: string;
}

interface SessionProvider {
  readonly name: string;
  create(config: SessionConfig): Promise<SessionInfo>;
  terminate(sessionId: string): Promise<void>;
  getInfo(sessionId: string): Promise<SessionInfo | null>;
  list(): Promise<SessionInfo[]>;
  sendCommand(sessionId: string, command: string): Promise<void>;
  sendKeys(sessionId: string, keys: string): Promise<void>;
  sendInterrupt(sessionId: string): Promise<void>;
  captureOutput(sessionId: string): Promise<string>;
  rename(sessionId: string, newName: string): Promise<void>;
  toggleMouse(sessionId: string): Promise<boolean>;
  getTerminationStatus(
    sessionId: string,
  ): Promise<{ terminated: boolean; exists: boolean }>;
  getTerminalInfo(sessionId: string): Promise<TerminalInfo | null>;
  startTerminal(sessionId: string, port?: number): Promise<TerminalInfo>;
  stopTerminal(sessionId: string): Promise<void>;
  listSystemSessions(): Promise<SystemSessionInfo[]>;
  listSystemTerminals(): Promise<SystemTerminalInfo[]>;
  bulkKillSystemSessions(
    sessionIds: string[],
  ): Promise<{ killed: number; failed: number }>;
  bulkKillSystemTerminals(
    pids: number[],
  ): Promise<{ killed: number; failed: number }>;
  healthCheck(): Promise<HealthCheckResult>;
  getSessionsByProject(projectId: string): Promise<SessionInfo[]>;
  cleanup(): Promise<{ cleaned: number }>;

  // Core agent interface aliases (routes use these names)
  get(sessionId: string): Promise<SessionInfo | null>;
  kill(sessionId: string): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  capture(
    sessionId: string,
    options?: { lines?: number; pane?: string },
  ): Promise<string>;
  resize(sessionId: string, cols: number, rows: number): Promise<void>;
  listSystem(): Promise<SystemSessionInfo[]>;
  killSystem(sessionId: string): Promise<void>;
  killSystemTerminal(pid: number): Promise<void>;

  // Optional capability & extended capture methods
  getCapabilities?(): SessionProviderCapabilities;
  getScrollback?(sessionId: string, lines: number): Promise<string>;
  searchOutput?(
    sessionId: string,
    pattern: string,
  ): Promise<Array<{ line: number; content: string }>>;

  // Optional orphan discovery / adoption
  discoverOrphans?(): Promise<OrphanSessionInfo[]>;
  adopt?(externalName: string, displayName?: string): Promise<SessionInfo>;
}

interface OrphanSessionInfo {
  externalName: string;
  provider: string;
  windows: number;
  attached: boolean;
  createdAt?: string;
}

interface SessionProviderCapabilities {
  provider: string;
  features: {
    mouse: boolean;
    resize: boolean;
    capture: boolean;
    webTerminal: boolean;
    splitPanes: boolean;
    tabs: boolean;
    scrollback: boolean;
    clipboard: boolean;
    search: boolean;
  };
  platform: string[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PLUGIN_NAME = "session-wezterm";
const PLUGIN_PACKAGE_NAME = "@vibecontrols/vibe-plugin-session-wezterm";
const PLUGIN_VERSION = getPluginVersion();
const PROVIDER_NAME = "session-wezterm";
const STORAGE_NAMESPACE = "session-wezterm";
const STORAGE_KEY_SESSIONS = "sessions";
const STORAGE_KEY_TERMINALS = "terminals";
const STORAGE_KEY_MUX = "mux";
const TTYD_HOST = "127.0.0.1";
const TTYD_BASE_PORT = 7881;
const TTYD_PORT_RANGE = 200;

const WILDCARD_BIND_HOSTS = new Set(["", "0.0.0.0", "::", "[::]", "*"]);

function validateTtydCredential(credential: string): string {
  if (/[\s\r\n\0]/.test(credential)) {
    throw new Error(
      "ttyd credential must not contain whitespace or control characters",
    );
  }
  const sep = credential.indexOf(":");
  if (sep <= 0 || sep === credential.length - 1) {
    throw new Error("ttyd credential must be formatted as username:password");
  }
  return credential;
}

/**
 * Build hardened ttyd argv bound explicitly to loopback (`-i 127.0.0.1`).
 * Rejects wildcard bind hosts and attaches `-c user:pass` when a credential
 * is configured explicitly or via `VIBE_TTYD_CREDENTIAL`.
 */
export function buildTtydArgs(
  ttydCmd: string,
  port: number,
  targetArgs: readonly string[],
  options?: { host?: string; credential?: string },
): string[] {
  const host = (options?.host ?? TTYD_HOST).trim();
  if (WILDCARD_BIND_HOSTS.has(host)) {
    throw new Error(`Refusing to bind ttyd to wildcard host "${host}"`);
  }
  const args: string[] = [ttydCmd, "-i", host];
  const credential = options?.credential ?? process.env.VIBE_TTYD_CREDENTIAL;
  if (credential && credential.length > 0) {
    args.push("-c", validateTtydCredential(credential));
  }
  args.push(
    "-t",
    "fontSize=14",
    "-t",
    `theme={"background":"#1e1e1e","foreground":"#cccccc"}`,
    "-t",
    "macOptionClickForcesSelection=true",
    "-t",
    "rightClickSelectsWord=true",
    "-t",
    "scrollback=10000",
    "--writable",
    "--port",
    String(port),
    ...targetArgs,
  );
  return args;
}

/**
 * Official ttyd release assets per platform. The provider downloads the
 * correct one into the agent's binary cache (~/.boff/vibecontrols/tools) via
 * the SDK installer, so ttyd is owned + installed by THIS plugin — the thin
 * agent never installs it. "latest" keeps users on a current build; once
 * cached the binary is reused and resolved by ABSOLUTE PATH (immune to the
 * PATH snapshot `Bun.which` takes at process start, which made a mid-run
 * install invisible to the running daemon).
 *
 * ttyd ships NO static macOS binary — darwin-* is omitted so the /install
 * handler falls back to a manual `brew install ttyd`.
 */
const TTYD_DOWNLOADS: Partial<Record<ToolPlatform, BinaryDownload>> = {
  "linux-x64": {
    url: "https://github.com/tsl0922/ttyd/releases/latest/download/ttyd.x86_64",
    archive: "raw",
  },
  "linux-arm64": {
    url: "https://github.com/tsl0922/ttyd/releases/latest/download/ttyd.aarch64",
    archive: "raw",
  },
  "win32-x64": {
    url: "https://github.com/tsl0922/ttyd/releases/latest/download/ttyd.win32.exe",
    archive: "raw",
  },
};

function ttydManualInstallCommand(): string {
  if (process.platform === "darwin") return "brew install ttyd";
  if (process.platform === "win32") {
    return `download ttyd.win32.exe ${TTYD_WINDOWS_VERSION} from https://github.com/tsl0922/ttyd/releases/tag/${TTYD_WINDOWS_VERSION}, save it as ttyd.exe in a folder on PATH, then restart the terminal (newer Windows builds of ttyd crash when the browser connects)`;
  }
  return "install ttyd from your distro package manager or see https://github.com/tsl0922/ttyd#installation";
}

/**
 * Resolve or install the ttyd binary path. Terminal startup must not fall back
 * to a bare `ttyd.exe` on Windows: Bun surfaces that as an opaque uv_spawn
 * ENOENT after the session has already been created. Resolve/install first so
 * the failure is recoverable and diagnostic.
 */
async function ensureTtydBinary(log?: BoundLogger): Promise<string> {
  const existing = resolveTtyd();
  if (existing) return existing;

  log?.info("ttyd not found — attempting auto-install");
  const installLog = {
    info: (msg: string) => log?.info(msg),
    warn: (msg: string) => log?.warn(msg),
    error: (msg: string) => log?.error(msg),
  };
  try {
    const installed =
      process.platform === "win32"
        ? await installTtydWindows({ log: installLog })
        : await installBinary({
            name: "ttyd",
            downloads: TTYD_DOWNLOADS,
            versionMatcher: "ttyd version",
            log: installLog,
          });
    log?.info("ttyd auto-installed", { path: installed });
    return installed;
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new Error(
      `ttyd is not available and auto-install failed. ${ttydManualInstallCommand()}. Cause: ${cause}`,
      { cause: err },
    );
  }
}

/**
 * The ttyd this plugin runs, without downloading: on Windows only the pinned
 * build (see windows-tools.ts), elsewhere the shared cache or PATH.
 */
function resolveTtyd(): string | null {
  return process.platform === "win32"
    ? resolveTtydWindows()
    : resolveBinary("ttyd");
}

/**
 * How the web terminal shows a session: "pane" (default) mirrors the
 * session's WezTerm pane; "shell" (VIBE_WEZTERM_WEB_TERMINAL=shell) opens a
 * separate shell per connection, the behaviour before BOFF-33846.
 */
export function webTerminalMode(
  env: Record<string, string | undefined> = process.env,
): "pane" | "shell" {
  return env.VIBE_WEZTERM_WEB_TERMINAL?.trim().toLowerCase() === "shell"
    ? "shell"
    : "pane";
}

/** The attach bridge shipped next to this module (dist/attach.js, or src/attach.ts in development). */
function attachScriptPath(): string | null {
  return bundledScriptPath("attach");
}

/** The Windows Ctrl+C shell wrapper shipped next to this module (BOFF-35971). */
function consoleWrapScriptPath(): string | null {
  return bundledScriptPath("console-wrap");
}

/** A script shipped next to this module: `<base>.js` in dist, `<base>.ts` in development. */
function bundledScriptPath(base: string): string | null {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const name of [`${base}.js`, `${base}.ts`]) {
      const candidate = joinPath(here, name);
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    /* no file URL (bundled into another program) */
  }
  return null;
}

/**
 * The Bun that runs the plugin's helper scripts (attach bridge, pane server,
 * Ctrl+C wrapper): the agent's own Bun, else `bun` on PATH, else the
 * standalone `vibe` binary, which needs BUN_BE_BUN=1 (see console-ctrl.ts).
 */
function helperRuntime(): WrapperRuntime {
  return resolveWrapperRuntime(process.execPath, () =>
    Bun.which("bun", { PATH: process.env.PATH }),
  );
}

/**
 * Environment the attach bridge needs from whoever starts it (ttyd, or the
 * plugin for the pane server): BUN_BE_BUN=1 when the runtime is the
 * standalone `vibe` binary, so the binary runs the script instead of reading
 * it as a CLI command. The bridge removes it again for its own children.
 */
export function attachRuntimeEnv(
  runtime: WrapperRuntime = helperRuntime(),
): Record<string, string> {
  return runtime.kind === "standalone" ? { BUN_BE_BUN: "1" } : {};
}

/**
 * Whether the bridge serves the browser itself instead of ttyd: on Windows
 * by default (ttyd 1.7.4+ crashes on connect there, 1.7.3 drops extra
 * viewers). VIBE_WEZTERM_TERMINAL_SERVER=ttyd or =builtin overrides it.
 */
export function usePaneServer(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const choice = env.VIBE_WEZTERM_TERMINAL_SERVER?.trim().toLowerCase();
  if (choice === "ttyd") return false;
  if (choice === "builtin") return true;
  return platform === "win32";
}

/** Wait until a terminal server on 127.0.0.1:`port` answers, up to `ms`. */
async function waitForTerminalServer(
  port: number,
  ms = 5000,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://${TTYD_HOST}:${port}/token`, {
        signal: AbortSignal.timeout(1000),
      });
      await res.body?.cancel();
      if (res.status < 500) return true;
    } catch {
      /* not listening yet */
    }
    await sleep(100);
  }
  return false;
}

/** The command ttyd runs for one viewer of `paneId`, or null without a bridge. */
export function paneAttachCommand(paneId: number): string[] | null {
  const script = attachScriptPath();
  if (!script) return null;
  const runtime = helperRuntime();
  return [
    runtime.kind === "bun" ? runtime.bun : runtime.binary,
    script,
    "--pane",
    String(paneId),
    "--wezterm",
    resolveWeztermTool("wezterm"),
  ];
}

// ---------------------------------------------------------------------------
// WezTerm CLI list output shape
// ---------------------------------------------------------------------------

interface WeztermPaneInfo {
  window_id: number;
  tab_id: number;
  pane_id: number;
  workspace: string;
  size: string;
  title: string;
  cwd: string;
  cursor_x: number;
  cursor_y: number;
  cursor_visibility: string;
  cursor_shape: string;
  // wezterm cli list --format json may include additional fields
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Generate a short random hex ID (8 chars) for session identifiers.
 */
function generateId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Check if we are running on Windows.
 */
function isWindows(): boolean {
  return process.platform === "win32";
}

function getPluginVersion(): string {
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 10 && dir && dir !== dirname(dir); i++) {
      const pkgPath = joinPath(dir, "package.json");
      if (existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
            name?: string;
            version?: string;
          };
          if (
            pkg.name === PLUGIN_PACKAGE_NAME &&
            typeof pkg.version === "string"
          ) {
            return pkg.version;
          }
        } catch {
          /* malformed package.json — keep walking up */
        }
      }
      dir = dirname(dir);
    }
  } catch {
    /* fall through */
  }
  return "0.0.0";
}

/**
 * Well-known directories a wezterm install (winget / scoop / choco / brew /
 * AppImage wrapper) drops its binaries into, in priority order. Used to resolve
 * wezterm by ABSOLUTE PATH so a binary installed DURING this run is found even
 * though `Bun.which` snapshotted the process-start PATH (the classic Windows
 * "winget installed it but it's not on PATH until restart" trap).
 */
function weztermInstallDirs(): string[] {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  if (process.platform === "win32") {
    const localApp =
      process.env.LOCALAPPDATA || joinPath(home, "AppData", "Local");
    const progFiles = process.env.ProgramFiles || "C:\\Program Files";
    return [
      weztermPortableDir(),
      joinPath(localApp, "Programs", "WezTerm"),
      joinPath(progFiles, "WezTerm"),
      joinPath(home, "scoop", "shims"),
      joinPath(home, "scoop", "apps", "wezterm", "current"),
      "C:\\ProgramData\\chocolatey\\bin",
    ];
  }
  if (process.platform === "darwin") {
    return [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/Applications/WezTerm.app/Contents/MacOS",
    ];
  }
  return [joinPath(home, "bin"), "/usr/local/bin", "/usr/bin"];
}

// Cache the resolved absolute path for each wezterm tool once found, so we
// don't re-probe the filesystem on every exec. Only successful resolutions are
// cached — a miss stays unmemoised so a later install is picked up.
const weztermToolPathCache = new Map<string, string>();

/**
 * Resolve a wezterm tool ("wezterm" / "wezterm-mux-server") to a runnable path.
 * Prefers a live PATH lookup (honours the CURRENT, possibly-augmented PATH),
 * then probes the known install dirs by absolute path, and finally falls back
 * to the bare name so spawn surfaces a meaningful ENOENT if truly absent.
 */
function resolveWeztermTool(name: string): string {
  const cached = weztermToolPathCache.get(name);
  if (cached) return cached;
  const live = whichLive(name);
  if (live) {
    weztermToolPathCache.set(name, live);
    return live;
  }
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  for (const dir of weztermInstallDirs()) {
    const candidate = joinPath(dir, exe);
    if (existsSync(candidate)) {
      weztermToolPathCache.set(name, candidate);
      return candidate;
    }
  }
  return name;
}

function weztermToolResolvable(name: string): boolean {
  const resolved = resolveWeztermTool(name);
  return resolved !== name || whichLive(name) !== null;
}

function quoteCmdArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

function normalizeWindowsCommand(command: string[]): string[] {
  if (process.platform !== "win32") return command;
  const [cmd, ...args] = command;
  if (!cmd) return command;
  if (!/\.(cmd|bat)$/i.test(cmd)) return command;
  return [
    "cmd.exe",
    "/d",
    "/s",
    "/c",
    [cmd, ...args].map(quoteCmdArg).join(" "),
  ];
}

type BunSpawnSyncResult = ReturnType<typeof Bun.spawnSync> & {
  signalCode?: string | null;
};

function formatWeztermFailure(
  args: string[],
  result: BunSpawnSyncResult,
): string {
  const stdout = result.stdout?.toString("utf-8").trim() ?? "";
  const stderr = result.stderr?.toString("utf-8").trim() ?? "";
  const details = [
    `exitCode=${result.exitCode ?? "null"}`,
    result.signalCode ? `signal=${result.signalCode}` : null,
    stderr ? `stderr=${stderr}` : null,
    stdout ? `stdout=${stdout}` : null,
  ].filter((part): part is string => part !== null);
  return `wezterm ${args.join(" ")} failed (${details.join(", ") || "no output"})`;
}

/**
 * Execute a wezterm command and return its stdout. Throws on non-zero exit.
 */
function weztermExec(
  args: string[],
  extraEnv?: Record<string, string>,
): string {
  const result = Bun.spawnSync([resolveWeztermTool("wezterm"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
    ...(extraEnv
      ? { env: { ...process.env, ...extraEnv } as Record<string, string> }
      : {}),
  }) as BunSpawnSyncResult;
  if (result.exitCode !== 0) {
    throw new Error(formatWeztermFailure(args, result));
  }
  return result.stdout?.toString("utf-8").trimEnd() ?? "";
}

/**
 * Execute a wezterm command, returning true on success, false on failure.
 * Does not throw.
 */
function weztermExecSilent(args: string[]): boolean {
  try {
    const result = Bun.spawnSync([resolveWeztermTool("wezterm"), ...args], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Execute a `wezterm cli` subcommand and return stdout. Throws on non-zero exit.
 */
function weztermCliExec(
  args: string[],
  extraEnv?: Record<string, string>,
): string {
  return weztermExec(weztermCliArgs(args), extraEnv);
}

/**
 * Execute a `wezterm cli` subcommand silently. Returns true on success.
 */
function weztermCliExecSilent(args: string[]): boolean {
  return weztermExecSilent(weztermCliArgs(args));
}

/**
 * Type `text` into a pane. The text goes through stdin, not argv: control
 * bytes (Ctrl+C, Escape) and long commands survive intact on every platform,
 * and nothing typed shows up in a process listing. Throws on failure.
 */
function weztermSendText(paneId: number, text: string): void {
  const args = weztermCliArgs([
    "send-text",
    "--pane-id",
    String(paneId),
    "--no-paste",
  ]);
  const result = Bun.spawnSync([resolveWeztermTool("wezterm"), ...args], {
    stdin: new TextEncoder().encode(text),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  }) as BunSpawnSyncResult;
  if (result.exitCode !== 0) {
    throw new Error(formatWeztermFailure(args, result));
  }
}

/** Default pane size when the caller gives none; matches a typical browser terminal. */
const DEFAULT_PANE_SIZE = { cols: 120, rows: 30 };

/**
 * `--config` overrides that make `wezterm cli spawn` create the pane at the
 * requested size (the mux has no command to resize a pane afterwards).
 */
export function paneSizeConfigArgs(size?: {
  cols: number;
  rows: number;
}): string[] {
  const clamp = (v: number | undefined, min: number, max: number, d: number) =>
    typeof v === "number" && Number.isFinite(v)
      ? Math.min(max, Math.max(min, Math.floor(v)))
      : d;
  const cols = clamp(size?.cols, 20, 500, DEFAULT_PANE_SIZE.cols);
  const rows = clamp(size?.rows, 5, 200, DEFAULT_PANE_SIZE.rows);
  return [
    "--config",
    `initial_cols=${cols}`,
    "--config",
    `initial_rows=${rows}`,
  ];
}

/**
 * The mux's panes with their workspaces, or null when `wezterm cli list`
 * failed, so that callers can tell "no panes" from "could not ask"
 * (BOFF-33848, BOFF-35909).
 */
function weztermMuxPanes(): MuxPane[] | null {
  try {
    const raw = weztermCliExec(["list", "--format", "json"]).trim();
    if (raw === "" || raw === "[]") return [];
    return parseMuxPanes(raw);
  } catch {
    return null;
  }
}

/**
 * List all wezterm panes as JSON. Returns parsed array of pane info objects.
 */
function weztermListPanes(): WeztermPaneInfo[] {
  try {
    const raw = weztermCliExec(["list", "--format", "json"]);
    if (!raw || raw === "[]") return [];
    return JSON.parse(raw) as WeztermPaneInfo[];
  } catch {
    return [];
  }
}

/** Run a short command; its stdout, or null when it failed (BOFF-33848). */
function runQuiet(cmd: string[]): string | null {
  try {
    const result = Bun.spawnSync(cmd, {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5_000,
    });
    return result.exitCode === 0 ? result.stdout.toString() : null;
  } catch {
    return null;
  }
}

/** wezterm-mux-server PIDs of this user running now. */
function muxServerPids(): number[] {
  return listMuxServerPids(process.platform, runQuiet);
}

/**
 * Command names of the processes on terminal device `ttyName`
 * (`/dev/pts/3`), or null when ps cannot tell (BOFF-36143). Not used on
 * Windows.
 */
function ttyProcesses(ttyName: string): string[] | null {
  const out = runQuiet([
    "ps",
    "-t",
    ttyName.replace(/^\/dev\//, ""),
    "-o",
    "comm=",
  ]);
  if (out === null) return null;
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** Clients attached to the mux (WezTerm windows), or null (BOFF-36143). */
function weztermMuxClientCount(): number | null {
  try {
    return countMuxClients(
      weztermCliExec(["list-clients", "--format", "json"]),
    );
  } catch {
    return null;
  }
}

/**
 * What still uses the mux besides its own idle startup pane: session panes,
 * the user's panes and attached clients. Null when it cannot be told, which
 * keeps the server (BOFF-36143).
 */
function muxInUse(): number | null {
  return muxUseCount({
    panes: weztermMuxPanes(),
    clients: weztermMuxClientCount(),
    platform: process.platform,
    ttyProcesses,
    shell: process.env.SHELL,
  });
}

/** When this machine started, in ms since the epoch. */
function bootTimeMs(): number | undefined {
  try {
    return Date.now() - uptime() * 1000;
  } catch {
    return undefined;
  }
}

/** End process `pid` (and, on Windows, its children); whether it is gone. */
function endProcess(pid: number): boolean {
  if (isWindows()) {
    runQuiet(["taskkill.exe", "/PID", String(pid), "/T", "/F"]);
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  for (let i = 0; i < 20; i++) {
    if (!muxServerPids().includes(pid)) return true;
    Bun.sleepSync(100);
  }
  return !muxServerPids().includes(pid);
}

/**
 * Get the current ISO timestamp.
 */
function nowISO(): string {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// WeztermSessionProvider
// ---------------------------------------------------------------------------

interface PersistedTerminalEntry {
  sessionId: string;
  pid: number;
  port: number;
}

export class WeztermSessionProvider implements SessionProvider {
  readonly name = PROVIDER_NAME;

  /** Logger — bound to plugin source; no-op until init() supplies host logger. */
  private log: BoundLogger = new BoundLogger(undefined, PLUGIN_NAME);

  /** TypedStore handles — assigned in init() once host storage is available. */
  private sessionsStore: TypedStore<SessionInfo[]> | null = null;
  private terminalsStore: TypedStore<PersistedTerminalEntry[]> | null = null;
  /** The wezterm-mux-server this plugin started, if any (BOFF-33848). */
  private muxStore: TypedStore<MuxOwnerRecord> | null = null;
  /** The same record, shared by every agent profile of the account (BOFF-36143). */
  private muxShared: SharedMuxStore | null = null;
  /** This instance's marker among the account's running profiles (BOFF-36143). */
  private muxUsers: MuxUsers | null = null;

  /** In-memory map of ttyd PIDs keyed by session ID. */
  private ttydPids: Map<string, number> = new Map();

  /** In-memory map of ttyd port assignments keyed by session ID. */
  private ttydPorts: Map<string, number> = new Map();

  /**
   * In-memory-only sanitized environment per session.
   * Never persisted to disk, logged, or returned in session metadata/responses.
   */
  private sessionEnvs: Map<string, Record<string, string>> = new Map();

  // -----------------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------------

  /**
   * Initialise the provider with host services. Called from onServerStart.
   */
  async init(services: HostServices): Promise<void> {
    this.log = new BoundLogger(services.logger, PLUGIN_NAME);

    if (services.storage) {
      this.sessionsStore = new TypedStore<SessionInfo[]>(
        services.storage,
        STORAGE_NAMESPACE,
        STORAGE_KEY_SESSIONS,
        services.logger,
        PLUGIN_NAME,
      );
      this.terminalsStore = new TypedStore<PersistedTerminalEntry[]>(
        services.storage,
        STORAGE_NAMESPACE,
        STORAGE_KEY_TERMINALS,
        services.logger,
        PLUGIN_NAME,
      );
      this.muxStore = new TypedStore<MuxOwnerRecord>(
        services.storage,
        STORAGE_NAMESPACE,
        STORAGE_KEY_MUX,
        services.logger,
        PLUGIN_NAME,
      );
    }

    this.log.info("WeztermSessionProvider initialising", {
      provider: this.name,
    });

    // Auto-install wezterm if not available
    await this.ensureDependencies();

    // Tell the account's other agent profiles that this one uses the mux,
    // before connecting to it, so none of them stops it meanwhile
    // (BOFF-36143).
    this.joinMuxUsers();

    // Ensure mux server is running for headless operation
    await this.ensureMuxServer();

    // Reconcile persisted sessions against actual wezterm state
    await this.reconcileSessions();

    this.log.info("WeztermSessionProvider ready");
  }

  /**
   * Stop hook of the plugin, for every reason the agent gives (BOFF-35909):
   * `reload` (plugin reload or update, `vibe restart`, `vibe update`, and
   * `vibe stop`, which the agent hands as `reload` to plugins that do not
   * declare `stopReasons: ["stop"]`), `shutdown` (`vibe kill`, uninstall),
   * `stop` (`vibe stop`, for plugins that declare it) or none.
   *
   * Every reason takes the same path, and none of them ends a session:
   * it stops the ttyd terminal servers this provider started, and the
   * wezterm-mux-server only when this plugin started it and no pane besides
   * its own startup pane is left. A server the user started, or one that
   * still holds a session's pane, keeps running. The plugin has always ended
   * its ttyd servers on a reload as well (the lifecycle hook never passed the
   * reason on); a session's web terminal is opened again on request after
   * the reload. Keeping them for re-adoption would change the reload path
   * and is left for a change of its own.
   */
  async shutdown(context?: { reason?: string }): Promise<void> {
    this.log.info(
      `WeztermSessionProvider shutting down (${context?.reason ?? "no reason given"}) — stopping terminals`,
    );
    const stopPromises: Promise<void>[] = [];
    for (const [sessionId] of this.ttydPids) {
      stopPromises.push(this.stopTerminal(sessionId));
    }
    await Promise.allSettled(stopPromises);
    this.sessionEnvs.clear();
    try {
      await this.terminalsStore?.delete();
    } catch {
      /* ignore */
    }
    // The agent is going away (stop, kill, or uninstall that keeps the
    // data): stop the wezterm-mux-server this plugin started once nothing
    // uses it and no other agent profile of the account runs, so it does
    // not outlive the agents. A server the user started, one still serving
    // panes or attached windows, or one another profile still runs with, is
    // left alone (BOFF-33848, BOFF-36143).
    try {
      const stopped = await this.releaseMux();
      if (stopped) this.log.info(`Stopped ${stopped}`);
    } catch (err) {
      this.log.warn("shutdown: failed to stop wezterm-mux-server", {
        error: String(err),
      });
    }
    this.log.info("WeztermSessionProvider shutdown complete");
  }

  /**
   * Full teardown for `vibe nuke`. Force-reaps every ttyd terminal-server and
   * wezterm `vibe-*` workspace this plugin spawned, then clears the plugin's
   * persisted storage namespace (both the sessions and terminals keys).
   *
   * Unlike `shutdown()` this also ends the panes of the plugin's sessions —
   * a nuke is a complete teardown. Best-effort throughout:
   * a failure reaping one resource must not abort reaping the rest.
   *
   * @returns the human-readable labels of what was reaped.
   */
  async nuke(): Promise<string[]> {
    this.log.info(
      "WeztermSessionProvider nuke — reaping all spawned resources",
    );
    const reaped: string[] = [];

    // 1. Stop every ttyd terminal-server we spawned (graceful then forced).
    const sessionIds = [...this.ttydPids.keys()];
    const stopPromises = sessionIds.map((sessionId) =>
      this.stopTerminal(sessionId),
    );
    const results = await Promise.allSettled(stopPromises);
    const ttydKilled = results.filter((r) => r.status === "fulfilled").length;
    if (ttydKilled > 0) {
      reaped.push(`${ttydKilled} ttyd terminal-server(s)`);
    }

    // 2. Kill the wezterm panes for every `vibe-*` workspace this plugin owns.
    //    Match against persisted sessions so we only reap workspaces we created.
    let panesKilled = 0;
    let workspacesKilled = 0;
    try {
      const sessions = await this.loadSessions();
      const ownedWorkspaces = new Set(
        sessions.map((s) => this.getWorkspaceName(s)),
      );
      const panes = weztermListPanes();
      for (const workspace of ownedWorkspaces) {
        const wsPanes = panes.filter((p) => p.workspace === workspace);
        if (wsPanes.length === 0) continue;
        let killedAny = false;
        for (const pane of wsPanes) {
          if (
            weztermCliExecSilent([
              "kill-pane",
              "--pane-id",
              String(pane.pane_id),
            ])
          ) {
            panesKilled++;
            killedAny = true;
          }
        }
        if (killedAny) workspacesKilled++;
      }
    } catch (err) {
      this.log.warn("nuke: failed to reap wezterm panes", {
        error: String(err),
      });
    }
    if (workspacesKilled > 0) {
      reaped.push(
        `${panesKilled} wezterm pane(s) across ${workspacesKilled} workspace(s)`,
      );
    }

    // 3. Stop the wezterm-mux-server this plugin started, once nothing uses
    //    it and no other agent profile of the account runs. A server the
    //    user started, or one still serving their own panes or windows, is
    //    left alone (BOFF-33848, BOFF-36143).
    try {
      const stopped = await this.releaseMux();
      if (stopped) reaped.push(stopped);
    } catch (err) {
      this.log.warn("nuke: failed to stop wezterm-mux-server", {
        error: String(err),
      });
    }

    // 4. Clear the plugin's persisted storage namespace.
    try {
      await this.sessionsStore?.delete();
      await this.terminalsStore?.delete();
      await this.muxStore?.delete();
      reaped.push("session-wezterm storage");
    } catch (err) {
      this.log.warn("nuke: failed to clear storage", { error: String(err) });
    }

    this.ttydPids.clear();
    this.ttydPorts.clear();
    this.sessionEnvs.clear();

    this.log.info("WeztermSessionProvider nuke complete", { reaped });
    return reaped;
  }

  // -----------------------------------------------------------------------
  // SessionProvider — create / terminate / getInfo / list
  // -----------------------------------------------------------------------

  async create(config: SessionConfig): Promise<SessionInfo> {
    const sanitizedEnv = sanitizeSessionEnvironment(config.environment);

    // Attach-or-create on explicit externalName (workspace name).
    if (config.externalName) {
      const target = config.externalName;
      if (
        target.length === 0 ||
        target.length > 128 ||
        /[\0\r\n\s]/.test(target)
      ) {
        throw new Error(`Invalid externalName: ${target}`);
      }
      const sys = await this.listSystemSessions();
      if (sys.find((s) => s.name === target)) {
        this.log.info("create(): attaching to existing wezterm workspace", {
          target,
        });
        const adopted = await this.adopt(target, config.name);
        if (sanitizedEnv) {
          this.sessionEnvs.set(adopted.id, sanitizedEnv);
          // The workspace's shell is already running, so it cannot receive
          // new variables; say so instead of reporting them as applied.
          return {
            ...adopted,
            metadata: {
              ...adopted.metadata,
              environmentApplied: false,
              environmentNotAppliedCode: "ATTACHED_SESSION",
              environmentNotAppliedVariables: Object.keys(sanitizedEnv),
              environmentNotAppliedReason:
                "The session attached to a WezTerm workspace that was already running, so the vibe's environment variables did not reach its shell. Start a new session to get them.",
            },
          };
        }
        return adopted;
      }
      throw new Error(
        `No wezterm workspace named "${target}" — drop externalName to create a new one`,
      );
    }
    const id = config.id || generateId();
    const workspaceName = `vibe-${id.substring(0, 8)}`;
    const now = nowISO();

    if (sanitizedEnv) {
      this.sessionEnvs.set(id, sanitizedEnv);
    }

    this.log.info("Creating wezterm session", {
      id,
      name: config.name,
      workspaceName,
    });

    // Build wezterm cli spawn command
    const args: string[] = [
      "spawn",
      "--new-window",
      "--workspace",
      workspaceName,
    ];

    if (config.workingDirectory) {
      args.push("--cwd", config.workingDirectory);
    }

    // The server may have been stopped since this agent started (another
    // profile that started it stopped with no sessions left): start it again
    // rather than failing the new session (BOFF-35909). This runs before any
    // secret is written to disk, and a server that cannot start leads to the
    // same terminal-only session as a failed spawn below.
    let paneId: number | null = null;
    let createError: string | undefined;
    let muxReady = true;
    try {
      await this.ensureMuxServer();
    } catch (err) {
      muxReady = false;
      createError = `wezterm-mux-server is not running: ${
        err instanceof Error ? err.message : String(err)
      }`;
      this.log.error("Failed to create wezterm session", {
        id,
        error: createError,
      });
    }

    // Inject environment securely, inside the pane: the pane's shell is
    // started by the mux server, which never inherits the environment of this
    // `wezterm cli` client (BOFF-25788). On POSIX the shell sources and
    // immediately unlinks a 0600 temp env file before exec'ing the shell; on
    // Windows cmd.exe / PowerShell read and delete a private temp file (see
    // windows-env.ts). No value goes on argv or through send-text. The
    // variables are NOT passed as the client's OS env: a client that
    // auto-starts the mux server would hand them to every later pane.
    let ctrlC: Record<string, unknown> = {};
    const envBundle =
      muxReady && sanitizedEnv && !isWindows()
        ? writeSelfUnlinkingEnvFile(sanitizedEnv)
        : null;
    const windowsEnv =
      muxReady && sanitizedEnv && isWindows()
        ? prepareWindowsEnvLaunch(
            sanitizedEnv,
            config.shell?.trim() || process.env.ComSpec || "cmd.exe",
          )
        : null;
    const envFiles = {
      scheduleFallbackCleanup: () => {
        envBundle?.scheduleFallbackCleanup();
        windowsEnv?.scheduleFallbackCleanup();
      },
      cleanup: () => {
        envBundle?.cleanup();
        windowsEnv?.cleanup();
      },
    };
    if (envBundle) {
      args.push(
        "--",
        ...buildPosixEnvWrapperArgs(envBundle.filePath, config.shell),
      );
    } else if (isWindows()) {
      // Windows: start the shell (with the vibe's variables, when it has any)
      // through the Ctrl+C wrapper, so Ctrl+C stops programs running in it
      // (BOFF-35971; see console-ctrl.ts).
      if (windowsEnv && windowsEnv.notApplied.length > 0) {
        this.log.warn(
          "Some environment variables cannot be set in this shell",
          {
            id,
            keys: windowsEnv.notApplied,
          },
        );
      }
      const pane = consoleWrapperArgv(
        helperRuntime(),
        consoleWrapScriptPath(),
        windowsEnv?.program ?? [windowsPaneShell(config.shell, process.env)],
        windowsComspec(process.env),
      );
      if (pane.wrapped) {
        ctrlC = { [CTRL_C_METADATA_KEY]: true };
        args.push("--", ...pane.argv);
      } else {
        // The old direct start keeps the pane working; interrupts then say
        // that Ctrl+C cannot stop programs here, and why.
        this.log.warn(
          `Starting the session without the Ctrl+C helper because ${pane.reason}; Ctrl+C will not stop programs in it`,
          { id },
        );
        ctrlC = {
          [CTRL_C_METADATA_KEY]: false,
          [CTRL_C_UNAVAILABLE_KEY]: pane.reason,
        };
        if (windowsEnv) args.push("--", ...windowsEnv.program);
        else if (config.shell) args.push("--", config.shell);
      }
    } else if (config.shell) {
      // If a shell is specified, use it as the program to run
      args.push("--", config.shell);
    }

    if (muxReady) {
      try {
        // wezterm cli spawn returns the pane_id of the created pane. The size
        // overrides give the pane the requested size (default 120x30).
        const paneIdStr = weztermExec([
          ...paneSizeConfigArgs(config.size),
          ...weztermCliArgs(args),
        ]);
        envFiles.scheduleFallbackCleanup();
        paneId = parseInt(paneIdStr.trim(), 10);
        if (isNaN(paneId)) {
          throw new Error(
            `wezterm cli spawn returned invalid pane_id: ${paneIdStr}`,
          );
        }
      } catch (err) {
        createError = err instanceof Error ? err.message : String(err);
        this.log.error("Failed to create wezterm session", {
          id,
          error: createError,
        });

        // Windows WezTerm 20240203 can create the mux workspace while Bun reports
        // a GUI-subsystem process exit as `exitCode=null` with no stderr. Confirm
        // by probing the mux state before falling back.
        await sleep(100);
        const recovered = this.findPaneInWorkspace(workspaceName);
        if (recovered) {
          envFiles.scheduleFallbackCleanup();
          paneId = recovered.pane_id;
          this.log.warn("Recovered wezterm pane after spawn reported failure", {
            id,
            workspaceName,
            paneId,
            createError,
          });
        } else {
          envFiles.cleanup();
        }
      }
    }

    // If an initial command is given, type it and press Enter.
    if (paneId !== null && config.command) {
      try {
        weztermSendText(paneId, commandInput(config.command));
      } catch (err) {
        this.log.warn("Could not type the initial command into the session", {
          id,
          error: String(err),
        });
      }
    }

    // Get the PID of the pane's process
    const pid = paneId !== null ? this.getPanePid(paneId) : null;

    const info: SessionInfo = {
      id,
      name: config.name,
      status: "active",
      provider: this.name,
      command: config.command,
      workingDirectory: config.workingDirectory,
      pid: pid ?? undefined,
      projectId: config.projectId,
      createdAt: now,
      updatedAt: now,
      metadata: {
        ...(paneId !== null ? { weztermPaneId: paneId } : {}),
        weztermWorkspace: workspaceName,
        shell: config.shell,
        size: config.size,
        ...(paneId !== null ? ctrlC : {}),
        ...(paneId === null
          ? {
              terminalOnly: true,
              weztermCreateError: createError ?? "wezterm pane was not created",
            }
          : {}),
        // Variables the pane's shell could not take (names only, BOFF-25788).
        // A ttyd-backed record (no pane) gets them through ttyd's own env.
        ...(paneId !== null && windowsEnv?.reason
          ? {
              environmentApplied: false,
              environmentNotAppliedReason: windowsEnv.reason,
              // Stable code, shell and variable names (never values) so the
              // app can show the reason in the user's language.
              ...(windowsEnv.code
                ? { environmentNotAppliedCode: windowsEnv.code }
                : {}),
              ...(windowsEnv.shellName
                ? { environmentNotAppliedShell: windowsEnv.shellName }
                : {}),
              environmentNotAppliedVariables: windowsEnv.notApplied,
            }
          : {}),
      },
    };

    await this.saveSession(info);

    if (paneId === null) {
      this.log.warn(
        "WezTerm pane unavailable; created ttyd-backed session record",
        {
          id,
          workspaceName,
          createError,
        },
      );
    } else {
      this.log.info("WezTerm session created", {
        id,
        workspaceName,
        paneId,
        pid,
      });
    }
    return info;
  }

  private findPaneInWorkspace(workspaceName: string): WeztermPaneInfo | null {
    const panes = weztermListPanes().filter(
      (p) => p.workspace === workspaceName,
    );
    return panes[0] ?? null;
  }

  private refreshSessionStatus(session: SessionInfo): boolean {
    if (session.status === "terminated") return false;

    const terminalInfo = this.getRunningTerminalInfo(session.id);
    const hasPane = this.getPaneId(session) !== null;
    const exists = hasPane
      ? this.workspaceExists(this.getWorkspaceName(session))
      : terminalInfo !== null;
    let changed = false;

    if (!exists && session.status === "active") {
      session.status = "inactive";
      session.updatedAt = nowISO();
      session.terminal = undefined;
      changed = true;
    } else if (exists && session.status === "inactive") {
      session.status = "active";
      session.updatedAt = nowISO();
      changed = true;
    }

    if (terminalInfo) {
      session.terminal = terminalInfo;
    }

    return changed;
  }

  async terminate(sessionId: string): Promise<void> {
    this.sessionEnvs.delete(sessionId);
    const session = await this.getInfo(sessionId);
    if (!session) {
      this.log.warn("Terminate called for unknown session", { sessionId });
      return;
    }

    const workspaceName = this.getWorkspaceName(session);
    this.log.info("Terminating wezterm session", {
      sessionId,
      workspaceName,
    });

    // Stop terminal first if running
    if (this.ttydPids.has(sessionId)) {
      await this.stopTerminal(sessionId);
    }

    // Kill all panes in the workspace
    const panes = weztermListPanes().filter(
      (p) => p.workspace === workspaceName,
    );
    for (const pane of panes) {
      weztermCliExecSilent(["kill-pane", "--pane-id", String(pane.pane_id)]);
    }

    // If no panes were found, try killing the stored pane directly
    if (panes.length === 0) {
      const paneId = this.getPaneId(session);
      if (paneId !== null) {
        weztermCliExecSilent(["kill-pane", "--pane-id", String(paneId)]);
      }
    }

    // Update stored state
    session.status = "terminated";
    session.updatedAt = nowISO();
    session.terminal = undefined;
    await this.saveSession(session);

    this.log.info("WezTerm session terminated", { sessionId });
  }

  async getInfo(sessionId: string): Promise<SessionInfo | null> {
    const sessions = await this.loadSessions();
    const session = sessions.find((s) => s.id === sessionId) ?? null;

    if (session) {
      if (this.refreshSessionStatus(session)) {
        await this.saveSession(session);
      }
    }

    return session;
  }

  async list(): Promise<SessionInfo[]> {
    const sessions = await this.loadSessions();
    let changed = false;
    for (const session of sessions) {
      changed = this.refreshSessionStatus(session) || changed;
    }
    if (changed) await this.saveSessions(sessions);
    return sessions;
  }

  // -----------------------------------------------------------------------
  // SessionProvider — command / keys / interrupt / capture
  // -----------------------------------------------------------------------

  async sendCommand(sessionId: string, command: string): Promise<void> {
    const session = await this.requireSession(sessionId);
    const paneId = this.requirePaneId(session);

    this.log.debug("Sending command", { sessionId, length: command.length });
    try {
      weztermSendText(paneId, commandInput(command));
    } catch (err) {
      this.log.error("Failed to send command", {
        sessionId,
        error: String(err),
      });
      throw new Error(
        `Failed to send command to session ${sessionId}: ${err}`,
        { cause: err },
      );
    }
  }

  async sendKeys(sessionId: string, keys: string): Promise<void> {
    const session = await this.requireSession(sessionId);
    const paneId = this.requirePaneId(session);

    this.log.debug("Sending keys", { sessionId, length: keys.length });
    let unsupported: string | null = null;
    try {
      // tmux key names (Enter, C-c, Up, F5, ...) become the bytes of those
      // keys; any other text is typed as it is.
      const bytes = encodeKeys(keys);
      weztermSendText(paneId, bytes);
      if (containsCtrlC(bytes))
        unsupported = this.interruptUnsupported(session);
    } catch (err) {
      this.log.error("Failed to send keys", {
        sessionId,
        error: String(err),
      });
      throw new Error(`Failed to send keys to session ${sessionId}: ${err}`, {
        cause: err,
      });
    }
    if (unsupported) throw new Error(unsupported);
  }

  async sendInterrupt(sessionId: string): Promise<void> {
    const session = await this.requireSession(sessionId);
    const paneId = this.requirePaneId(session);

    this.log.debug("Sending interrupt (Ctrl+C)", { sessionId });
    try {
      weztermSendText(paneId, "\x03");
    } catch (err) {
      this.log.error("Failed to send interrupt", {
        sessionId,
        error: String(err),
      });
      throw new Error(
        `Failed to send interrupt to session ${sessionId}: ${err}`,
        { cause: err },
      );
    }
    const unsupported = this.interruptUnsupported(session);
    if (unsupported) throw new Error(unsupported);
  }

  /**
   * Why Ctrl+C typed into this session cannot stop a running program, or
   * null when it can (BOFF-35971).
   */
  private interruptUnsupported(session: SessionInfo): string | null {
    return interruptUnsupportedReason(
      session.id,
      process.platform,
      session.metadata,
    );
  }

  async captureOutput(sessionId: string): Promise<string> {
    const session = await this.requireSession(sessionId);
    const paneId = this.requirePaneId(session);

    this.log.debug("Capturing output", { sessionId });
    try {
      const output = weztermCliExec(["get-text", "--pane-id", String(paneId)]);
      return output;
    } catch (err) {
      this.log.error("Failed to capture output", {
        sessionId,
        error: String(err),
      });
      throw new Error(
        `Failed to capture output from session ${sessionId}: ${err}`,
        { cause: err },
      );
    }
  }

  // -----------------------------------------------------------------------
  // SessionProvider — rename / toggleMouse / getTerminationStatus
  // -----------------------------------------------------------------------

  async rename(sessionId: string, newName: string): Promise<void> {
    const session = await this.requireSession(sessionId);

    this.log.info("Renaming session", {
      sessionId,
      from: session.name,
      to: newName,
    });

    try {
      // Rename the display name in our records
      session.name = newName;
      session.updatedAt = nowISO();
      await this.saveSession(session);
    } catch (err) {
      this.log.error("Failed to rename session", {
        sessionId,
        error: String(err),
      });
      throw new Error(`Failed to rename session ${sessionId}: ${err}`, {
        cause: err,
      });
    }

    // Also try to rename the wezterm workspace for cosmetic purposes
    const oldWorkspace = this.getWorkspaceName(session);
    const newWorkspace = `vibe-${session.id}`;
    weztermCliExecSilent([
      "rename-workspace",
      "--workspace",
      oldWorkspace,
      newWorkspace,
    ]);
  }

  /**
   * WezTerm sessions have no mouse mode to switch. The web terminal shows the
   * pane through the attach bridge (and on Windows through the plugin's own
   * pane page): the wheel always scrolls that page's history, and mouse
   * events are not passed to the pane. Answering `true` here made the agent
   * report "Mouse mode is on" while nothing changed (BOFF-35863), so the
   * state is reported as it is: off, and it stays off. The agent answers a
   * request to turn it on with "Mouse mode stays off for this kind of
   * session", and `getCapabilities()` tells it not to offer the switch.
   */
  async toggleMouse(sessionId: string): Promise<boolean> {
    this.log.debug("toggleMouse: WezTerm sessions have no mouse mode", {
      sessionId,
    });
    return false;
  }

  async getTerminationStatus(
    sessionId: string,
  ): Promise<{ terminated: boolean; exists: boolean }> {
    const sessions = await this.loadSessions();
    const session = sessions.find((s) => s.id === sessionId);

    if (!session) {
      return { terminated: true, exists: false };
    }

    const exists =
      this.getPaneId(session) !== null
        ? this.workspaceExists(this.getWorkspaceName(session))
        : this.getRunningTerminalInfo(sessionId) !== null;

    return {
      terminated: session.status === "terminated" || !exists,
      exists,
    };
  }

  // -----------------------------------------------------------------------
  // SessionProvider — terminal (ttyd) management
  // -----------------------------------------------------------------------

  async getTerminalInfo(sessionId: string): Promise<TerminalInfo | null> {
    return this.getRunningTerminalInfo(sessionId);
  }

  // Concurrent starts of one session's terminal share one start, so a
  // second ttyd is never spawned for the same session (BOFF-34024).
  private readonly terminalStart: SingleFlight<TerminalInfo> =
    createSingleFlight<TerminalInfo>();

  async startTerminal(sessionId: string, port?: number): Promise<TerminalInfo> {
    return this.terminalStart(sessionId, () =>
      this.startTerminalNow(sessionId, port),
    );
  }

  private async startTerminalNow(
    sessionId: string,
    port?: number,
  ): Promise<TerminalInfo> {
    const session = await this.requireSession(sessionId);
    const paneId = this.getPaneId(session);

    // If already running, return existing info
    const existing = this.getRunningTerminalInfo(sessionId);
    if (existing) {
      this.log.debug("Terminal already running", { sessionId, ...existing });
      return existing;
    }

    // Spawn ttyd process.
    // wezterm has no `tmux attach` equivalent, so ttyd runs the plugin's
    // attach bridge (src/attach.ts), which draws the session's pane and types
    // into it: every viewer and every reconnect sees the same shell, and the
    // CLI's exec/capture work on what the browser shows. Sessions without a
    // pane (spawn failed) and VIBE_WEZTERM_WEB_TERMINAL=shell keep the older
    // behaviour of a separate shell per connection.
    const cwd = session.workingDirectory || homedir();
    // Default shell is platform-aware: Windows has no /bin/bash, so fall back
    // to the comspec (cmd.exe) there and to $SHELL/bash on POSIX systems.
    const defaultShell = isWindows()
      ? process.env.ComSpec || "cmd.exe"
      : process.env.SHELL || "/bin/bash";
    const shell = (session.metadata?.shell as string) || defaultShell;

    // Build the ttyd shell environment.
    // Set wezterm-identifying vars, and if the agent itself is running inside
    // a different provider (e.g. tmux), remove that provider's vars so the
    // ttyd shell correctly identifies as wezterm-managed.
    const ttydEnv: Record<string, string | undefined> = { ...process.env };

    const attach =
      paneId !== null && webTerminalMode() === "pane"
        ? paneAttachCommand(paneId)
        : null;
    if (paneId !== null && webTerminalMode() === "pane" && !attach) {
      this.log.warn(
        "attach bridge not found next to the plugin; the web terminal opens a separate shell",
        { sessionId },
      );
    }

    // Set wezterm identity for a separate shell next to a mux pane. Not for
    // the attach bridge: its own `wezterm cli` calls must reach the mux
    // exactly like the plugin's do, and a placeholder socket path would make
    // them start a second, empty mux server. Windows fallback sessions are
    // ttyd-backed and intentionally have no pane id.
    if (paneId !== null && !attach) {
      ttydEnv.WEZTERM_PANE = String(paneId);
      ttydEnv.WEZTERM_UNIX_SOCKET =
        process.env.WEZTERM_UNIX_SOCKET || "managed-by-vibecontrols";
    }
    if (attach) Object.assign(ttydEnv, attachRuntimeEnv());
    ttydEnv.TERM_PROGRAM = "WezTerm";
    ttydEnv.VIBECONTROLS_PROVIDER = "wezterm";

    // If the agent is running inside another provider, clean those vars.
    // Each provider registers the env vars that identify it; when spawning
    // a session for a *different* provider we strip the inherited ones.
    const otherProviderVars: Record<string, string[]> = {
      tmux: ["TMUX", "TMUX_PANE", "TMUX_PLUGIN_MANAGER_PATH"],
      screen: ["STY", "WINDOW"],
      zellij: ["ZELLIJ", "ZELLIJ_SESSION_NAME", "ZELLIJ_PANE_ID"],
    };
    for (const vars of Object.values(otherProviderVars)) {
      for (const v of vars) {
        if (v in ttydEnv) delete ttydEnv[v];
      }
    }

    const sessionEnv = this.sessionEnvs.get(sessionId);
    if (sessionEnv) {
      for (const [k, v] of Object.entries(sessionEnv)) {
        ttydEnv[k] = v;
      }
    }

    // Ports already handed out by this profile (a server may not have bound
    // its port yet) plus ports that failed during this start are skipped;
    // everything else is checked machine-wide, so another agent profile's
    // terminals are never picked (BOFF-35861).
    const tried = new Set<number>();
    let launched: { child: ReturnType<typeof Bun.spawn>; port: number } | null =
      null;
    for (let attempt = 1; !launched; attempt++) {
      const assignedPort =
        port ??
        (await pickTerminalPort({
          start: TTYD_BASE_PORT,
          range: TTYD_PORT_RANGE,
          exclude: new Set([...this.ttydPorts.values(), ...tried]),
          isFree: (candidate) => isTerminalPortFree(TTYD_HOST, candidate),
        }));
      tried.add(assignedPort);
      this.log.info("Starting ttyd terminal", {
        sessionId,
        paneId,
        port: assignedPort,
        attempt,
      });
      const result = await this.launchTerminalServer({
        sessionId,
        port: assignedPort,
        attach,
        shell,
        cwd,
        env: ttydEnv,
      });
      if (result.ok) {
        launched = { child: result.child, port: assignedPort };
        break;
      }
      const retry =
        result.portInUse &&
        port === undefined &&
        attempt < TERMINAL_START_ATTEMPTS;
      this.log.warn("terminal server did not start", {
        sessionId,
        port: assignedPort,
        attempt,
        reason: result.reason,
        retry,
      });
      if (!retry) {
        throw new Error(
          result.portInUse
            ? `The terminal could not start: port ${assignedPort} is already in use by another program or agent profile on this machine. Try again; if it keeps failing, close terminals you no longer need or run \`vibe restart\`.`
            : `The terminal could not start (${result.serverName} exited with code ${result.exitCode ?? "unknown"} on port ${assignedPort}): ${result.reason}`,
        );
      }
    }
    const { child, port: assignedPort } = launched;
    if (!child.pid) {
      throw new Error("Failed to start ttyd — no PID returned");
    }

    // Store references
    this.ttydPids.set(sessionId, child.pid);
    this.ttydPorts.set(sessionId, assignedPort);
    await this.persistTerminals();

    const terminalInfo: TerminalInfo = {
      url: `http://localhost:${assignedPort}`,
      port: assignedPort,
      pid: child.pid,
      host: "127.0.0.1",
      wsPath: "/ws",
      subprotocols: ["tty"],
    };

    // Update session record with terminal info
    session.status = "active";
    session.terminal = terminalInfo;
    session.updatedAt = nowISO();
    await this.saveSession(session);

    this.log.info("ttyd terminal started", {
      sessionId,
      port: assignedPort,
      pid: child.pid,
    });

    return terminalInfo;
  }

  /**
   * Start one terminal server on `port` and check that it came up. A server
   * that exits at once is reported with a plain reason, and whether it failed
   * because the port was taken, so the caller can try another port. A server
   * that did not come up is never left running (BOFF-35861).
   */
  private async launchTerminalServer(opts: {
    sessionId: string;
    port: number;
    attach: string[] | null;
    shell: string;
    cwd: string;
    env: Record<string, string | undefined>;
  }): Promise<
    | { ok: true; child: ReturnType<typeof Bun.spawn> }
    | {
        ok: false;
        portInUse: boolean;
        exitCode: number | null;
        reason: string;
        serverName: string;
      }
  > {
    const { attach, port } = opts;
    // Windows: the attach bridge serves the browser itself (pane-server.ts),
    // because ttyd's Windows builds crash or drop viewers. Elsewhere ttyd
    // serves the browser and runs the bridge per connection.
    const paneServer =
      attach && usePaneServer()
        ? [...attach, "--serve", "--host", TTYD_HOST, "--port", String(port)]
        : null;
    const serverName = paneServer ? "the terminal server" : "ttyd";
    const ttydCmd = paneServer
      ? (attach?.[0] ?? "bun")
      : await ensureTtydBinary(this.log);
    let child: ReturnType<typeof Bun.spawn>;
    try {
      child = Bun.spawn(
        paneServer ?? buildTtydArgs(ttydCmd, port, attach ?? [opts.shell]),
        {
          stdout: "ignore",
          // Pipe stderr so a server that exits on launch (port already bound,
          // missing mux target, bad binary) is DIAGNOSABLE instead of being
          // stored with a soon-dead PID that only surfaces downstream as the
          // opaque "Terminal not running for this session". Drained (capped)
          // below so the pipe never blocks a long-lived server.
          stderr: "pipe",
          stdin: "ignore",
          cwd: opts.cwd,
          env: opts.env as Record<string, string>,
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/ENOENT|no such file|not found|uv_spawn/i.test(message)) {
        throw new Error(
          paneServer
            ? `The terminal server could not be started with "${ttydCmd}". Reinstall the agent (it needs Bun), then run \`vibe restart\`. Cause: ${message}`
            : `ttyd binary could not be spawned at "${ttydCmd}". ${ttydManualInstallCommand()}. Cause: ${message}`,
          { cause: err },
        );
      }
      throw err;
    }

    let stderrText = "";
    let stderrDone: Promise<void> = Promise.resolve();
    const stderrStream = child.stderr as ReadableStream<Uint8Array> | undefined;
    if (stderrStream && typeof stderrStream.getReader === "function") {
      stderrDone = (async () => {
        try {
          const reader = stderrStream.getReader();
          const dec = new TextDecoder();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (stderrText.length < 8192)
              stderrText += dec.decode(value, { stream: true });
          }
        } catch {
          // stream closed/cancelled — nothing to capture
        }
      })();
    }

    // A server that exited is reported with its plain reason, and whether its
    // port was taken, so the caller can try another port.
    const exitedResult = async () => {
      // Let the stderr of a process that already exited arrive in full.
      await Promise.race([stderrDone, sleep(200)]);
      const exitCode = child.exitCode;
      this.log.error("ttyd exited immediately after launch", {
        sessionId: opts.sessionId,
        port,
        exitCode,
        stderr: terminalStartReason(stderrText),
      });
      return {
        ok: false as const,
        portInUse: exitedForPortInUse(exitCode, stderrText),
        exitCode,
        reason: terminalStartReason(stderrText),
        serverName,
      };
    };
    const hasExited = () =>
      !child.pid || child.exitCode !== null || !isProcessAlive(child.pid);

    // Give the server a moment to bind the port, then confirm it survived.
    await sleep(500);
    if (hasExited()) return exitedResult();
    if (paneServer && !(await waitForTerminalServer(port))) {
      // A server that is slow to bind (a loaded machine) can still find the
      // port taken and exit after the first check: that is a failed start
      // too, never a dead PID handed back as a running terminal.
      if (hasExited()) return exitedResult();
      this.log.warn("terminal server is slow to answer; continuing", {
        sessionId: opts.sessionId,
        port,
      });
    }
    return { ok: true, child };
  }

  async stopTerminal(sessionId: string): Promise<void> {
    // A start still running would record its ttyd after this stop looked:
    // wait for it, so the stop ends that ttyd too (BOFF-34024).
    await this.terminalStart.settled(sessionId);
    const pid = this.ttydPids.get(sessionId);
    if (!pid) {
      this.log.debug("No ttyd process found for session", { sessionId });
      return;
    }

    this.log.info("Stopping ttyd terminal", {
      sessionId,
      pid,
    });

    await gracefulKill(pid);

    this.ttydPids.delete(sessionId);
    this.ttydPorts.delete(sessionId);
    await this.persistTerminals();

    // Clear terminal from session record
    const session = await this.getInfo(sessionId);
    if (session) {
      session.terminal = undefined;
      session.updatedAt = nowISO();
      await this.saveSession(session);
    }

    this.log.info("ttyd terminal stopped", { sessionId });
  }

  // -----------------------------------------------------------------------
  // SessionProvider — system-level listing and bulk operations
  // -----------------------------------------------------------------------

  async listSystemSessions(): Promise<SystemSessionInfo[]> {
    try {
      const panes = weztermListPanes();
      if (panes.length === 0) return [];

      // Group panes by workspace to produce one entry per workspace
      const workspaceMap = new Map<
        string,
        { panes: WeztermPaneInfo[]; windows: Set<number> }
      >();

      for (const pane of panes) {
        const ws = pane.workspace || "default";
        if (!workspaceMap.has(ws)) {
          workspaceMap.set(ws, { panes: [], windows: new Set() });
        }
        const entry = workspaceMap.get(ws)!;
        entry.panes.push(pane);
        entry.windows.add(pane.window_id);
      }

      const results: SystemSessionInfo[] = [];
      for (const [workspace, data] of workspaceMap) {
        results.push({
          id: workspace,
          name: workspace,
          windows: data.windows.size,
          attached: false, // wezterm cli list doesn't expose attachment state
        });
      }

      return results;
    } catch {
      return [];
    }
  }

  async listSystemTerminals(): Promise<SystemTerminalInfo[]> {
    const terminals: SystemTerminalInfo[] = [];

    for (const [sessionId, pid] of this.ttydPids) {
      const port = this.ttydPorts.get(sessionId);
      if (pid && port !== undefined) {
        terminals.push({
          pid,
          port,
          sessionId,
        });
      }
    }

    // Also look for any orphaned ttyd processes via pgrep (Unix only)
    if (!isWindows()) {
      try {
        const pgrepResult = Bun.spawnSync(["pgrep", "-a", "ttyd"], {
          stdout: "pipe",
          stderr: "pipe",
          timeout: 5000,
        });
        const raw = pgrepResult.stdout.toString().trim();

        if (raw) {
          for (const line of raw.split("\n")) {
            const parts = line.trim().split(/\s+/);
            const pid = parseInt(parts[0] ?? "0", 10);
            if (!pid) continue;

            // Skip already-tracked processes
            const alreadyTracked = [...this.ttydPids.values()].includes(pid);
            if (alreadyTracked) continue;

            // Try to extract port from command line
            const portIdx = parts.indexOf("--port");
            const port =
              portIdx !== -1 ? parseInt(parts[portIdx + 1] ?? "0", 10) : 0;

            terminals.push({ pid, port: port || 0 });
          }
        }
      } catch {
        // pgrep returns non-zero when no processes found — that's fine
      }
    }

    return terminals;
  }

  async bulkKillSystemSessions(
    sessionIds: string[],
  ): Promise<{ killed: number; failed: number }> {
    let killed = 0;
    let failed = 0;

    // sessionIds here are workspace names when coming from listSystemSessions
    for (const wsName of sessionIds) {
      const panes = weztermListPanes().filter((p) => p.workspace === wsName);
      if (panes.length === 0) {
        // Try killing as a pane ID directly
        const success = weztermCliExecSilent([
          "kill-pane",
          "--pane-id",
          wsName,
        ]);
        if (success) {
          killed++;
        } else {
          failed++;
        }
      } else {
        let wsKilled = false;
        for (const pane of panes) {
          const success = weztermCliExecSilent([
            "kill-pane",
            "--pane-id",
            String(pane.pane_id),
          ]);
          if (success) wsKilled = true;
        }
        if (wsKilled) {
          killed++;
        } else {
          failed++;
        }
      }
    }

    this.log.info("Bulk kill system sessions", { killed, failed });
    return { killed, failed };
  }

  async bulkKillSystemTerminals(
    pids: number[],
  ): Promise<{ killed: number; failed: number }> {
    let killed = 0;
    let failed = 0;

    const killPromises = pids.map(async (pid) => {
      try {
        await gracefulKill(pid);
        killed++;

        // Remove from tracked processes if present
        for (const [sessionId, trackedPid] of this.ttydPids) {
          if (trackedPid === pid) {
            this.ttydPids.delete(sessionId);
            this.ttydPorts.delete(sessionId);
            break;
          }
        }
      } catch {
        failed++;
      }
    });

    await Promise.allSettled(killPromises);

    this.log.info("Bulk kill system terminals", { killed, failed });
    return { killed, failed };
  }

  // -----------------------------------------------------------------------
  // SessionProvider — health / project filter / cleanup
  // -----------------------------------------------------------------------

  async healthCheck(): Promise<HealthCheckResult> {
    let weztermOk: boolean;
    let weztermVersion: string;
    let sessionCount = 0;
    const terminalCount = this.ttydPids.size;

    try {
      weztermVersion = weztermExec(["--version"]);
      weztermOk = true;
    } catch {
      return {
        ok: false,
        sessions: 0,
        terminals: terminalCount,
        message: `WezTerm is not available. ${weztermManualInstallHint()}`,
      };
    }

    try {
      const sysSessions = await this.listSystemSessions();
      sessionCount = sysSessions.length;
    } catch {
      // Ignore — zero sessions
    }

    // Check ttyd availability via the provider-managed cache first (absolute
    // path), falling back to PATH — resolveBinary is immune to the Bun.which
    // PATH snapshot that hides a freshly-installed ttyd from the daemon.
    let ttydOk = false;
    try {
      ttydOk = resolveTtyd() !== null;
    } catch {
      // ttyd not found
    }

    const messages: string[] = [weztermVersion];
    if (!ttydOk && !usePaneServer()) {
      messages.push(
        `ttyd not found, so web terminals are unavailable: ${ttydManualInstallCommand()}`,
      );
    }

    return {
      ok: weztermOk,
      sessions: sessionCount,
      terminals: terminalCount,
      message: messages.join("; "),
    };
  }

  async getSessionsByProject(projectId: string): Promise<SessionInfo[]> {
    const sessions = await this.list();
    return sessions.filter((s) => s.projectId === projectId);
  }

  async cleanup(): Promise<{ cleaned: number }> {
    this.log.info("Running cleanup");

    const sessions = await this.loadSessions();
    let cleaned = 0;
    const kept: SessionInfo[] = [];

    for (const session of sessions) {
      const workspaceName = this.getWorkspaceName(session);
      const exists = this.workspaceExists(workspaceName);

      if (session.status === "terminated" || !exists) {
        // Stop terminal if somehow still running
        if (this.ttydPids.has(session.id)) {
          await this.stopTerminal(session.id);
        }

        // Kill the wezterm panes if they still exist but session was marked terminated
        if (exists && session.status === "terminated") {
          const panes = weztermListPanes().filter(
            (p) => p.workspace === workspaceName,
          );
          for (const pane of panes) {
            weztermCliExecSilent([
              "kill-pane",
              "--pane-id",
              String(pane.pane_id),
            ]);
          }
        }

        cleaned++;
        this.log.debug("Cleaned session", {
          id: session.id,
          name: session.name,
        });
      } else {
        kept.push(session);
      }
    }

    await this.saveSessions(kept);

    this.log.info("Cleanup complete", { cleaned, remaining: kept.length });
    return { cleaned };
  }

  // -----------------------------------------------------------------------
  // Core agent interface aliases
  // The core SessionProvider interface uses these names; delegate to our
  // implementations so the session routes work correctly.
  // -----------------------------------------------------------------------

  async get(sessionId: string): Promise<SessionInfo | null> {
    return this.getInfo(sessionId);
  }

  async kill(sessionId: string): Promise<void> {
    return this.terminate(sessionId);
  }

  async interrupt(sessionId: string): Promise<void> {
    return this.sendInterrupt(sessionId);
  }

  async capture(sessionId: string): Promise<string> {
    return this.captureOutput(sessionId);
  }

  async resize(sessionId: string, cols: number, rows: number): Promise<void> {
    const session = await this.requireSession(sessionId);
    const paneId = this.requirePaneId(session);

    // WezTerm CLI does not have a direct set-size command for panes.
    // adjust-pane-size only works in direction-based increments, not absolute.
    // Log a warning — the terminal will auto-size based on the GUI window or
    // the ttyd terminal size.
    this.log.warn(
      "resize: WezTerm CLI does not support absolute pane resize. " +
        "The pane will auto-size based on the window or ttyd terminal.",
      { sessionId, paneId, requestedCols: cols, requestedRows: rows },
    );
  }

  async listSystem(): Promise<SystemSessionInfo[]> {
    return this.listSystemSessions();
  }

  async killSystem(sessionId: string): Promise<void> {
    // sessionId is a workspace name from listSystemSessions
    const panes = weztermListPanes().filter((p) => p.workspace === sessionId);
    for (const pane of panes) {
      weztermCliExecSilent(["kill-pane", "--pane-id", String(pane.pane_id)]);
    }
  }

  async killSystemTerminal(pid: number): Promise<void> {
    await gracefulKill(pid);
    // Remove from tracked processes if present
    for (const [sessionId, trackedPid] of this.ttydPids) {
      if (trackedPid === pid) {
        this.ttydPids.delete(sessionId);
        this.ttydPorts.delete(sessionId);
        break;
      }
    }
  }

  // -----------------------------------------------------------------------
  // Orphan discovery & adoption
  // wezterm workspaces survive agent restarts. Same pattern as tmux —
  // expose `vibe-*` workspaces not in storage so the UI can reconnect.
  // -----------------------------------------------------------------------

  async discoverOrphans(): Promise<OrphanSessionInfo[]> {
    const known = new Set(
      (await this.loadSessions())
        .filter((s) => s.status !== "terminated")
        .map((s) => this.getWorkspaceName(s)),
    );
    const sys = await this.listSystemSessions();
    return sys
      .filter((s) => s.name.startsWith("vibe-") && !known.has(s.name))
      .map((s) => ({
        externalName: s.name,
        provider: "wezterm",
        windows: s.windows,
        attached: s.attached,
        createdAt: s.createdAt,
      }));
  }

  async adopt(
    externalName: string,
    displayName?: string,
  ): Promise<SessionInfo> {
    if (!externalName.startsWith("vibe-")) {
      throw new Error(
        `Refusing to adopt wezterm workspace "${externalName}" — only vibe-* workspaces are adoptable`,
      );
    }
    const sys = await this.listSystemSessions();
    if (!sys.find((s) => s.name === externalName)) {
      throw new Error(`Wezterm workspace "${externalName}" does not exist`);
    }
    const id = externalName.slice("vibe-".length) || externalName;
    const existing = (await this.loadSessions()).find((s) => s.id === id);
    if (existing) {
      if (!this.ttydPids.has(id)) {
        try {
          await this.startTerminal(id);
        } catch {
          /* best-effort */
        }
      }
      return (await this.get(id)) ?? existing;
    }
    const now = nowISO();
    const info: SessionInfo = {
      id,
      name: displayName || externalName,
      status: "active",
      provider: this.name,
      createdAt: now,
      updatedAt: now,
      metadata: {
        weztermWorkspace: externalName,
        adopted: true,
      },
    };
    await this.saveSession(info);
    try {
      info.terminal = await this.startTerminal(id);
      await this.saveSession(info);
    } catch {
      /* best-effort */
    }
    return info;
  }

  // -----------------------------------------------------------------------
  // Capability & extended capture methods
  // -----------------------------------------------------------------------

  getCapabilities(): SessionProviderCapabilities {
    return {
      provider: "wezterm",
      features: {
        // No mouse mode switch: see toggleMouse (BOFF-35863).
        mouse: false,
        resize: true,
        capture: true,
        webTerminal: true,
        splitPanes: true,
        tabs: true,
        scrollback: true,
        clipboard: true,
        search: true,
      },
      platform: ["linux", "macos", "windows"],
    };
  }

  async getScrollback(sessionId: string, lines: number): Promise<string> {
    const session = await this.requireSession(sessionId);
    const paneId = this.requirePaneId(session);

    this.log.debug("Getting scrollback", { sessionId, lines });
    try {
      // get-text returns only the visible screen unless --start-line goes
      // back into the scrollback (negative numbers are scrollback rows), so
      // ask for `lines` rows above the screen and trim to the last `lines`
      // (BOFF-25784). The `=` form keeps the negative number from being read
      // as a flag.
      const output = weztermCliExec([
        "get-text",
        "--pane-id",
        String(paneId),
        `--start-line=-${Math.max(1, Math.floor(lines))}`,
      ]);
      const allLines = output.split("\n");
      const sliced = allLines.slice(-lines);
      return sliced.join("\n");
    } catch (err) {
      this.log.error("Failed to get scrollback", {
        sessionId,
        error: String(err),
      });
      throw new Error(
        `Failed to get scrollback for session ${sessionId}: ${err}`,
        {
          cause: err,
        },
      );
    }
  }

  async searchOutput(
    sessionId: string,
    pattern: string,
  ): Promise<Array<{ line: number; content: string }>> {
    // Capture scrollback and search through it
    const scrollback = await this.getScrollback(sessionId, 10000);
    const lines = scrollback.split("\n");
    const results: Array<{ line: number; content: string }> = [];

    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch {
      regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }

    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i] ?? "")) {
        results.push({ line: i + 1, content: lines[i] ?? "" });
      }
    }

    this.log.debug("Search output completed", {
      sessionId,
      pattern,
      matches: results.length,
    });

    return results;
  }

  // -----------------------------------------------------------------------
  // Private helpers — storage
  // -----------------------------------------------------------------------

  /**
   * Load all session records from persistent storage.
   */
  private async loadSessions(): Promise<SessionInfo[]> {
    if (!this.sessionsStore) return [];
    const data = await this.sessionsStore.get();
    return data ?? [];
  }

  /**
   * Save the full session list to persistent storage.
   */
  private async saveSessions(sessions: SessionInfo[]): Promise<void> {
    if (!this.sessionsStore) return;
    try {
      await this.sessionsStore.set(sessions);
    } catch (err) {
      this.log.error("Failed to save sessions to storage", {
        error: String(err),
      });
    }
  }

  /**
   * Save (upsert) a single session record.
   */
  private async saveSession(session: SessionInfo): Promise<void> {
    const sessions = await this.loadSessions();
    const idx = sessions.findIndex((s) => s.id === session.id);
    if (idx >= 0) {
      sessions[idx] = session;
    } else {
      sessions.push(session);
    }
    await this.saveSessions(sessions);
  }

  // -----------------------------------------------------------------------
  // Private helpers — wezterm utilities
  // -----------------------------------------------------------------------

  /**
   * Extract the wezterm workspace name from a SessionInfo record.
   */
  private getWorkspaceName(session: SessionInfo): string {
    const meta = session.metadata as Record<string, unknown> | undefined;
    if (meta && typeof meta.weztermWorkspace === "string") {
      return meta.weztermWorkspace;
    }
    return `vibe-${session.id}`;
  }

  /**
   * Extract the wezterm pane ID from a SessionInfo record.
   */
  private getPaneId(session: SessionInfo): number | null {
    const meta = session.metadata as Record<string, unknown> | undefined;
    if (meta && typeof meta.weztermPaneId === "number") {
      return meta.weztermPaneId;
    }
    return null;
  }

  /**
   * Extract the pane ID from a session, throwing if not found.
   */
  private requirePaneId(session: SessionInfo): number {
    const paneId = this.getPaneId(session);
    if (paneId === null) {
      throw new Error(
        `No wezterm pane ID found for session ${session.id}. Session may be corrupted.`,
      );
    }
    return paneId;
  }

  /**
   * Check if a workspace exists (has any panes).
   */
  private workspaceExists(workspaceName: string): boolean {
    const panes = weztermListPanes();
    return panes.some((p) => p.workspace === workspaceName);
  }

  /**
   * Get the PID of a process running in a wezterm pane.
   */
  private getPanePid(paneId: number): number | null {
    try {
      const panes = weztermListPanes();
      const pane = panes.find((p) => p.pane_id === paneId);
      if (pane && typeof pane.pid === "number") {
        return pane.pid;
      }
      // Some wezterm versions may not include pid in list output
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Look up a session by ID and throw if not found.
   */
  private async requireSession(sessionId: string): Promise<SessionInfo> {
    const session = await this.getInfo(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (session.status === "terminated") {
      throw new Error(`Session is terminated: ${sessionId}`);
    }
    return session;
  }

  /**
   * Get TerminalInfo for a session if ttyd is currently running.
   */
  private getRunningTerminalInfo(sessionId: string): TerminalInfo | null {
    const pid = this.ttydPids.get(sessionId);
    const port = this.ttydPorts.get(sessionId);

    if (!pid || port === undefined) {
      return null;
    }

    // Verify process is still alive
    if (!isProcessAlive(pid)) {
      this.ttydPids.delete(sessionId);
      this.ttydPorts.delete(sessionId);
      return null;
    }

    return {
      url: `http://localhost:${port}`,
      port,
      pid,
      host: "127.0.0.1",
      wsPath: "/ws",
      subprotocols: ["tty"],
    };
  }

  /**
   * Ensure the wezterm mux server is running for headless operation.
   * Auto-install wezterm if not found in PATH.
   * Each plugin owns its own binary installation (adapter pattern).
   */
  private async ensureDependencies(): Promise<void> {
    try {
      const version = weztermExec(["--version"]);
      this.log.info("wezterm detected", { version: version.trim() });
      return;
    } catch {
      this.log.info("wezterm not found — attempting auto-install");
    }

    try {
      // Delegate to the SAME package-manager installer the /prereqs route uses
      // (winget → scoop → choco on Windows; brew on macOS; pendingSudo command
      // on Linux). The previous hand-rolled per-platform logic here was broken
      // on Windows: it shelled a PowerShell `-Command` that referenced
      // `'$env:TEMP\wezterm.zip'` inside SINGLE quotes, so `$env:TEMP` never
      // expanded → PowerShell parsed `$env` as a drive → "Cannot find drive...".
      // It also joined the install dir onto PATH with ":" (POSIX) on Windows.
      const result: PrereqInstallResult = {
        ok: true,
        installed: [],
        pendingSudo: [],
        errors: [],
      };
      await installWezterm(result, this.log);
      if (result.pendingSudo.length > 0) {
        for (const ps of result.pendingSudo) {
          this.log.info(`wezterm needs a manual install step: ${ps.command}`);
        }
      }
      if (result.errors.length > 0) {
        // Log but don't hard-fail yet — a winget/scoop install can succeed even
        // when its post-install PATH check (Bun.which's startup snapshot) can't
        // see the new binary. The absolute-path verify below is the real test.
        this.log.warn(
          `wezterm installer reported: ${result.errors.map((e) => e.message).join("; ")}`,
        );
      }

      // A freshly-installed wezterm typically isn't on this process's PATH
      // snapshot yet. Drop the resolution cache so the verify re-probes the
      // known install dirs and resolves the binary by absolute path.
      weztermToolPathCache.delete("wezterm");
      const resolved = resolveWeztermTool("wezterm");
      if (resolved !== "wezterm" || whichLive("wezterm")) {
        // Make the resolved dir available to bare-name spawns elsewhere too.
        const dir =
          resolved.includes("/") || resolved.includes("\\")
            ? joinPath(resolved, "..")
            : null;
        if (dir) {
          const sep = process.platform === "win32" ? ";" : ":";
          const parts = (process.env.PATH || "").split(sep);
          if (!parts.includes(dir)) {
            process.env.PATH = [dir, ...parts].join(sep);
          }
        }
      }

      // Verify by actually invoking wezterm (resolves via the augmented path).
      const version = weztermExec(["--version"]);
      this.log.info("wezterm auto-installed successfully", {
        version: version.trim(),
      });
    } catch (err) {
      this.log.error("Failed to auto-install wezterm", {
        error: String(err),
      });
      throw new Error(
        `WezTerm is not installed and could not be installed automatically. ${weztermManualInstallHint()}`,
        { cause: err },
      );
    }
  }

  /**
   * If `wezterm cli list` fails, start `wezterm-mux-server` (`--daemonize`
   * outside Windows).
   */
  private async ensureMuxServer(): Promise<void> {
    // Try to connect to an existing mux server (never starts one: see
    // weztermCliArgs).
    if (weztermCliExecSilent(["list"])) {
      this.log.info("Connected to existing wezterm mux server");
      return;
    }
    // Other agent profiles of this account share the mux: one start at a
    // time, and ask again once it is this profile's turn (BOFF-35909).
    const { locked } = await withMuxStartLock(async () => {
      if (weztermCliExecSilent(["list"])) {
        this.log.info(
          "Connected to the wezterm mux server another agent profile started",
        );
        return;
      }
      await this.startMuxServer();
    });
    if (!locked) {
      this.log.warn(
        "Another agent profile held the wezterm mux start lock for too long; went on without it",
      );
    }
  }

  /** Start wezterm-mux-server and record it as this plugin's own. */
  private async startMuxServer(): Promise<void> {
    this.log.info(
      "No wezterm mux server detected — starting wezterm-mux-server",
    );

    try {
      if (!weztermToolResolvable("wezterm-mux-server")) {
        throw new Error("Executable not found in PATH: wezterm-mux-server");
      }
      // Remember which server is ours, so teardown stops only that one.
      const muxPidsBefore = muxServerPids();

      const muxServer = resolveWeztermTool("wezterm-mux-server");
      let spawnedPid: number | undefined;
      if (isWindows()) {
        const child = spawnChild(muxServer, [], {
          detached: true,
          windowsHide: true,
          stdio: "ignore",
        });
        child.on("error", (error) => {
          this.log.error("wezterm-mux-server process error", {
            error: String(error),
          });
        });
        child.unref();
        spawnedPid = child.pid;
      } else {
        const result = Bun.spawnSync([muxServer, "--daemonize"], {
          stdout: "pipe",
          stderr: "pipe",
          timeout: 10_000,
        });
        if (result.exitCode !== 0) {
          throw new Error(result.stderr.toString().trim() || "non-zero exit");
        }
      }

      // Wait for the mux server to be ready
      let ready = false;
      for (let i = 0; i < 10; i++) {
        await sleep(500);
        if (weztermCliExecSilent(["list"])) {
          ready = true;
          break;
        }
      }

      if (ready) {
        this.log.info("wezterm-mux-server started successfully");
        // On Windows the server opens its own cmd.exe pane only after it
        // answers the CLI. Let it do that first, so that pane is pane 0 and
        // a teardown can tell it from a session (BOFF-35909).
        if (isWindows()) {
          const seen = await waitForStartupPane({
            listPanes: weztermMuxPanes,
            sleep,
          });
          if (!seen) {
            this.log.warn(
              "wezterm-mux-server opened no startup pane; continuing",
            );
          }
        }
        await this.recordStartedMux(muxPidsBefore, spawnedPid);
      } else {
        throw new Error("wezterm-mux-server started but not responding to CLI");
      }
    } catch (err) {
      this.log.error("Failed to start wezterm-mux-server", {
        error: String(err),
      });
      throw err;
    }
  }

  /**
   * Leave this instance's marker in the account's shared folder and open the
   * shared owner record (BOFF-36143). A failure only costs the sharing: the
   * profile's own record works as before.
   */
  private joinMuxUsers(): void {
    // A second init without a shutdown in between replaces the marker.
    this.muxUsers?.unregister();
    this.muxUsers = null;
    try {
      const dir = muxShareDir();
      this.muxShared = sharedMuxStore(dir);
      this.muxUsers = muxUsers({
        dir,
        pid: process.pid,
        instanceId: randomUUID().replace(/-/g, ""),
        isAlive: (pid) => processAlive(pid, process.platform, runQuiet),
      });
      this.muxUsers.register();
    } catch (err) {
      this.muxUsers = null;
      this.log.warn("Could not register with the other agent profiles", {
        error: String(err),
      });
    }
  }

  /**
   * Remove this instance's marker, then stop the wezterm-mux-server this
   * plugin started for the account when nothing uses it and no other agent
   * profile runs. Returns what was stopped, or null.
   */
  private async releaseMux(): Promise<string | null> {
    const users = this.muxUsers;
    users?.unregister();
    this.muxUsers = null;
    // Under the account's start lock: no profile starts a server and
    // records it while this one decides about, stops and forgets the old
    // one (BOFF-36143).
    const { value } = await withMuxStartLock(() =>
      this.releaseMuxUnlocked(users),
    );
    return value;
  }

  private async releaseMuxUnlocked(
    users: MuxUsers | null,
  ): Promise<string | null> {
    return releaseOwnedMuxServer({
      store: this.muxStore,
      shared: this.muxShared,
      livePids: muxServerPids,
      otherUsers: users ? () => users.others() : undefined,
      panesLeft: () => muxInUse(),
      kill: endProcess,
      bootTimeMs: bootTimeMs(),
      onKeep: (reason) =>
        this.log.info(
          `Kept the wezterm-mux-server this plugin started: ${reason}`,
        ),
    });
  }

  /** Store the PID of the wezterm-mux-server this plugin just started. */
  private async recordStartedMux(
    before: number[],
    spawnedPid: number | undefined,
  ): Promise<void> {
    const pid = ownedMuxPid({
      platform: process.platform,
      spawnedPid,
      before,
      after: muxServerPids(),
    });
    if (pid === null) return;
    const record: MuxOwnerRecord = { pid, startedAt: nowISO() };
    // The account-wide record lets whichever profile stops last stop the
    // server (BOFF-36143); the profile's own record stays for older plugin
    // versions after a downgrade.
    try {
      this.muxShared?.set(record);
    } catch (err) {
      this.log.warn("Could not share the wezterm-mux-server PID", {
        error: String(err),
      });
    }
    if (!this.muxStore) return;
    try {
      await this.muxStore.set(record);
    } catch (err) {
      this.log.warn("Could not record the wezterm-mux-server PID", {
        error: String(err),
      });
    }
  }

  /**
   * Persist current ttyd PID/port map to storage so a reloaded instance can
   * re-adopt the still-running ttyd processes.
   */
  private async persistTerminals(): Promise<void> {
    if (!this.terminalsStore) return;
    try {
      const entries: PersistedTerminalEntry[] = [];
      for (const [sessionId, pid] of this.ttydPids) {
        const port = this.ttydPorts.get(sessionId);
        if (port !== undefined) {
          entries.push({ sessionId, pid, port });
        }
      }
      await this.terminalsStore.set(entries);
    } catch (err) {
      this.log.error("Failed to persist terminals", { error: String(err) });
    }
  }

  /**
   * Load persisted terminal entries from storage (written before a hot-reload).
   */
  private async loadPersistedTerminals(): Promise<PersistedTerminalEntry[]> {
    if (!this.terminalsStore) return [];
    const data = await this.terminalsStore.get();
    return data ?? [];
  }

  /**
   * Reconcile persisted session records against actual wezterm state.
   * Three phases:
   *   1. Recover persisted terminals (re-adopt PIDs that are still alive)
   *   2. Orphan scan via pgrep — match by port from persisted session data
   *   3. Multiplexer state sync (mark sessions inactive if workspace is gone)
   */
  private async reconcileSessions(): Promise<void> {
    // --- Phase 1: Recover persisted terminals ---
    const persisted = await this.loadPersistedTerminals();
    if (persisted.length > 0) {
      this.log.info("Recovering persisted terminals", {
        count: persisted.length,
      });
      for (const entry of persisted) {
        if (isProcessAlive(entry.pid)) {
          this.ttydPids.set(entry.sessionId, entry.pid);
          this.ttydPorts.set(entry.sessionId, entry.port);
          this.log.info("Re-adopted ttyd process", {
            sessionId: entry.sessionId,
            pid: entry.pid,
            port: entry.port,
          });
        } else {
          this.log.info("Persisted ttyd process is dead, skipping", {
            sessionId: entry.sessionId,
            pid: entry.pid,
          });
        }
      }
      // Clean up persisted data after recovery
      try {
        await this.terminalsStore?.delete();
      } catch {
        /* ignore */
      }
    }

    // --- Phase 2: Orphan scan via pgrep ---
    if (!isWindows()) {
      try {
        const pgrepResult = Bun.spawnSync(["pgrep", "-a", "ttyd"], {
          stdout: "pipe",
          stderr: "pipe",
          timeout: 5000,
        });
        const raw = pgrepResult.stdout.toString().trim();

        if (raw) {
          // Build a reverse lookup: port -> sessionId from sessions that have terminal info
          const sessions = await this.loadSessions();
          const portToSession = new Map<number, string>();
          for (const session of sessions) {
            if (session.terminal?.port) {
              portToSession.set(session.terminal.port, session.id);
            }
          }

          for (const line of raw.split("\n")) {
            const parts = line.trim().split(/\s+/);
            const pid = parseInt(parts[0] ?? "0", 10);
            if (!pid) continue;

            // Skip already-tracked
            if ([...this.ttydPids.values()].includes(pid)) continue;

            // Extract port from command line
            const portIdx = parts.indexOf("--port");
            const port =
              portIdx !== -1 ? parseInt(parts[portIdx + 1] ?? "0", 10) : 0;
            if (!port) continue;

            // Match by port to a known session
            const sessionId = portToSession.get(port);
            if (sessionId && !this.ttydPids.has(sessionId)) {
              this.ttydPids.set(sessionId, pid);
              this.ttydPorts.set(sessionId, port);
              this.log.info("Recovered orphaned ttyd process by port match", {
                sessionId,
                pid,
                port,
              });
            }
          }
        }
      } catch {
        // pgrep returns non-zero when no processes found — that's fine
      }
    }

    // --- Phase 3: Multiplexer state sync ---
    const sessions = await this.loadSessions();
    let changed = false;

    for (const session of sessions) {
      if (session.status === "terminated") continue;

      const previousStatus = session.status;
      if (this.refreshSessionStatus(session)) {
        this.log.info("Reconciled session status", {
          id: session.id,
          name: session.name,
          previousStatus,
          status: session.status,
        });
        changed = true;
      }
    }

    if (changed) {
      await this.saveSessions(sessions);
    }
  }
}

// ---------------------------------------------------------------------------
// Plugin export
// ---------------------------------------------------------------------------

/**
 * Module-level provider singleton — wezterm-mux-server is a global OS
 * resource and we must not spawn duplicate mux servers per profile.
 * The factory binds to this provider on first call and reuses it.
 */
const provider = new WeztermSessionProvider();

// Cross-platform binary discovery via Bun.which (handles PATHEXT on Windows).
// Bun.which snapshots PATH at process start, so we ALWAYS pass the current
// `{ PATH: process.env.PATH }` to detect binaries installed during this run.
function whichLive(bin: string): string | null {
  return Bun.which(bin, { PATH: process.env.PATH }) ?? null;
}

interface PrereqInstallResult {
  ok: boolean;
  installed: string[];
  pendingSudo: { name: string; command: string; reason: string }[];
  errors: { name: string; message: string }[];
}

const WEZTERM_REASON = "wezterm is required for the WezTerm session backend.";

/**
 * Run a package-manager install command and report success only when the
 * binary actually becomes resolvable afterwards. The manager binary itself
 * is guarded by the caller via `Bun.which`.
 */
function runInstaller(command: string[]): boolean {
  try {
    const result = Bun.spawnSync(normalizeWindowsCommand(command), {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 300_000,
      env: process.env as Record<string, string>,
    });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Attempt to install wezterm without sudo on the current platform.
 *
 * - win32: winget → scoop → choco (all non-elevated user installs).
 * - darwin: `brew install --cask wezterm`.
 * - linux: no non-sudo path is attempted inline; the caller returns a
 *   `pendingSudo` entry instead so the agent can surface the command.
 *
 * Returns `true` when wezterm is resolvable after the attempt.
 */
/**
 * Resolve a package manager (winget / scoop / choco / brew) to a runnable path.
 * Uses a LIVE PATH lookup first, then probes the well-known install locations —
 * the daemon is launched detached with a reduced PATH snapshot, so `Bun.which`
 * frequently can't see winget even though it's installed (which is exactly why
 * auto-install reported "no usable winget/scoop/choco found"). Returns null if
 * genuinely absent.
 */
function resolvePkgManager(name: string): string | null {
  const live = whichLive(name);
  if (live) return live;
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  if (process.platform === "win32") {
    const localApp =
      process.env.LOCALAPPDATA || joinPath(home, "AppData", "Local");
    const choco =
      process.env.ChocolateyInstall || "C:\\ProgramData\\chocolatey";
    const known: Record<string, string[]> = {
      winget: [joinPath(localApp, "Microsoft", "WindowsApps", "winget.exe")],
      scoop: [joinPath(home, "scoop", "shims", "scoop.cmd")],
      choco: [joinPath(choco, "bin", "choco.exe")],
    };
    for (const p of known[name] ?? []) {
      if (existsSync(p)) return p;
    }
    return null;
  }
  // POSIX: probe the common Homebrew / system bin dirs.
  for (const dir of ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]) {
    const candidate = joinPath(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * True if wezterm is resolvable right now (live PATH or a known install dir).
 * Drops the resolve cache first so an install completed moments ago is seen.
 */
function weztermResolvable(): boolean {
  weztermToolPathCache.delete("wezterm");
  return resolveWeztermTool("wezterm") !== "wezterm" || !!whichLive("wezterm");
}

/** What to do when WezTerm could not be installed automatically. */
function weztermManualInstallHint(
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return "Install it from https://wezterm.org/install/windows.html (or run `winget install --id wez.wezterm --source winget` in an administrator terminal), then run `vibe restart`.";
  }
  if (platform === "darwin") {
    return "Run `brew install --cask wezterm`, then run `vibe restart`.";
  }
  return "Install it from your distribution's packages or https://wezterm.org/install/linux.html, then run `vibe restart`.";
}

async function installWezterm(
  result: PrereqInstallResult,
  log?: BoundLogger,
): Promise<void> {
  const platform = process.platform;

  if (platform === "win32") {
    // 1. The portable zip into the per-user tools cache: no elevation, no
    //    package manager, the same for every Windows user.
    let portableError: string | null = null;
    try {
      const dir = await installWeztermPortable({
        log: {
          info: (msg) => log?.info(msg),
          warn: (msg) => log?.warn(msg),
          error: (msg) => log?.error(msg),
        },
      });
      weztermToolPathCache.clear();
      if (weztermResolvable()) {
        result.installed.push("wezterm");
        log?.info("WezTerm installed for this user", { dir });
        return;
      }
    } catch (err) {
      portableError = err instanceof Error ? err.message : String(err);
      log?.warn("Portable WezTerm install failed; trying package managers", {
        error: portableError,
      });
    }
    // 2. Package managers. `--source winget` avoids the msstore source,
    //    whose certificate check fails on some machines (0x8a15005e).
    for (const winget of [resolvePkgManager("winget"), "winget"].filter(
      (v): v is string => typeof v === "string" && v.length > 0,
    )) {
      runInstaller([
        winget,
        "install",
        "--id",
        "wez.wezterm",
        "-e",
        "--source",
        "winget",
        "--silent",
        "--disable-interactivity",
        "--accept-source-agreements",
        "--accept-package-agreements",
      ]);
      if (weztermResolvable()) {
        result.installed.push("wezterm");
        return;
      }
    }
    for (const scoop of [resolvePkgManager("scoop"), "scoop"].filter(
      (v): v is string => typeof v === "string" && v.length > 0,
    )) {
      runInstaller([scoop, "bucket", "add", "extras"]);
      runInstaller([scoop, "install", "wezterm"]);
      if (weztermResolvable()) {
        result.installed.push("wezterm");
        return;
      }
    }
    for (const choco of [resolvePkgManager("choco"), "choco"].filter(
      (v): v is string => typeof v === "string" && v.length > 0,
    )) {
      runInstaller([choco, "install", "wezterm", "-y", "--no-progress"]);
      if (weztermResolvable()) {
        result.installed.push("wezterm");
        return;
      }
    }
    result.errors.push({
      name: "wezterm",
      message:
        `Could not install WezTerm automatically${portableError ? ` (portable download: ${portableError})` : ""}. ` +
        weztermManualInstallHint("win32"),
    });
    return;
  }

  if (platform === "darwin") {
    const brew = resolvePkgManager("brew");
    if (brew) {
      runInstaller([brew, "install", "--cask", "wezterm"]);
      if (weztermResolvable()) {
        result.installed.push("wezterm");
        return;
      }
    }
    result.errors.push({
      name: "wezterm",
      message:
        "Could not auto-install wezterm via Homebrew. " +
        "Install Homebrew (https://brew.sh) then run `brew install --cask wezterm`, " +
        "or follow https://wezfurlong.org/wezterm/install/macos.html",
    });
    return;
  }

  // linux (and any other POSIX) — do not run sudo inline; surface a command.
  result.pendingSudo.push({
    name: "wezterm",
    command:
      "Install wezterm from your distro package manager or the official " +
      "repository — see https://wezfurlong.org/wezterm/install/linux.html",
    reason: WEZTERM_REASON,
  });
}

/**
 * Prereqs router — this plugin OWNS installing the `wezterm` binary so the
 * agent never has to. Shape matches the agent's prereqs protocol.
 */
function createPrereqsRoutes() {
  return new Elysia({ prefix: "/prereqs" })
    .get("/status", () => {
      const missing: Array<{
        name: string;
        kind: "binary";
        requiresSudo: boolean;
      }> = [];
      // wezterm is a manual install (no static download); ttyd is auto-resolved
      // from the provider-managed cache (resolveBinary) or PATH. Use the
      // absolute-path resolver, not Bun.which's startup snapshot, so a wezterm
      // installed during this run (or in a standard dir not on the daemon's
      // reduced PATH) is correctly reported present.
      if (!weztermResolvable()) {
        missing.push({ name: "wezterm", kind: "binary", requiresSudo: false });
      }
      // On Windows the plugin serves web terminals itself; ttyd is only
      // needed there for sessions without a WezTerm pane, and is then
      // downloaded on first use.
      if (!usePaneServer() && !resolveTtyd()) {
        missing.push({ name: "ttyd", kind: "binary", requiresSudo: false });
      }
      return { satisfied: missing.length === 0, missing };
    })
    .post("/install", async () => {
      const result: PrereqInstallResult = {
        ok: true,
        installed: [],
        pendingSudo: [],
        errors: [],
      };

      // wezterm: the portable zip on Windows, a package manager elsewhere.
      if (!weztermResolvable()) {
        await installWezterm(result);
      }

      // ttyd: auto-download into the agent binary cache (no sudo — the cache
      // lives under the user's home dir). Only download when truly absent,
      // and not where the plugin serves terminals itself (Windows).
      if (!usePaneServer() && !resolveTtyd()) {
        try {
          await ensureTtydBinary();
          result.installed.push("ttyd");
        } catch (err) {
          // Auto-download failed (offline, unsupported arch, or macOS which
          // has no static asset) — fall back to a manual instruction.
          result.pendingSudo.push({
            name: "ttyd",
            command: ttydManualInstallCommand(),
            reason: `ttyd auto-download failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          });
        }
      }

      result.ok = result.errors.length === 0 && result.pendingSudo.length === 0;
      return result;
    })
    .post("/uninstall", () => ({ ok: true }));
}

/**
 * The agent's stop context (`{ reason }`) from the argument of the stop
 * hook, or undefined when it carries no reason.
 */
export function stopContextOf(arg: unknown): { reason: string } | undefined {
  if (typeof arg !== "object" || arg === null) return undefined;
  const reason = (arg as { reason?: unknown }).reason;
  return typeof reason === "string" ? { reason } : undefined;
}

/**
 * Plugin contract V2 factory. Builds a fresh VibePlugin (with its own
 * lifecycle/telemetry instances) per call. The `provider` module-level
 * binding is reused because wezterm-mux-server is a global OS resource.
 */
export const createPlugin: VibePluginFactory = (
  _ctx: ProfileContext,
): VibePlugin => {
  // Lifecycle hooks via SDK — auto-emits `<plugin>.ready` telemetry,
  // delegates to provider. WezTerm ships official Windows builds with a
  // native multiplexer, so this plugin is the default Windows session
  // backend and initializes on every platform (no skipped platforms).
  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    skipPlatforms: [],
    telemetryEventName: `${PLUGIN_NAME}.ready`,
    onInit: async (services: HostServices) => {
      await provider.init(services);
      new ProviderRegistry(services).registerProvider(
        "session",
        PROVIDER_NAME,
        provider,
      );
      new TelemetryEmitter(PLUGIN_NAME, PLUGIN_VERSION, services).emit(
        "session.provider.ready",
        { provider: "wezterm" },
      );
    },
    // The agent's reason is passed on for the log; the stop path is the
    // same for each reason (see WeztermSessionProvider.shutdown). The SDK
    // this plugin builds with declares the argument as HostServices, but the
    // agent passes its stop context, so the reason is read defensively.
    onShutdown: async (context: unknown) => {
      await provider.shutdown(stopContextOf(context));
    },
    // `vibe nuke` runs this while the daemon is still up, so the provider
    // singleton + its in-memory ttyd PID map are reachable. Force-reap every
    // ttyd terminal-server and wezterm `vibe-*` workspace this plugin spawned
    // and wipe its storage. The agent never names ttyd or wezterm — that
    // provider knowledge lives here.
    onNuke: async (_hostServices, ctx) => {
      if (ctx.dryRun) {
        return {
          reaped: ["ttyd terminal-servers + wezterm workspaces + storage"],
        };
      }
      const reaped = await provider.nuke();
      return { reaped };
    },
  });

  const plugin: VibePlugin = {
    capabilities: {
      storage: "rw",
      subprocess: true,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "WezTerm + ttyd session provider — manages terminal sessions via WezTerm workspaces and exposes web terminals via ttyd",
    tags: ["backend", "provider"],
    apiPrefix: "/api/session-wezterm",

    prerequisites: [
      {
        name: "wezterm",
        kind: "binary",
        requiresSudo: false,
      },
      {
        name: "ttyd",
        kind: "binary",
        requiresSudo: false,
      },
    ],

    createRoutes: () => createPrereqsRoutes(),
    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,
    onNuke: lifecycle.onNuke,
  };

  return plugin;
};

export type {
  SessionProvider,
  SessionProviderCapabilities,
  SessionConfig,
  SessionInfo,
  SessionStatus,
  TerminalInfo,
  HealthCheckResult,
  SystemSessionInfo,
  SystemTerminalInfo,
};
