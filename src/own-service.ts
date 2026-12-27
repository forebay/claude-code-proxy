import type { IncomingMessage, ServerResponse } from "node:http";
import type { Answerers } from "./answerers.js";
import type { OwnMemory } from "./own-memory.js";
import { handedOn, sent, unreachable, type PassThrough } from "./pass-through.js";
import type { OwnServiceArgument, Pair, Report } from "./services.js";
import { isReadInWindow, windowOf } from "./user-window.js";
import { pairsOf } from "./wire.js";

const FIRST_FAILED_STATUS = 400;
/** What the user does in Claude Code to sign in again. */
const SIGN_IN = "type /login";
/** What a sentence calls that login. */
const LOGIN = "Claude login";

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

/** The headers of the request that may carry a login, and no other. */
function credentialsOf({ through, incoming }: OwnRequest): Pair[] {
  const names = new Set(["authorization", ...through.keyHeaders.map((name) => name.toLowerCase())]);
  return pairsOf(incoming.headers).filter(({ name }) => names.has(name.toLowerCase()));
}

/** Asks the application's own service, and holds an answer it failed with back until C decided what becomes of it. */
export class OwnService {
  readonly #request: OwnRequest;
  readonly #memory: OwnMemory;
  readonly #credentials: readonly Pair[];
  readonly #login: string;
  readonly #window: string | undefined;
  #held: IncomingMessage | undefined;

  constructor(request: OwnRequest, memory: OwnMemory) {
    this.#request = request;
    this.#memory = memory;
    this.#credentials = credentialsOf(request);
    this.#login = memory.loginOf(this.#credentials);
    this.#window = windowOf(request.incoming.headers);
  }

  /** What C tells from whether the application sent a login: the headers that may carry one, and no other. */
  argumentFor(model: string | null): OwnServiceArgument {
    const { through, body, models } = this.#request;
    const rest = this.#memory.rests(this.#login, model ?? "");
    const refusal = this.#memory.refusalOf(this.#login, this.#window);
    return {
      headers: this.#credentials,
      placeholder_authorization: through.placeholderAuthorization,
      placeholder_key_headers: through.keyHeaders,
      now: Date.now(),
      models,
      has_body: body.length > 0 ? 1 : 0,
      refused_at: refusal?.at ?? 0,
      is_refused_login: refusal?.isOfLogin === true ? 1 : 0,
      sign_in: SIGN_IN,
      login: LOGIN,
      ...(rest === undefined ? {} : { has_rest_until: 1, rest_until: rest }),
    };
  }

  rested(model: string | null, until: number): void {
    this.#memory.rest(this.#login, model ?? "", until);
  }

  refused(): void {
    this.#memory.refuse(this.#login, this.#window);
  }

  get window(): string | undefined {
    return this.#window;
  }

  isReadInWindow(): boolean {
    return isReadInWindow(this.#request.incoming.headers, this.#request.body);
  }

  /** Whether the answer that begins now is where the user is told that the login is refused, which one answer does. */
  tellsRefusal(): boolean {
    return this.#memory.tellsRefusal(this.#login, this.#window);
  }

  /** tellsRefusal for a key, known by what it is for: a provider's model and account. */
  tellsKeyRefusal(key: string): boolean {
    return this.#memory.tellsKeyRefusal(key, this.#window);
  }

  /** tellsRefusal for a window that was opened without the login. */
  tellsMissingLogin(): boolean {
    return this.#memory.tellsMissingLogin(this.#window);
  }

  /** Who answers each model asked for by its own id, and which window was told of it. */
  get answerers(): Answerers {
    return this.#memory.answerers;
  }

  keyTaken(key: string): void {
    this.#memory.keyTaken(key);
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
    this.#memory.accept(this.#login, this.#window);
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
