import { describe, expect, it } from "bun:test";

import { commandInput, encodeKeys, keyNameToBytes } from "../src/keys.js";

describe("BOFF-33846: tmux key names become key bytes", () => {
  it("translates named keys case-insensitively", () => {
    expect(keyNameToBytes("Enter")).toBe("\r");
    expect(keyNameToBytes("enter")).toBe("\r");
    expect(keyNameToBytes("Escape")).toBe("\x1b");
    expect(keyNameToBytes("Tab")).toBe("\t");
    expect(keyNameToBytes("BTab")).toBe("\x1b[Z");
    expect(keyNameToBytes("BSpace")).toBe("\x7f");
    expect(keyNameToBytes("Space")).toBe(" ");
    expect(keyNameToBytes("Up")).toBe("\x1b[A");
    expect(keyNameToBytes("Down")).toBe("\x1b[B");
    expect(keyNameToBytes("Right")).toBe("\x1b[C");
    expect(keyNameToBytes("Left")).toBe("\x1b[D");
    expect(keyNameToBytes("Home")).toBe("\x1b[H");
    expect(keyNameToBytes("End")).toBe("\x1b[F");
    expect(keyNameToBytes("PPage")).toBe("\x1b[5~");
    expect(keyNameToBytes("PageDown")).toBe("\x1b[6~");
    expect(keyNameToBytes("DC")).toBe("\x1b[3~");
    expect(keyNameToBytes("IC")).toBe("\x1b[2~");
    expect(keyNameToBytes("F1")).toBe("\x1bOP");
    expect(keyNameToBytes("F5")).toBe("\x1b[15~");
    expect(keyNameToBytes("F12")).toBe("\x1b[24~");
  });

  it("translates control keys", () => {
    expect(keyNameToBytes("C-c")).toBe("\x03");
    expect(keyNameToBytes("C-C")).toBe("\x03");
    expect(keyNameToBytes("C-m")).toBe("\r");
    expect(keyNameToBytes("C-d")).toBe("\x04");
    expect(keyNameToBytes("C-z")).toBe("\x1a");
    expect(keyNameToBytes("C-[")).toBe("\x1b");
    expect(keyNameToBytes("C-\\")).toBe("\x1c");
    expect(keyNameToBytes("C-]")).toBe("\x1d");
    expect(keyNameToBytes("C-^")).toBe("\x1e");
    expect(keyNameToBytes("C-_")).toBe("\x1f");
    expect(keyNameToBytes("C-?")).toBe("\x7f");
    expect(keyNameToBytes("C-@")).toBe("\x00");
    expect(keyNameToBytes("C-Space")).toBe("\x00");
    expect(keyNameToBytes("C-1")).toBeNull();
    expect(keyNameToBytes("C-Enter")).toBeNull();
  });

  it("translates meta and shift keys", () => {
    expect(keyNameToBytes("M-x")).toBe("\x1bx");
    expect(keyNameToBytes("M-Enter")).toBe("\x1b\r");
    expect(keyNameToBytes("M-Up")).toBe("\x1b\x1b[A");
    expect(keyNameToBytes("C-M-a")).toBe("\x1b\x01");
    expect(keyNameToBytes("C-M-1")).toBeNull();
    expect(keyNameToBytes("M-xy")).toBeNull();
    expect(keyNameToBytes("S-Tab")).toBe("\x1b[Z");
    expect(keyNameToBytes("S-a")).toBe("A");
    expect(keyNameToBytes("S-Up")).toBeNull();
  });

  it("returns null for words that are not key names", () => {
    expect(keyNameToBytes("")).toBeNull();
    expect(keyNameToBytes("hello")).toBeNull();
    expect(keyNameToBytes("q")).toBeNull();
    expect(keyNameToBytes("X-a")).toBeNull();
  });

  it("encodes a sequence of key names and sends other text unchanged", () => {
    expect(encodeKeys("Enter")).toBe("\r");
    expect(encodeKeys("C-m")).toBe("\r");
    expect(encodeKeys("C-c Enter")).toBe("\x03\r");
    expect(encodeKeys("  Up   Up  Enter ")).toBe("\x1b[A\x1b[A\r");
    expect(encodeKeys("ls -la")).toBe("ls -la");
    expect(encodeKeys("Escape :wq Enter")).toBe("Escape :wq Enter");
    expect(encodeKeys("")).toBe("");
    expect(encodeKeys("   ")).toBe("   ");
  });
});

describe("BOFF-33846: commands end with the Enter the shell accepts", () => {
  it("ends Windows commands with a carriage return", () => {
    expect(commandInput("Get-Location", "win32")).toBe("Get-Location\r");
    expect(commandInput("dir\n", "win32")).toBe("dir\r");
    expect(commandInput("echo a\r\necho b", "win32")).toBe("echo a\recho b\r");
  });

  it("keeps the line feed on POSIX shells", () => {
    expect(commandInput("pwd", "linux")).toBe("pwd\n");
    expect(commandInput("pwd", "darwin")).toBe("pwd\n");
  });

  it("defaults to the running platform", () => {
    const expected = process.platform === "win32" ? "x\r" : "x\n";
    expect(commandInput("x")).toBe(expected);
  });
});
