import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseAttachArgs } from "../src/attach.js";
import {
  isAuthorized,
  parseSize,
  renderTerminalPage,
  startPaneServer,
} from "../src/pane-server.js";
import type { PaneServerHandle } from "../src/pane-server.js";

const FAKE_WEZTERM = `#!/bin/sh
d="$FAKE_WEZ_DIR"
[ "$2" = "--no-auto-start" ] || exit 3
case "$3" in
  list) [ -f "$d/list-fails" ] && exit 1; cat "$d/list.json" ;;
  get-text) cat "$d/screen.txt" ;;
  send-text) cat >> "$d/input.log" ;;
  *) exit 2 ;;
esac
`;

const ASSETS = {
  css: ".xterm{}",
  scripts: ["window.Terminal = function () {};"],
};

describe("BOFF-33846: terminal page and helpers", () => {
  it("renders a self-contained page that connects to <page>/ws with the tty protocol", () => {
    const html = renderTerminalPage({
      css: "a{}</style>",
      scripts: ["var x = '</script>';"],
    });
    expect(html).toContain("<!doctype html>");
    expect(html).toContain('"/ws", ["tty"]');
    expect(html).toContain("vt-terminal-appearance");
    expect(html).toContain("Ctrl+Shift+C copies");
    // Ctrl+Shift+V must preventDefault so the browser does not paste twice;
    // plain Ctrl+V returns false without preventDefault so ^V is suppressed
    // and the single native paste event handles it.
    expect(html).toContain("event.preventDefault();");
    expect(html).toContain('key === "v"');
    // Inline assets cannot close their own element.
    expect(html).toContain("a{}<\\/style>");
    expect(html).toContain("var x = '<\\/script>';");
  });

  it("loads the real xterm.js assets", () => {
    const html = renderTerminalPage({ css: "", scripts: [] });
    expect(html.length).toBeGreaterThan(1000);
    const server = startPaneServer({
      paneId: 1,
      wezterm: "/nonexistent",
      host: "127.0.0.1",
      port: 0,
    });
    server.stop();
  });

  it("parses viewer sizes and rejects nonsense", () => {
    expect(parseSize('{"columns":120,"rows":40}')).toEqual({
      cols: 120,
      rows: 40,
    });
    expect(parseSize('{"AuthToken":"","columns":99.6,"rows":20.2}')).toEqual({
      cols: 99,
      rows: 20,
    });
    expect(parseSize('{"columns":99999,"rows":99999}')).toEqual({
      cols: 1000,
      rows: 500,
    });
    expect(parseSize('{"columns":0,"rows":10}')).toBeNull();
    expect(parseSize('{"columns":"x","rows":10}')).toBeNull();
    expect(parseSize("not json")).toBeNull();
  });

  it("checks basic auth only when a credential is configured", () => {
    const cred = ["vibe", ["synth", "pw"].join("-")].join(":");
    const good = `Basic ${Buffer.from(cred).toString("base64")}`;
    expect(isAuthorized(null, undefined)).toBe(true);
    expect(isAuthorized(null, cred)).toBe(false);
    expect(isAuthorized("Bearer x", cred)).toBe(false);
    expect(isAuthorized("Basic d3Jvbmc=", cred)).toBe(false);
    expect(isAuthorized(good, cred)).toBe(true);
  });

  it("refuses to listen on a wildcard address", () => {
    for (const host of ["0.0.0.0", "::", "", "*"]) {
      expect(() =>
        startPaneServer(
          { paneId: 1, wezterm: "wezterm", host, port: 0 },
          { assets: ASSETS },
        ),
      ).toThrow(/wildcard/);
    }
  });

  it("parses --serve arguments", () => {
    expect(
      parseAttachArgs(["--serve", "--port", "7890", "--pane", "4"], {}),
    ).toEqual({
      paneId: 4,
      wezterm: "wezterm",
      serve: { host: "127.0.0.1", port: 7890 },
    });
    expect(
      parseAttachArgs(
        ["--serve", "--host", "127.0.0.2", "--port", "1", "--pane", "4"],
        {},
      ).serve,
    ).toEqual({ host: "127.0.0.2", port: 1 });
    expect(() => parseAttachArgs(["--serve", "--pane", "4"], {})).toThrow(
      /usage/,
    );
    expect(() =>
      parseAttachArgs(["--serve", "--port", "70000", "--pane", "4"], {}),
    ).toThrow(/usage/);
  });
});

/** A ttyd-protocol viewer. */
class Viewer {
  output = "";
  title = "";
  closed: { code: number; reason: string } | null = null;
  readonly ws: WebSocket;
  readonly opened: Promise<void>;
  constructor(url: string, size = { columns: 30, rows: 4 }) {
    this.ws = new WebSocket(url, ["tty"]);
    this.ws.binaryType = "arraybuffer";
    this.opened = new Promise((resolve) => {
      this.ws.onopen = () => {
        this.ws.send(
          new TextEncoder().encode(JSON.stringify({ AuthToken: "", ...size })),
        );
        resolve();
      };
    });
    this.ws.onmessage = (event) => {
      const data = new Uint8Array(event.data as ArrayBuffer);
      const body = new TextDecoder().decode(data.subarray(1));
      if (data[0] === 48) this.output += body;
      if (data[0] === 49) this.title = body;
    };
    this.ws.onclose = (event) => {
      this.closed = { code: event.code, reason: event.reason };
    };
  }
  send(type: string, payload: string) {
    this.ws.send(new TextEncoder().encode(type + payload));
  }
}

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

describe.skipIf(process.platform === "win32")("BOFF-33846: pane server", () => {
  const dirs: string[] = [];
  const servers: PaneServerHandle[] = [];
  const origDir = process.env.FAKE_WEZ_DIR;
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    if (origDir === undefined) delete process.env.FAKE_WEZ_DIR;
    else process.env.FAKE_WEZ_DIR = origDir;
  });

  function setup(credential?: string) {
    const dir = mkdtempSync(join(tmpdir(), "fake-wez-srv-"));
    dirs.push(dir);
    const bin = join(dir, "wezterm");
    writeFileSync(bin, FAKE_WEZTERM);
    chmodSync(bin, 0o755);
    process.env.FAKE_WEZ_DIR = dir;
    const list = (id: number) =>
      JSON.stringify([
        { pane_id: id, cursor_x: 2, cursor_y: 2, size: { rows: 4, cols: 30 } },
      ]);
    writeFileSync(join(dir, "list.json"), list(5));
    writeFileSync(
      join(dir, "screen.txt"),
      "boot\r\n$ echo hi\r\nhi\r\n$ \r\n\r\n",
    );
    const server = startPaneServer(
      { paneId: 5, wezterm: bin, host: "127.0.0.1", port: 0, credential },
      { assets: ASSETS },
    );
    servers.push(server);
    return { dir, server, list, base: `127.0.0.1:${server.port}` };
  }

  it("serves the page and the token, and 404s the rest", async () => {
    const { base } = setup();
    const page = await fetch(`http://${base}/`);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain("window.Terminal = function");
    expect(await (await fetch(`http://${base}/token`)).json()).toEqual({
      token: "",
    });
    expect((await fetch(`http://${base}/nope`)).status).toBe(404);
    expect((await fetch(`http://${base}/ws`)).status).toBe(400);
  });

  it("asks for credentials when one is configured", async () => {
    const cred = ["vibe", ["synth", "pw"].join("-")].join(":");
    const { base } = setup(cred);
    const denied = await fetch(`http://${base}/`);
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate")).toContain("Basic");
    const ok = await fetch(`http://${base}/token`, {
      headers: {
        authorization: `Basic ${Buffer.from(cred).toString("base64")}`,
      },
    });
    expect(ok.status).toBe(200);
  });

  it("shows the same pane to every viewer, forwards input, and ends with the pane", async () => {
    const { dir, server, list, base } = setup();
    const a = new Viewer(`ws://${base}/ws`);
    await a.opened;
    await until(() => a.output.includes("$ echo hi"));
    expect(a.title).toBe("VibeControls session");
    expect(a.output).toContain("boot");

    const b = new Viewer(`ws://${base}/ws`, { columns: 20, rows: 3 });
    await b.opened;
    await until(() => b.output.includes("hi"));

    a.send("0", "ls\r");
    b.send("0", "pwd\r");
    await until(
      () =>
        existsSync(join(dir, "input.log")) &&
        readFileSync(join(dir, "input.log"), "utf8").includes("pwd\r"),
    );
    expect(readFileSync(join(dir, "input.log"), "utf8")).toBe("ls\rpwd\r");

    // A resize redraws that viewer.
    const before = b.output.length;
    b.send("1", JSON.stringify({ columns: 40, rows: 6 }));
    await until(() => b.output.length > before);
    b.send("2", "");

    // The pane ends: both viewers hear it and the server stops with 0.
    writeFileSync(join(dir, "list.json"), list(6));
    expect(await server.done).toBe(0);
    await until(() => a.closed !== null && b.closed !== null);
    expect(a.output).toContain("This VibeControls session has ended");
    expect(a.closed).toEqual({ code: 1000, reason: "pane-ended" });
  }, 20_000);

  it("stops with 1 and says what to do when the mux server does not answer", async () => {
    const { dir, server, base } = setup();
    writeFileSync(join(dir, "list-fails"), "");
    const a = new Viewer(`ws://${base}/ws`);
    await a.opened;
    expect(await server.done).toBe(1);
    await until(() => a.closed !== null);
    expect(a.output).toContain("vibe restart");
    expect(a.closed?.reason).toBe("mux-unreachable");
  }, 20_000);
});
