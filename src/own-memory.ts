import { createHmac, randomBytes } from "node:crypto";
import type { Pair } from "./services.js";

interface Refusal {
  readonly login: string;
  readonly at: number;
}

/**
 * What the proxy remembers of the application's own service from one request to the next: until when each login is limited
 * for a model, and which login it refused last.
 *
 * @implNote A login is told from another by a digest under a key drawn as this starts, which is worth nothing to who
 * reads it: the login itself is kept nowhere.
 */
export class OwnMemory {
  readonly #key = randomBytes(32);
  readonly #rests = new Map<string, number>();
  #refusal: Refusal | undefined;
  #isRefusalTold = false;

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

  /** The last refusal since the service last took a login. */
  get refusal(): Refusal | undefined {
    return this.#refusal;
  }

  refuse(login: string): void {
    if (this.#refusal?.login !== login) this.#isRefusalTold = false;
    this.#refusal = { login, at: Date.now() };
  }

  accept(): void {
    this.#refusal = undefined;
    this.#isRefusalTold = false;
  }

  /** Whether the refusal is to be told now, which it is once. */
  tellsRefusal(): boolean {
    const tells = !this.#isRefusalTold;
    this.#isRefusalTold = true;
    return tells;
  }
}
