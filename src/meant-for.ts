import type { IncomingMessage } from "node:http";
import type { Pair } from "./services.js";

/** The header a launch has Claude Code send with every request: the address the user's own login may go to. */
const HEADER = "x-claude-code-proxy-upstream";

const REFUSED = "claude-code-proxy kept your request back: this window was not started for the address the proxy sends it to. Close every window of Claude Code and start again.";

/** A request that is not to go to `upstream`, whose message is for the user and names no address. */
export class NotMeantForUpstream extends Error {
  constructor() {
    super(REFUSED);
  }
}

/** Takes the address off the request and answers it, so nothing after this can log it or send it on. */
export function takenAddress(incoming: IncomingMessage): string | undefined {
  const address = incoming.headers[HEADER];
  delete incoming.headers[HEADER];
  return typeof address === "string" ? address : undefined;
}

/** The headers that may carry a login, and no other. */
export function credentialsIn(headers: readonly Pair[], keyHeaders: readonly string[]): Pair[] {
  const names = new Set(["authorization", ...keyHeaders.map((name) => name.toLowerCase())]);
  return headers.filter(({ name }) => names.has(name.toLowerCase()));
}

/** @implNote A launch escapes what a header cannot carry the same way. */
function asHeader(upstream: unknown): string {
  return String(upstream).replace(/[^\x21-\x7e]+/gu, encodeURIComponent);
}

/**
 * Whether a request started for `address` may go to `upstream`; `leaving` are the headers it leaves with, the placeholder
 * gone, so a credential among them is the user's own.
 *
 * @implNote `upstream` is read at the start alone, so a window opened later can have been let in for another one.
 */
export function isMeantFor(upstream: unknown, address: string | undefined, leaving: readonly Pair[], keyHeaders: readonly string[]): boolean {
  return address === undefined ? credentialsIn(leaving, keyHeaders).length === 0 : address === asHeader(upstream);
}
