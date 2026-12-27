import { Answerers } from "./answerers.js";
import { createHmac, randomBytes } from "node:crypto";
import type { Pair } from "./services.js";

/** A login the service refused, and the window that last asked with it, for a request that names one. */
interface Refused {
  readonly window: string | undefined;
  readonly at: number;
}

export interface Refusal {
  readonly at: number;
  /** Whether it was the login asked about, and not one the same window had before it. */
  readonly isOfLogin: boolean;
}

function tellsOnce(told: Map<string, Set<string | undefined>>, what: string, window: string | undefined): boolean {
  const windows = told.get(what) ?? new Set();
  const tells = !windows.has(window);
  told.set(what, windows.add(window));
  return tells;
}

/**
 * What the proxy remembers of the application's own service from one request to the next: until when each login is limited
 * for a model, which logins it refused, and what a window was told of a refused login or key.
 *
 * @implNote A login is told from another by a digest under a key drawn as this starts, which is worth nothing to who
 * reads it: the login itself is kept nowhere.
 */
export class OwnMemory {
  readonly #key = randomBytes(32);
  readonly #rests = new Map<string, number>();
  readonly #refused = new Map<string, Refused>();
  /** The windows each refused login was told of in. */
  readonly #told = new Map<string, Set<string | undefined>>();
  /** The windows told that the key a provider needs for a model is refused. */
  readonly #toldOfKey = new Map<string, Set<string | undefined>>();

  /** The windows told that they were opened without the login the user chose. */
  readonly #toldOfNoLogin = new Set<string | undefined>();

  readonly answerers = new Answerers();

  /** What the login in `credentials` is told apart by. */
  loginOf(credentials: readonly Pair[]): string {
    const written = credentials.map(({ name, value }) => [name.toLowerCase(), value]).sort(([left], [right]) => (left! < right! ? -1 : 1));
    return createHmac("sha256", this.#key).update(JSON.stringify(written)).digest("base64");
  }

  rests(login: string, model: string): number | undefined {
    return this.#rests.get(JSON.stringify([login, model]));
  }

  rest(login: string, model: string, until: number): void {
    const now = Date.now();
    for (const [key, over] of this.#rests) if (over <= now) this.#rests.delete(key);
    this.#rests.set(JSON.stringify([login, model]), until);
  }

  /**
   * The refusal that counts for the login: its own, else the last one of its window.
   * @implNote A window that renews its login comes back with another one, which would be refused as if for the first time.
   */
  refusalOf(login: string, window: string | undefined): Refusal | undefined {
    const own = this.#refused.get(login);
    if (own !== undefined) return { at: own.at, isOfLogin: true };
    const earlier = this.#loginsOf(window).map((other) => this.#refused.get(other)!.at);
    return earlier.length === 0 ? undefined : { at: Math.max(...earlier), isOfLogin: false };
  }

  refuse(login: string, window: string | undefined): void {
    this.#refused.set(login, { window, at: Date.now() });
  }

  /** Forgets the refusals of the login the service took, and of those its window had before. */
  accept(login: string, window: string | undefined): void {
    for (const taken of [login, ...this.#loginsOf(window)]) {
      this.#refused.delete(taken);
      this.#told.delete(taken);
    }
  }

  /** Whether the login's refusal is to be told in this window now, which it is once in each. */
  tellsRefusal(login: string, window: string | undefined): boolean {
    return tellsOnce(this.#told, login, window);
  }

  /** Whether this window is to be told now that the key is refused, which it is once until the key is taken. */
  tellsKeyRefusal(key: string, window: string | undefined): boolean {
    return tellsOnce(this.#toldOfKey, key, window);
  }

  /** Whether this window is to be told now that it cannot use the login, which it is once. */
  tellsMissingLogin(window: string | undefined): boolean {
    const tells = !this.#toldOfNoLogin.has(window);
    this.#toldOfNoLogin.add(window);
    return tells;
  }

  keyTaken(key: string): void {
    this.#toldOfKey.delete(key);
  }

  /** The refused logins of a window, none for a request that names no window. */
  #loginsOf(window: string | undefined): string[] {
    return window === undefined ? [] : [...this.#refused].filter(([, refused]) => refused.window === window).map(([login]) => login);
  }
}
