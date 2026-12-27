import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { messageOf } from "./error-message.js";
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
function newest(waiting: Told | undefined, told: Told): Told {
  if (waiting === undefined || waiting.login < told.login) return told;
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
  readonly #warn: (message: string) => void;
  #latest: string | undefined;
  #logins = 0;
  #warned: string | undefined;
  #waiting: Told | undefined;
  #running: Promise<void> | undefined;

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

  /**
   * Has what the answer tells kept, after the call that runs now and in place of what waited for it.
   * @implNote Nobody waits for it, since it waits for the disk. One call at a time, since each takes one of the few workers that
   * every request needs too, for as long as another program holds the file.
   */
  keep(login: number, answered: IncomingMessage): void {
    if (login === 0) return;
    this.#waiting = newest(this.#waiting, { login, headers: pairsOf(answered.headers), status: answered.statusCode!, now: Date.now() });
    this.#running ??= this.#keptInTurn();
  }

  /** Waits until all that was told is kept, which nothing may be told after: a call that still runs keeps its library loaded. */
  async ended(): Promise<void> {
    await this.#running;
  }

  async #keptInTurn(): Promise<void> {
    while (this.#waiting !== undefined) {
      const told = this.#waiting;
      this.#waiting = undefined;
      this.#noted(await this.#problemKeeping(told));
    }
    this.#running = undefined;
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

  /** Tells the log what went wrong, once until something else does or it went well. */
  #noted(wrong: string | null): void {
    if (wrong !== null && wrong !== this.#warned) this.#warn(wrong);
    this.#warned = wrong ?? undefined;
  }
}
