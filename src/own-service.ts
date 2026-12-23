import type { IncomingMessage, ServerResponse } from "node:http";
import { handedOn, sent, unreachable, type PassThrough } from "./pass-through.js";
import type { OwnServiceArgument, Pair, Report } from "./services.js";
import { pairsOf } from "./wire.js";

const FIRST_FAILED_STATUS = 400;

/** One request as the application sent it, which C may send to the application's own service on the login it came with. */
export interface OwnRequest {
  readonly through: PassThrough;
  readonly incoming: IncomingMessage;
  readonly body: Buffer;
  readonly response: ServerResponse;
  readonly signal: AbortSignal;
  /** The models a request names that no provider takes. */
  readonly models: readonly string[];
}

/** Asks the application's own service, and holds an answer it failed with back until C decided what becomes of it. */
export class OwnService {
  readonly #request: OwnRequest;
  readonly #rests: Map<string, number>;
  #held: IncomingMessage | undefined;

  /** `rests` is until when the service is limited for each model asked for, as C told it. */
  constructor(request: OwnRequest, rests: Map<string, number>) {
    this.#request = request;
    this.#rests = rests;
  }

  /** What C tells from whether the application sent a login: the headers that may carry one, and no other. */
  argumentFor(model: string | null): OwnServiceArgument {
    const { through, incoming, body, models } = this.#request;
    const rest = this.#rests.get(model ?? "");
    return {
      headers: this.#credentials(),
      placeholder_authorization: through.placeholderAuthorization,
      placeholder_key_headers: through.keyHeaders,
      now: Date.now(),
      models,
      has_body: body.length > 0 ? 1 : 0,
      ...(rest === undefined ? {} : { has_rest_until: 1, rest_until: rest }),
    };
  }

  rested(model: string | null, until: number): void {
    this.#rests.set(model ?? "", until);
  }

  /**
   * Sends the request without the thinking other providers left in it, hands a good answer on as it comes, and answers the
   * report of how it went, or undefined once the client went away or a good answer broke off.
   */
  async asked(): Promise<Report | undefined> {
    const { through, incoming, body, response, signal } = this.#request;
    const own = await through.anthropic.own_service_body({ argument: { bytes: body } });
    const answered = await sent(through, incoming, own.is_cut === 1 ? own.bytes : body, signal);
    if (signal.aborted) return undefined;
    if ("error" in answered) return { kind: through.enums.forebay_report_kind.FOREBAY_REPORT_THROWN, message: (await unreachable(through, answered.error)).message };
    if (answered.incoming.statusCode! >= FIRST_FAILED_STATUS) return this.#heldBack(answered.incoming);
    await handedOn(through, answered.incoming, response);
    return response.destroyed && !response.writableFinished ? undefined : { kind: through.enums.forebay_report_kind.FOREBAY_REPORT_RESPONSE };
  }

  /** Hands the client the answer held back. */
  async answer(): Promise<void> {
    const held = this.#held!;
    this.#held = undefined;
    await handedOn(this.#request.through, held, this.#request.response);
  }

  /** Ends an answer that was held back and that nobody is handed. */
  release(): void {
    this.#held?.destroy();
    this.#held = undefined;
  }

  #credentials(): Pair[] {
    const names = new Set(["authorization", ...this.#request.through.keyHeaders.map((name) => name.toLowerCase())]);
    return pairsOf(this.#request.incoming.headers).filter(({ name }) => names.has(name.toLowerCase()));
  }

  /** @implNote Its body is left unread, so whoever answers next waits for no more than the headers. */
  async #heldBack(incoming: IncomingMessage): Promise<Report> {
    const { through } = this.#request;
    incoming.on("error", () => undefined);
    this.#held = incoming;
    const headers = pairsOf(incoming.headers);
    const now = Date.now();
    const reset = await through.anthropic.reset_time({ argument: { headers, now } });
    const wait = reset.has_reset_at === 1 ? { has_retry_after: 1, retry_after_milliseconds: Math.max(0, reset.reset_at - now) } : {};
    return { kind: through.enums.forebay_report_kind.FOREBAY_REPORT_FAILURE, status: incoming.statusCode!, headers, now, ...wait };
  }
}
