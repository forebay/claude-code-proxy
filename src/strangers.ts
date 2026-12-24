/**
 * The requests that came without the session's address, which another program of this computer sent. They are counted and
 * said once, so nobody can fill the log, and nothing of what they asked for is kept.
 */
export class Strangers {
  readonly #warn: (message: string) => void;
  readonly #told = new Set<string | undefined>();
  #count = 0;
  #notice = "";

  constructor(warn: (message: string) => void) {
    this.#warn = warn;
  }

  /** Counts one, `notice` being what a window may be told of it. */
  refused(notice: string): void {
    this.#count += 1;
    this.#notice = notice;
    if (this.#count === 1) this.#warn("a program asked the proxy without this session's address and was refused; any more are only counted");
  }

  /** What to tell in a window that was told nothing of it yet, undefined for nothing. */
  noticeFor(window: string | undefined): string | undefined {
    return this.#count === 0 || this.#told.has(window) ? undefined : this.#notice;
  }

  toldIn(window: string | undefined): void {
    this.#told.add(window);
  }

  /** Logs how many there were, once the proxy stops. */
  summed(): void {
    if (this.#count > 1) this.#warn(`${this.#count} requests without this session's address were refused`);
  }
}
