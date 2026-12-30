/**
 * One start per key at a time (BOFF-34024).
 *
 * Starting a session's web terminal takes a moment (the ttyd process is
 * spawned, then the provider waits for it before it records the process).
 * Two starts for the same session in that window both found no terminal and
 * each spawned one, leaving a second ttyd that nothing tracked or stopped.
 * After `vibe restart` this happens when the agent brings a terminal back
 * while the service asks for the same terminal. Concurrent callers for the
 * same key now share the start that is already running; the next call after
 * it settled starts afresh.
 */
export interface SingleFlight<T> {
  (key: string, start: () => Promise<T>): Promise<T>;
  /**
   * Resolves once the start running for `key` (or, without a key, every
   * running start) has settled, whatever its outcome. A stop waits for it,
   * so it sees the process that start records instead of missing it.
   */
  settled(key?: string): Promise<void>;
}

export function createSingleFlight<T>(): SingleFlight<T> {
  const running = new Map<string, Promise<T>>();
  const flight = ((key: string, start: () => Promise<T>) => {
    const pending = running.get(key);
    if (pending) return pending;
    let begun: Promise<T>;
    try {
      begun = start();
    } catch (err) {
      // A start that throws synchronously fails like any other start.
      begun = Promise.reject(err);
    }
    const run = begun.finally(() => {
      running.delete(key);
    });
    running.set(key, run);
    return run;
  }) as SingleFlight<T>;
  flight.settled = async (key?: string) => {
    const pending =
      key === undefined
        ? [...running.values()]
        : [running.get(key)].filter((p): p is Promise<T> => !!p);
    await Promise.allSettled(pending);
  };
  return flight;
}
