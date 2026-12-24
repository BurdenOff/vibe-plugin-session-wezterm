import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  TTYD_WINDOWS_CACHE_NAME,
  TTYD_WINDOWS_DOWNLOADS,
  TTYD_WINDOWS_VERSION,
  WEZTERM_PORTABLE_SHA256,
  WEZTERM_PORTABLE_URL,
  WEZTERM_PORTABLE_VERSION,
  installTtydWindows,
  installWeztermPortable,
  resolveTtydWindows,
  ttydWindowsPath,
  weztermPortableDir,
  windowsTarPath,
} from "../src/windows-tools.js";

const roots: string[] = [];
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "wez-tools-"));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const folder = `WezTerm-windows-${WEZTERM_PORTABLE_VERSION}`;
const sha = (bytes: number[]) =>
  createHash("sha256").update(new Uint8Array(bytes)).digest("hex");

/** A fetch that serves `body` and records the URL it was asked for. */
function fakeFetch(body: Uint8Array, status = 200) {
  const urls: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return { impl, urls };
}

describe("BOFF-33846: pinned ttyd for Windows", () => {
  it("pins ttyd 1.7.3 by sha256 for both Windows architectures", () => {
    expect(TTYD_WINDOWS_VERSION).toBe("1.7.3");
    for (const key of ["win32-x64", "win32-arm64"] as const) {
      const d = TTYD_WINDOWS_DOWNLOADS[key];
      expect(d?.url).toBe(
        "https://github.com/tsl0922/ttyd/releases/download/1.7.3/ttyd.win32.exe",
      );
      expect(d?.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(d?.archive).toBe("raw");
    }
    expect(TTYD_WINDOWS_DOWNLOADS["linux-x64"]).toBeUndefined();
  });

  it("keeps the pinned build in its own cache folder", () => {
    const root = tempRoot();
    expect(TTYD_WINDOWS_CACHE_NAME).toBe("ttyd-1.7.3");
    const path = ttydWindowsPath(root);
    expect(path.startsWith(join(root, "ttyd-1.7.3"))).toBe(true);
    expect(resolveTtydWindows(root)).toBeNull();
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "binary");
    expect(resolveTtydWindows(root)).toBe(path);
  });

  it("reports that there is no download outside Windows", async () => {
    if (process.platform === "win32") return;
    const root = tempRoot();
    const origPath = process.env.PATH;
    process.env.PATH = root;
    try {
      await expect(installTtydWindows({ cacheRoot: root })).rejects.toThrow(
        /no download manifest entry/,
      );
    } finally {
      process.env.PATH = origPath;
    }
  });
});

describe("BOFF-33846: portable WezTerm for Windows users without admin rights", () => {
  it("downloads the pinned zip, checks it and unpacks it into the tools cache", async () => {
    const root = tempRoot();
    const body = new TextEncoder().encode("zip bytes");
    const { impl, urls } = fakeFetch(body);
    const realHash = createHash("sha256").update(body).digest("hex");
    // The checksum is pinned to the real release; the fake body cannot match,
    // so the first call must refuse it.
    await expect(
      installWeztermPortable({ cacheRoot: root, fetchImpl: impl }),
    ).rejects.toThrow(
      `checksum mismatch (expected ${WEZTERM_PORTABLE_SHA256}, got ${realHash})`,
    );
    expect(urls).toEqual([WEZTERM_PORTABLE_URL]);
    expect(existsSync(weztermPortableDir(root))).toBe(false);
    // Nothing is left behind after a failed attempt.
    expect(readdirSync(join(root, "wezterm"))).toEqual([]);
  });

  it("unpacks a verified zip and moves the WezTerm folder into place", async () => {
    const root = tempRoot();
    const calls: Array<[string, string]> = [];
    const dir = await installWeztermPortable({
      cacheRoot: root,
      fetchImpl: fakeFetch(new Uint8Array([1])).impl,
      expectedSha256: sha([1]),
      extract: async (zip, dest) => {
        calls.push([zip, dest]);
        expect(existsSync(zip)).toBe(true);
        mkdirSync(join(dest, folder), { recursive: true });
        writeFileSync(join(dest, folder, "wezterm.exe"), "exe");
        writeFileSync(join(dest, folder, "wezterm-mux-server.exe"), "exe");
      },
    });
    expect(dir).toBe(weztermPortableDir(root));
    expect(existsSync(join(dir, "wezterm.exe"))).toBe(true);
    expect(existsSync(join(dir, "wezterm-mux-server.exe"))).toBe(true);
    expect(calls).toHaveLength(1);
    // Zip and staging folder are cleaned up.
    expect(readdirSync(join(root, "wezterm"))).toEqual([folder]);

    // A second call reuses the unpacked copy without downloading.
    const { impl, urls } = fakeFetch(new Uint8Array([1]));
    expect(
      await installWeztermPortable({ cacheRoot: root, fetchImpl: impl }),
    ).toBe(dir);
    expect(urls).toEqual([]);
  });

  it("accepts a zip without a top folder", async () => {
    const root = tempRoot();
    const dir = await installWeztermPortable({
      cacheRoot: root,
      fetchImpl: fakeFetch(new Uint8Array([1])).impl,
      expectedSha256: sha([1]),
      extract: async (_zip, dest) => {
        writeFileSync(join(dest, "wezterm.exe"), "exe");
      },
    });
    expect(existsSync(join(dir, "wezterm.exe"))).toBe(true);
  });

  it("fails clearly on a download error or a zip without wezterm.exe", async () => {
    const root = tempRoot();
    await expect(
      installWeztermPortable({
        cacheRoot: root,
        fetchImpl: fakeFetch(new Uint8Array(), 404).impl,
      }),
    ).rejects.toThrow("download failed with HTTP 404");
    await expect(
      installWeztermPortable({
        cacheRoot: root,
        fetchImpl: fakeFetch(new Uint8Array([1])).impl,
        expectedSha256: sha([1]),
        extract: async () => undefined,
      }),
    ).rejects.toThrow("did not contain wezterm.exe");
    expect(existsSync(weztermPortableDir(root))).toBe(false);
  });

  it("unpacks with the Windows system tar, not a GNU tar on PATH", () => {
    expect(windowsTarPath({ SystemRoot: "D:\\Win" })).toBe(
      join("D:\\Win", "System32", "tar.exe"),
    );
    expect(windowsTarPath({ windir: "E:\\W" })).toBe(
      join("E:\\W", "System32", "tar.exe"),
    );
    expect(windowsTarPath({})).toBe(join("C:\\Windows", "System32", "tar.exe"));
  });
});
