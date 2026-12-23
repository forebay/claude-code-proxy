import type { IncomingHttpHeaders } from "node:http";

/** Claude Code started in a terminal; `claude -p`, the SDK and every other way name themselves in the place of `cli`. */
const WINDOW_AGENT = /^claude-cli\/\S+ \(external, cli\)$/;

/** What tells the window a request came from apart, which Claude Code names its session, undefined for a request that names none. */
export function windowOf(headers: IncomingHttpHeaders): string | undefined {
  const session = headers["x-claude-code-session-id"];
  return typeof session === "string" ? session : undefined;
}

/**
 * Whether the user reads the answer to this request in a window: of its conversation, and not of a subagent, a summary or
 * an answer in a form some program asked for.
 */
export function isReadInWindow(headers: IncomingHttpHeaders, body: Buffer): boolean {
  if (!WINDOW_AGENT.test(headers["user-agent"] ?? "")) return false;
  if (headers["x-claude-code-agent-id"] !== undefined || headers["x-claude-code-compaction"] !== undefined) return false;
  const request = JSON.parse(body.toString("utf8")) as { readonly tools?: readonly unknown[]; readonly output_config?: { readonly format?: unknown } };
  return (request.tools?.length ?? 0) > 0 && request.output_config?.format === undefined;
}
