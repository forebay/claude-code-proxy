import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { messageOf } from "./error-message.js";
import { OneAtATime } from "./one-at-a-time.js";
import type { OwnMemory } from "./own-memory.js";
import type { Pair, Routing } from "./services.js";
import { pairsOf } from "./wire.js";

const SETTING = "limitHeaders";
/** What of an answer tells whose login it is. C refuses the headers that carry a credential itself. */
const TELLS_THE_LOGIN = "anthropic-organization-id";

export interface LimitsPlace {
  readonly file: string;
  /** The setting that names the headers to keep, which C checks. */
  readonly names: unknown;
}

/** What an answer told, for C to keep. */
interface Told {
  readonly login: number;
  readonly headers: readonly Pair[];
  readonly status: number;
  readonly now: number;
}

function isGood({ status }: Told): boolean {
  return status >= 200 && status < 300;
}

/**
 * The two as one answer, the later one's headers before those only the earlier one carried.
 * @implNote A good answer without limits ends those of the login before, so a failed one after it must not hide that it was good.
 */
function joined(earlier: Told, later: Told): Told {
  const names = new Set(later.headers.map(({ name }) => name));
  const headers = [...later.headers, ...earlier.headers.filter(({ name }) => !names.has(name))];
  return { ...later, headers, status: isGood(earlier) ? earlier.status : later.status };
}

/** What is to wait for its turn once `told` came beside what waited. */
function newest(waiting: Told, told: Told): Told {
  if (waiting.login < told.login) return told;
  return waiting.login === told.login ? joined(waiting, told) : waiting;
}

function refused(detail: string, fix: string): string {
  return `the setting ${SETTING} is refused, so no limit of your login is kept: ${detail}; fix: ${fix}`;
}

/** What went wrong with a call, in C's own words for a refusal, which only the setting can bring about. */
function problemOf(error: unknown): string {
  const { detail, fix } = error as { detail?: string | null; fix?: string | null };
  return detail && fix ? refused(detail, fix) : messageOf(error);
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
  readonly #turns: OneAtATime<Told>;
  #latest: string | undefined;
  #logins = 0;

  constructor(routing: Routing, place: LimitsPlace, memory: OwnMemory, warn: (message: string) => void) {
    this.#routing = routing;
    this.#place = place;
    this.#memory = memory;
    this.#turns = new OneAtATime((told) => this.#problemKeeping(told), newest, warn);
  }

  /** The count of logins up to the one a request goes out on, 0 for a request without one. */
  loginOf(credentials: readonly Pair[]): number {
    if (credentials.length === 0) return 0;
    const login = this.#memory.loginOf(credentials);
    if (login !== this.#latest) this.#logins++;
    this.#latest = login;
    return this.#logins;
  }

  /** Has what the answer tells kept, after the call that runs now and in place of what waited for it. */
  keep(login: number, answered: IncomingMessage): void {
    if (login === 0) return;
    void this.#turns.tell({ login, headers: pairsOf(answered.headers), status: answered.statusCode!, now: Date.now() });
  }

  /** Settles once all that was told is kept, which nothing may be told after, or after that many milliseconds. */
  async ended(milliseconds: number): Promise<void> {
    await this.#turns.stopped(milliseconds);
  }

  /** Has C keep it and answers what went wrong, null for nothing. */
  async #problemKeeping(told: Told): Promise<string | null> {
    const { file, names } = this.#place;
    const telling = Array.isArray(names) ? names.find((name) => String(name).toLowerCase() === TELLS_THE_LOGIN) : undefined;
    if (telling !== undefined) return refused(`the header ${telling} tells whose login it is`, "take it out of the setting");
    try {
      return (await this.#routing.keep_headers({ argument: { record_file: file, names, door: this.#door, ...told } })).unkept;
    } catch (error) {
      return problemOf(error);
    }
  }
}
