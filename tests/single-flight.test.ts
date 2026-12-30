/**
 * BOFF-34024: concurrent starts of one session's web terminal share one
 * start, so a second ttyd is never spawned for the same session.
 */
import { describe, expect, it } from "bun:test";
import { createSingleFlight } from "../src/single-flight.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createSingleFlight", () => {
  it("shares one running start between concurrent callers of the same key", async () => {
    const flight = createSingleFlight<number>();
    const gate = deferred<number>();
    let starts = 0;
    const start = () => {
      starts += 1;
      return gate.promise;
    };
    const a = flight("s1", start);
    const b = flight("s1", start);
    expect(starts).toBe(1);
    gate.resolve(7681);
    expect(await a).toBe(7681);
    expect(await b).toBe(7681);
  });

  it("starts separately for different keys", async () => {
    const flight = createSingleFlight<string>();
    let starts = 0;
    const start = (v: string) => async () => {
      starts += 1;
      return v;
    };
    const [a, b] = await Promise.all([
      flight("s1", start("one")),
      flight("s2", start("two")),
    ]);
    expect([a, b]).toEqual(["one", "two"]);
    expect(starts).toBe(2);
  });

  it("starts afresh once the earlier start settled, also after a failure", async () => {
    const flight = createSingleFlight<number>();
    let starts = 0;
    await expect(
      flight("s1", async () => {
        starts += 1;
        throw new Error("ttyd exited immediately");
      }),
    ).rejects.toThrow("ttyd exited immediately");
    expect(await flight("s1", async () => ++starts)).toBe(2);
    expect(await flight("s1", async () => ++starts)).toBe(3);
  });

  it("turns a start that throws synchronously into a rejection", async () => {
    const flight = createSingleFlight<number>();
    const run = flight("s1", () => {
      throw new Error("spawn failed");
    });
    await expect(run).rejects.toThrow("spawn failed");
    expect(await flight("s1", async () => 1)).toBe(1);
  });

  it("settled waits for the running start of a key, whatever its outcome", async () => {
    const flight = createSingleFlight<number>();
    const gate = deferred<number>();
    const run = flight("s1", () => gate.promise);
    run.catch(() => {});
    let done = false;
    const waiting = flight.settled("s1").then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    gate.reject(new Error("ttyd exited"));
    await waiting;
    expect(done).toBe(true);
    // Nothing running: settles at once, for one key and for all.
    await flight.settled("s1");
    await flight.settled();
  });

  it("settled without a key waits for every running start", async () => {
    const flight = createSingleFlight<string>();
    const a = deferred<string>();
    const b = deferred<string>();
    void flight("s1", () => a.promise);
    void flight("s2", () => b.promise);
    let done = false;
    const waiting = flight.settled().then(() => {
      done = true;
    });
    a.resolve("one");
    await Promise.resolve();
    await Promise.resolve();
    expect(done).toBe(false);
    b.resolve("two");
    await waiting;
    expect(done).toBe(true);
  });

  it("gives every concurrent caller the same failure", async () => {
    const flight = createSingleFlight<number>();
    const gate = deferred<number>();
    const a = flight("s1", () => gate.promise);
    const b = flight("s1", () => gate.promise);
    gate.reject(new Error("port in use"));
    await expect(a).rejects.toThrow("port in use");
    await expect(b).rejects.toThrow("port in use");
  });
});
