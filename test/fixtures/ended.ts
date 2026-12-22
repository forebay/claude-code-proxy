const ENDED = Symbol.for("claude-code-proxy.test.ended");

/** The implementations ended so far, held by the process, since each bundled plugin has modules of its own. */
function ended(): WeakSet<object> {
  const holder = globalThis as { [ENDED]?: WeakSet<object> };
  return (holder[ENDED] ??= new WeakSet());
}

export function end(implementation: object): void {
  ended().add(implementation);
}

export function isEnded(implementation: unknown): boolean {
  return typeof implementation === "object" && implementation !== null && ended().has(implementation);
}
