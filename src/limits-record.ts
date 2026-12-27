import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { messageOf } from "./error-message.js";
import type { OwnMemory } from "./own-memory.js";
import type { Pair, Routing } from "./services.js";
import { pairsOf } from "./wire.js";

export interface LimitsPlace {
  readonly file: string;
  /** The setting that names the headers to keep, which C checks. */
  readonly names: unknown;
}

/**
 * Has C keep what the application's own service tells of a login's limits, for the interface to read.
 *
 * @implNote Whose limits they are is told by a text drawn at the start and a count of the logins that followed each other here, so
 * neither a login nor anything made from one is written.
 */
export class LimitsRecord {
  readonly #door = randomUUID();
  readonly #routing: Routing;
  readonly #place: LimitsPlace;
  readonly #memory: OwnMemory;
  readonly #warn: (message: string) => void;
  #latest: string | undefined;
  #logins = 0;
  #warned: string | undefined;

  constructor(routing: Routing, place: LimitsPlace, memory: OwnMemory, warn: (message: string) => void) {
    this.#routing = routing;
    this.#place = place;
    this.#memory = memory;
    this.#warn = warn;
  }

  /** The count of logins up to the one a request goes out on, 0 for a request without one. */
  loginOf(credentials: readonly Pair[]): number {
    if (credentials.length === 0) return 0;
    const login = this.#memory.loginOf(credentials);
    if (login !== this.#latest) this.#logins++;
    this.#latest = login;
    return this.#logins;
  }

  /** @implNote Nobody waits for it, since it waits for the disk and the answer it is about is on its way to the client. */
  keep(login: number, answered: IncomingMessage): void {
    if (login === 0) return;
    const argument = { record_file: this.#place.file, names: this.#place.names, headers: pairsOf(answered.headers), status: answered.statusCode!, now: Date.now(), door: this.#door, login };
    void this.#routing.keep_headers({ argument }).then(({ unkept }) => this.#noted(unkept), (error: unknown) => this.#noted(messageOf(error)));
  }

  /** Tells the log what went wrong, once until something else does or it went well. */
  #noted(wrong: string | null): void {
    if (wrong !== null && wrong !== this.#warned) this.#warn(wrong);
    this.#warned = wrong ?? undefined;
  }
}
