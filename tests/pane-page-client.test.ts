import { describe, expect, it } from "bun:test";
import { runInNewContext } from "node:vm";

import { renderTerminalPage } from "../src/pane-server.js";

/**
 * BOFF-35863: runs the browser script of the Windows pane page against small
 * fakes of xterm.js and the DOM, so the behaviour (not only the markup) is
 * checked: the agent's page helper can find the terminal, links need
 * Ctrl+click (Cmd+click on macOS) and show a hint, and a mouse selection is
 * copied when it ends.
 */

type Listener = (event: Record<string, unknown>) => void;

interface FakeElement {
  id: string;
  hidden: boolean;
  textContent: string;
  style: Record<string, string>;
  listeners: Record<string, Listener[]>;
  addEventListener(type: string, fn: Listener): void;
  setAttribute(name: string, value: string): void;
  appendChild(child: FakeElement): void;
  contains(): boolean;
}

function element(id = ""): FakeElement {
  return {
    id,
    hidden: true,
    textContent: "",
    style: {},
    listeners: {},
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    },
    setAttribute() {},
    appendChild() {},
    contains: () => true,
  };
}

interface LinkOptions {
  hover(event: Record<string, unknown>, uri: string): void;
  leave(): void;
}

interface Harness {
  window: Record<string, unknown>;
  term: { element: FakeElement; selection: string };
  linkHandler: (event: Record<string, unknown>, uri: string) => void;
  linkOptions: LinkOptions;
  opened: string[][];
  clipboard: string[];
  byId: Record<string, FakeElement>;
  flush(): Promise<void>;
}

function clientScript(): string {
  const html = renderTerminalPage({ css: "", scripts: [] });
  const marker = "<script>";
  const start = html.lastIndexOf(marker) + marker.length;
  return html.slice(start, html.lastIndexOf("</script>"));
}

function run(
  platform: string,
  opts: {
    clipboardFails?: boolean;
    prepare?: (
      win: Record<string, unknown>,
      term: { open: () => void },
    ) => void;
  } = {},
): Harness {
  const byId: Record<string, FakeElement> = {
    terminal: element("terminal"),
    status: element("status"),
    copied: element("copied"),
  };
  const created: FakeElement[] = [];
  const opened: string[][] = [];
  const clipboard: string[] = [];
  const timers: Array<() => void> = [];
  const state: Partial<Harness> = {};
  const term = {
    element: element("xterm"),
    selection: "",
    options: {} as Record<string, unknown>,
    cols: 80,
    rows: 24,
    loadAddon() {},
    open() {},
    focus() {},
    write() {},
    onData() {},
    onResize() {},
    attachCustomKeyEventHandler() {},
    hasSelection() {
      return this.selection !== "";
    },
    getSelection() {
      return this.selection;
    },
  };
  const window: Record<string, unknown> = {};
  Object.assign(window, {
    innerWidth: 1200,
    innerHeight: 800,
    location: { href: "http://127.0.0.1:7881/" },
    navigator: {
      platform,
      userAgent: platform,
      clipboard: {
        writeText: (text: string) => {
          if (opts.clipboardFails) return Promise.reject(new Error("blocked"));
          clipboard.push(text);
          return Promise.resolve();
        },
      },
    },
    document: {
      getElementById: (id: string) => byId[id],
      createElement: () => {
        const el = element();
        created.push(el);
        return el;
      },
      body: { appendChild: (el: FakeElement) => (byId[el.id] = el) },
    },
    Terminal: function Terminal() {
      return term;
    },
    FitAddon: {
      FitAddon: function FitAddon() {
        return { fit() {} };
      },
    },
    WebLinksAddon: {
      WebLinksAddon: function WebLinksAddon(
        handler: Harness["linkHandler"],
        options: LinkOptions,
      ) {
        state.linkHandler = handler;
        state.linkOptions = options;
        return {};
      },
    },
    open: (...args: string[]) => {
      opened.push(args);
      return { opener: window };
    },
    WebSocket: function WebSocket() {
      return {};
    },
    TextEncoder,
    TextDecoder,
    URL,
    setTimeout: (fn: () => void) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout() {},
    addEventListener() {},
  });
  window.window = window;
  opts.prepare?.(window, term);
  runInNewContext(clientScript(), window);
  return {
    window,
    term,
    linkHandler: state.linkHandler as Harness["linkHandler"],
    linkOptions: state.linkOptions as LinkOptions,
    opened,
    clipboard,
    byId,
    async flush() {
      while (timers.length) timers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

describe("BOFF-35863: Windows pane page behaviour", () => {
  it("still opens the terminal when the agent's helper throws on attach", () => {
    let opened = false;
    const h = run("Win32", {
      prepare(win, term) {
        Object.defineProperty(win, "term", {
          configurable: true,
          set() {
            throw new Error("helper fault");
          },
        });
        term.open = () => {
          opened = true;
        };
      },
    });
    expect(h.linkHandler).toBeDefined();
    expect(opened).toBe(true);
  });

  it("publishes the terminal as window.term for the agent's page helper (menu)", () => {
    const h = run("Win32");
    expect(h.window.term).toBe(h.term);
  });

  it("opens a link only with Ctrl+click on Windows, in a detached tab", () => {
    const h = run("Win32");
    h.linkHandler(
      { ctrlKey: false, metaKey: false },
      "https://docs.vibecontrols.com/",
    );
    expect(h.opened).toEqual([]);
    h.linkHandler(
      { ctrlKey: true, metaKey: false },
      "https://docs.vibecontrols.com/",
    );
    expect(h.opened).toEqual([
      ["https://docs.vibecontrols.com/", "_blank", "noopener,noreferrer"],
    ]);
  });

  it("uses Cmd+click on macOS and never opens non-web addresses", () => {
    const h = run("MacIntel");
    h.linkHandler({ ctrlKey: true, metaKey: false }, "https://a.example/");
    expect(h.opened).toEqual([]);
    h.linkHandler({ ctrlKey: false, metaKey: true }, "javascript:alert(1)");
    expect(h.opened).toEqual([]);
    h.linkHandler({ ctrlKey: false, metaKey: true }, "https://a.example/");
    expect(h.opened.length).toBe(1);
  });

  it("shows a hover hint naming the modifier and hides it on leave", () => {
    const h = run("Win32");
    h.linkOptions.hover({ clientX: 10, clientY: 20 }, "https://a.example/");
    const hint = h.byId.hint;
    expect(hint?.hidden).toBe(false);
    expect(hint?.textContent).toBe("Ctrl+click to open https://a.example/");
    h.linkOptions.leave();
    expect(hint?.hidden).toBe(true);
  });

  it("copies a mouse selection when it ends and says so", async () => {
    const h = run("Win32");
    const up = h.term.element.listeners.mouseup?.[0];
    expect(up).toBeDefined();
    // A plain click without a selection copies nothing.
    up?.({ button: 0 });
    await h.flush();
    expect(h.clipboard).toEqual([]);
    // The right button belongs to the menu, not to copy-on-select.
    h.term.selection = "HIGHLIGHT-ME";
    up?.({ button: 2 });
    await h.flush();
    expect(h.clipboard).toEqual([]);
    up?.({ button: 0 });
    await h.flush();
    expect(h.clipboard).toEqual(["HIGHLIGHT-ME"]);
    expect(h.byId.copied?.textContent).toBe("Copied");
    expect(h.byId.copied?.hidden).toBe(false);
  });

  it("tells the user what to press when the browser blocks the copy", async () => {
    const h = run("Win32", { clipboardFails: true });
    h.term.selection = "x";
    h.term.element.listeners.mouseup?.[0]?.({ button: 0 });
    await h.flush();
    expect(h.byId.copied?.textContent).toContain("press Ctrl+C");
  });
});
