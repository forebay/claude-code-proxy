import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { LimitsRecord } from "../src/limits-record.js";
import { OwnMemory } from "../src/own-memory.js";
import type { Pair, Routing } from "../src/services.js";

interface Kept {
  readonly headers: readonly Pair[];
  readonly status: number;
  readonly login: number;
}

const USED = "x-share-used";
const RESET = "x-share-reset";

function answer(headers: Record<string, string>, statusCode = 200): IncomingMessage {
  return { headers, statusCode } as unknown as IncomingMessage;
}

function told({ headers }: Kept): Record<string, string> {
  return Object.fromEntries(headers.map(({ name, value }) => [name, value]));
}

/** A record whose calls into C each wait until `next` ends the running one, with what it answers or fails with. */
function recordOver(names: unknown = [USED, RESET]) {
  const calls: Kept[] = [];
  const ends: { resolve: (answered: { unkept: string | null }) => void; reject: (error: unknown) => void }[] = [];
  const warned: string[] = [];
  const keep_headers = ({ argument }: { argument: Kept }): Promise<{ unkept: string | null }> => {
    calls.push(argument);
    return new Promise((resolve, reject) => ends.push({ resolve, reject }));
  };
  const record = new LimitsRecord({ keep_headers } as unknown as Routing, { file: "limits.json", names }, new OwnMemory(), (message) => warned.push(message));
  const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const next = async (unkept: string | null = null): Promise<void> => {
    ends.shift()!.resolve({ unkept });
    await settled();
  };
  const failed = async (error: unknown): Promise<void> => {
    ends.shift()!.reject(error);
    await settled();
  };
  return { record, calls, warned, next, failed };
}

describe("the record of a login's limits", () => {
  it("is written by one call at a time, for which only the newest answer waits", async () => {
    const { record, calls, next } = recordOver();
    for (let used = 1; used <= 50; used++) record.keep(1, answer({ [USED]: String(used) }));
    expect(calls.map(told)).toEqual([{ [USED]: "1" }]);
    await next();
    expect(calls.map(told)).toEqual([{ [USED]: "1" }, { [USED]: "50" }]);
    await next();
    expect(calls).toHaveLength(2);
    record.keep(1, answer({ [USED]: "51" }));
    expect(calls).toHaveLength(3);
  });

  it("takes along what only a skipped answer of the same login carried", async () => {
    const { record, calls, next } = recordOver();
    record.keep(1, answer({ [USED]: "1" }));
    record.keep(1, answer({ [USED]: "2", [RESET]: "7" }));
    record.keep(1, answer({ [USED]: "3" }));
    record.keep(1, answer({}, 500));
    await next();
    expect(told(calls[1]!)).toEqual({ [USED]: "3", [RESET]: "7" });
  });

  it("takes nothing along from one login to another, and lets no late answer of an earlier one in", async () => {
    const { record, calls, next } = recordOver();
    record.keep(1, answer({ [USED]: "1" }));
    record.keep(1, answer({ [RESET]: "7" }));
    record.keep(2, answer({ [USED]: "2" }));
    record.keep(1, answer({ [USED]: "3", [RESET]: "8" }));
    await next();
    expect(calls[1]).toMatchObject({ login: 2, headers: [{ name: USED, value: "2" }] });
    await next();
    expect(calls).toHaveLength(2);
  });

  it("still learns that a login has no limits when a failed answer follows the good one that told so", async () => {
    const { record, calls, next } = recordOver();
    record.keep(1, answer({ [USED]: "1" }));
    record.keep(2, answer({}, 200));
    record.keep(2, answer({}, 529));
    await next();
    expect(calls[1]).toMatchObject({ login: 2, status: 200 });
  });

  it("ends once the newest answer is kept", async () => {
    const { record, calls, next } = recordOver();
    await record.ended(3000);
    record.keep(1, answer({ [USED]: "1" }));
    record.keep(1, answer({ [USED]: "2" }));
    let hasEnded = false;
    void record.ended(3000).then(() => (hasEnded = true));
    await next();
    expect(hasEnded).toBe(false);
    await next();
    expect(hasEnded).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("ends after the time it is given when a call does not, and starts none for what still waits", async () => {
    const { record, calls, next } = recordOver();
    record.keep(1, answer({ [USED]: "1" }));
    record.keep(1, answer({ [USED]: "2" }));
    await record.ended(20);
    await next();
    expect(calls).toHaveLength(1);
  });

  it("goes on after a call that failed, and says what failed once", async () => {
    const { record, calls, warned, failed } = recordOver();
    for (const used of ["1", "2"]) {
      record.keep(1, answer({ [USED]: used }));
      await failed(new Error("out of memory"));
    }
    expect(calls).toHaveLength(2);
    expect(warned).toEqual(["out of memory"]);
  });

  it("names the setting and the header that C refuses", async () => {
    const { record, warned, failed } = recordOver();
    record.keep(1, answer({ [USED]: "1" }));
    await failed(Object.assign(new Error("keep_headers answered malformed."), { detail: "the header x-api-key carries a credential", fix: "take it out of names" }));
    expect(warned).toEqual(["the setting limitHeaders is refused, so no limit of your login is kept: the header x-api-key carries a credential; fix: take it out of names"]);
  });

  it("refuses a header that tells whose login it is", async () => {
    const { record, calls, warned } = recordOver([USED, "Anthropic-Organization-Id"]);
    record.keep(1, answer({ [USED]: "1", "anthropic-organization-id": "org" }));
    record.keep(1, answer({ [USED]: "2" }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toEqual([]);
    expect(warned).toEqual(["the setting limitHeaders is refused, so no limit of your login is kept: the header Anthropic-Organization-Id tells whose login it is; fix: take it out of the setting"]);
  });
});
