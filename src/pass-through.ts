import type { IncomingMessage, ServerResponse } from "node:http";
import { isMeantFor, NotMeantForUpstream } from "./meant-for.js";
import type { Anthropic, FailureAnswer, Http, LogLine, Routing, RoutingEnums } from "./services.js";
import { upstreamAnswer, type UpstreamAnswer } from "./upstream-answer.js";
import { headersOf, pairsOf, writeBody } from "./wire.js";

export interface PassThrough {
  readonly routing: Routing;
  readonly enums: RoutingEnums;
  readonly anthropic: Anthropic;
  readonly http: Http;
  readonly upstream: unknown;
  /** The address the window was started for. */
  readonly address: string | undefined;
  readonly placeholderAuthorization: unknown;
  readonly keyHeaders: readonly string[];
  readonly writeLog: (lines: readonly LogLine[]) => void;
}

/** Whether a request came with a body, one of 0 bytes included. */
function hasBody({ headers }: IncomingMessage): boolean {
  return headers["content-length"] !== undefined || headers["transfer-encoding"] !== undefined;
}

export type Sent = { readonly answer: UpstreamAnswer } | { readonly error: Error };

/**
 * Sends the request upstream with `body`, to the target and with the headers C answers, answering once its reply begins;
 * throws NotMeantForUpstream for one that is not to go there, before anything is sent, whoever does the sending. What of the
 * conversation is no word of that service's models, as a line the user was told, is left out.
 */
export async function sentWhereMeant(through: PassThrough, request: IncomingMessage, body: Uint8Array, signal: AbortSignal): Promise<Sent> {
  const own = await through.anthropic.own_service_body({ argument: { bytes: body } });
  const bytes = own.is_cut === 1 ? own.bytes : body;
  const argument = {
    upstream: through.upstream,
    url: request.url!,
    headers: pairsOf(request.headers),
    method: request.method!,
    placeholder_authorization: through.placeholderAuthorization,
    placeholder_key_headers: through.keyHeaders,
  };
  const routed = await through.routing.pass_through({ argument });
  if (!isMeantFor(through.upstream, through.address, routed.secret_headers)) throw new NotMeantForUpstream();
  const leaving = { target: routed.target, method: request.method!, headers: routed.headers, secretHeaders: routed.secret_headers, body: routed.sends_body === 1 && hasBody(request) ? bytes : undefined };
  try {
    return { answer: await upstreamAnswer(through.http, leaving, signal) };
  } catch (error) {
    return { error: error as Error };
  }
}

export function unreachable(through: PassThrough, error: Error): Promise<FailureAnswer> {
  return through.routing.failure({ argument: { reason: through.enums.forebay_failure_reason.FOREBAY_UPSTREAM_UNREACHABLE, upstream: through.upstream, detail: error.message } });
}

/** Answers once the client took what it was sent, or went away. */
function drained(response: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const settled = (): void => {
      response.off("drain", settled);
      response.off("close", settled);
      resolve();
    };
    response.on("drain", settled);
    response.on("close", settled);
  });
}

async function relayed(answer: UpstreamAnswer, response: ServerResponse): Promise<void> {
  for (let bytes = await answer.next(); bytes !== undefined; bytes = await answer.next()) {
    if (!response.write(bytes) && !response.destroyed) await drained(response);
    if (response.destroyed) return;
  }
  response.end();
}

/** Hands the client the upstream's reply as it comes, whole or as far as it got, and releases it. */
export async function handedOn(through: PassThrough, answer: UpstreamAnswer, response: ServerResponse): Promise<void> {
  try {
    const replied = await through.routing.reply_headers({ argument: { headers: answer.headers, rewritten: 0 } });
    response.writeHead(answer.status, headersOf(replied.headers));
    await relayed(answer, response).catch(() => response.destroy());
  } finally {
    await answer.release();
  }
}

/** Sends the request upstream, and its answer back as it came. */
export async function passThrough(through: PassThrough, request: IncomingMessage, body: Buffer, response: ServerResponse, signal: AbortSignal): Promise<void> {
  const answered = await sentWhereMeant(through, request, body, signal);
  if ("answer" in answered) {
    await handedOn(through, answered.answer, response);
    return;
  }
  if (signal.aborted) return;
  const failure = await unreachable(through, answered.error);
  through.writeLog(failure.log);
  const reply = await through.anthropic.error_envelope({ argument: { reply_kind: failure.reply_kind, message: failure.message } });
  writeBody(response, failure.status, reply.headers, reply.bytes);
}
