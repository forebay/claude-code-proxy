import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Anthropic, FailureAnswer, LogLine, Pair, Routing, RoutingEnums } from "./services.js";
import { headersOf, pairsOf, writeBody } from "./wire.js";

export interface PassThrough {
  readonly routing: Routing;
  readonly enums: RoutingEnums;
  readonly anthropic: Anthropic;
  readonly upstream: unknown;
  readonly placeholderAuthorization: unknown;
  readonly keyHeaders: readonly string[];
  readonly writeLog: (lines: readonly LogLine[]) => void;
}

export type Sent = { readonly incoming: IncomingMessage } | { readonly error: Error };

function sentTo(target: string, method: string, headers: readonly Pair[], body: Uint8Array, signal: AbortSignal): Promise<Sent> {
  const url = new URL(target);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve) => {
    const outgoing = send(url, { method, headers: headersOf(headers), signal }, (incoming) => resolve({ incoming }));
    outgoing.on("error", (error) => resolve({ error }));
    outgoing.end(body);
  });
}

/**
 * Sends the request upstream with `body`, to the target and with the headers C answers, answering once its reply begins. What of the
 * conversation is no word of that service's models, as a line the user was told, is left out.
 */
export async function sent(through: PassThrough, request: IncomingMessage, body: Uint8Array, signal: AbortSignal): Promise<Sent> {
  const own = await through.anthropic.own_service_body({ argument: { bytes: body } });
  const bytes = own.is_cut === 1 ? own.bytes : body;
  const argument = {
    upstream: through.upstream,
    url: request.url!,
    headers: pairsOf(request.headers),
    body_length: bytes.length,
    placeholder_authorization: through.placeholderAuthorization,
    placeholder_key_headers: through.keyHeaders,
  };
  const routed = await through.routing.pass_through({ argument });
  return sentTo(routed.target, request.method!, routed.headers, bytes, signal);
}

export function unreachable(through: PassThrough, error: Error): Promise<FailureAnswer> {
  return through.routing.failure({ argument: { reason: through.enums.forebay_failure_reason.FOREBAY_UPSTREAM_UNREACHABLE, upstream: through.upstream, detail: error.message } });
}

/** Hands the client the upstream's reply as it comes, whole or as far as it got. */
export async function handedOn(through: PassThrough, upstream: IncomingMessage, response: ServerResponse): Promise<void> {
  const replied = await through.routing.reply_headers({ argument: { headers: pairsOf(upstream.headers), rewritten: 0 } });
  response.writeHead(upstream.statusCode!, headersOf(replied.headers));
  await new Promise<void>((resolve) => {
    upstream.pipe(response);
    upstream.on("end", () => resolve());
    upstream.on("close", () => {
      if (!upstream.readableEnded) response.destroy();
      resolve();
    });
    upstream.on("error", () => {
      response.destroy();
      resolve();
    });
  });
}

/** Sends the request upstream, and its answer back as it came. */
export async function passThrough(through: PassThrough, request: IncomingMessage, body: Buffer, response: ServerResponse, signal: AbortSignal): Promise<void> {
  const answered = await sent(through, request, body, signal);
  if (signal.aborted) return;
  if ("incoming" in answered) {
    await handedOn(through, answered.incoming, response);
    return;
  }
  const failure = await unreachable(through, answered.error);
  through.writeLog(failure.log);
  const reply = await through.anthropic.error_envelope({ argument: { reply_kind: failure.reply_kind, message: failure.message } });
  writeBody(response, failure.status, reply.headers, reply.bytes);
}
