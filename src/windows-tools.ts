/**
 * Windows tool installs owned by this plugin (BOFF-33846).
 *
 * ttyd: the 1.7.4 to 1.7.7 Windows builds crash (access violation, exit 5)
 * the moment a browser opens the terminal WebSocket, before any shell starts,
 * on current Windows (verified on Windows Server 2025 / 24H2: 1.7.4 and 1.7.7
 * crash, 1.7.3 serves the session). The plugin therefore installs ttyd 1.7.3
 * on Windows, checked by sha256, into its own cache directory so it never
 * fights over `tools/ttyd/ttyd.exe` with another plugin that may be running
 * that file.
 *
 * WezTerm: the winget package is a machine-wide installer, so for a standard
 * user it needs a UAC prompt that `--silent --disable-interactivity` hides
 * ("You cancelled the installation"), and without `--source winget` winget
 * can also fail on the msstore source. WezTerm publishes a portable zip with
 * the same programs, so the plugin unpacks that into the per-user tools cache
 * (like cloudflared and ttyd); no elevation is needed.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  cachedBinaryPath,
  installBinary,
  toolsCacheRoot,
  type BinaryDownload,
  type InstallLogger,
  type ToolPlatform,
} from "@vibecontrols/plugin-sdk/install";

export const TTYD_WINDOWS_VERSION = "1.7.3";
/** Cache directory name: separate from the shared `ttyd` entry on purpose. */
export const TTYD_WINDOWS_CACHE_NAME = `ttyd-${TTYD_WINDOWS_VERSION}`;

const TTYD_WINDOWS_DOWNLOAD: BinaryDownload = {
  url: `https://github.com/tsl0922/ttyd/releases/download/${TTYD_WINDOWS_VERSION}/ttyd.win32.exe`,
  sha256: "0d85063074de5f4d1a12431463391a61e356132b03471a93f466f34d248262fc",
  archive: "raw",
};

/**
 * The Windows ttyd download for every Windows architecture (Windows on Arm
 * runs the x64 build under emulation; ttyd ships no Arm build).
 */
export const TTYD_WINDOWS_DOWNLOADS: Partial<
  Record<ToolPlatform, BinaryDownload>
> = {
  "win32-x64": TTYD_WINDOWS_DOWNLOAD,
  "win32-arm64": TTYD_WINDOWS_DOWNLOAD,
};

/** Where the pinned Windows ttyd lives once installed. */
export function ttydWindowsPath(cacheRoot?: string): string {
  return cachedBinaryPath(TTYD_WINDOWS_CACHE_NAME, "ttyd", cacheRoot);
}

/** The pinned Windows ttyd if it is installed, else null. Never downloads. */
export function resolveTtydWindows(cacheRoot?: string): string | null {
  const path = ttydWindowsPath(cacheRoot);
  return existsSync(path) ? path : null;
}

/**
 * Install (or reuse) the pinned Windows ttyd. A ttyd on PATH is only used
 * when it is the same version, so a crashing newer build is never picked up.
 */
export async function installTtydWindows(opts: {
  cacheRoot?: string;
  log?: InstallLogger;
}): Promise<string> {
  return installBinary({
    name: TTYD_WINDOWS_CACHE_NAME,
    binaryName: "ttyd",
    downloads: TTYD_WINDOWS_DOWNLOADS,
    versionMatcher: `ttyd version ${TTYD_WINDOWS_VERSION.replace(/\./g, "\\.")}\\b`,
    cacheRoot: opts.cacheRoot,
    log: opts.log,
  });
}

export const WEZTERM_PORTABLE_VERSION = "20240203-110809-5046fc22";
const WEZTERM_PORTABLE_FOLDER = `WezTerm-windows-${WEZTERM_PORTABLE_VERSION}`;
export const WEZTERM_PORTABLE_URL = `https://github.com/wezterm/wezterm/releases/download/${WEZTERM_PORTABLE_VERSION}/${WEZTERM_PORTABLE_FOLDER}.zip`;
export const WEZTERM_PORTABLE_SHA256 =
  "57e5d03b585303d81e8b8e96d1230362852eb39aca92b3b29c7a42cfb82f9ac4";

/** Directory holding wezterm.exe and wezterm-mux-server.exe once unpacked. */
export function weztermPortableDir(cacheRoot?: string): string {
  return join(
    cacheRoot ?? toolsCacheRoot(),
    "wezterm",
    WEZTERM_PORTABLE_FOLDER,
  );
}

/**
 * The zip tool to unpack with. Windows 10 and later ship bsdtar as
 * System32\tar.exe, which reads zip files; a GNU tar earlier on PATH (Git for
 * Windows puts one there) cannot, so the system copy is named explicitly.
 */
export function windowsTarPath(
  env: Record<string, string | undefined> = process.env,
): string {
  const systemRoot = env.SystemRoot || env.windir || "C:\\Windows";
  return join(systemRoot, "System32", "tar.exe");
}

export interface PortableInstallDeps {
  cacheRoot?: string;
  fetchImpl?: typeof fetch;
  /** Expected sha256 of the zip; the pinned release's by default. */
  expectedSha256?: string;
  /** Unpack `zip` into `dest`; resolves when done, rejects with the reason. */
  extract?: (zip: string, dest: string) => Promise<void>;
  log?: InstallLogger;
}

async function extractWithTar(zip: string, dest: string): Promise<void> {
  const child = Bun.spawn([windowsTarPath(), "-xf", zip, "-C", dest], {
    stdout: "ignore",
    stderr: "pipe",
    windowsHide: true,
  });
  const stderr = await new Response(child.stderr).text();
  const code = await child.exited;
  if (code !== 0) {
    throw new Error(`tar exited with ${code}: ${stderr.trim() || "no output"}`);
  }
}

/**
 * Download WezTerm's portable zip, check its sha256, and unpack it into the
 * tools cache. Returns the directory that holds wezterm.exe. Reuses an
 * existing unpack.
 */
export async function installWeztermPortable(
  deps: PortableInstallDeps = {},
): Promise<string> {
  const dir = weztermPortableDir(deps.cacheRoot);
  if (existsSync(join(dir, "wezterm.exe"))) return dir;

  const parent = join(dir, "..");
  const staging = join(parent, `.staging-${process.pid}-${Date.now()}`);
  const zipPath = join(parent, `${WEZTERM_PORTABLE_FOLDER}.zip.part`);
  await mkdir(staging, { recursive: true });
  try {
    deps.log?.info?.(
      `downloading WezTerm ${WEZTERM_PORTABLE_VERSION} (portable)`,
    );
    const res = await (deps.fetchImpl ?? fetch)(WEZTERM_PORTABLE_URL, {
      redirect: "follow",
    });
    if (!res.ok) {
      throw new Error(`download failed with HTTP ${res.status}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const digest = createHash("sha256").update(bytes).digest("hex");
    const expected = deps.expectedSha256 ?? WEZTERM_PORTABLE_SHA256;
    if (digest !== expected) {
      throw new Error(
        `checksum mismatch (expected ${expected}, got ${digest})`,
      );
    }
    await writeFile(zipPath, bytes);
    await (deps.extract ?? extractWithTar)(zipPath, staging);
    const unpacked = join(staging, WEZTERM_PORTABLE_FOLDER);
    const source = existsSync(join(unpacked, "wezterm.exe"))
      ? unpacked
      : staging;
    if (!existsSync(join(source, "wezterm.exe"))) {
      throw new Error("the WezTerm zip did not contain wezterm.exe");
    }
    await rm(dir, { recursive: true, force: true });
    await rename(source, dir);
    deps.log?.info?.(`WezTerm unpacked to ${dir}`);
    return dir;
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(zipPath, { force: true });
  }
}
