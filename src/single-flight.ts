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
export function createSingleFlight<T>(): (
  key: string,
  start: () => Promise<T>,
) => Promise<T> {
  const running = new Map<string, Promise<T>>();
  return (key, start) => {
    const pending = running.get(key);
    if (pending) return pending;
    const run = start().finally(() => {
      running.delete(key);
    });
    running.set(key, run);
    return run;
  };
}
