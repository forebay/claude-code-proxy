import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { StepAnswer } from "../src/services.js";
import { walk, type Request, type Walker } from "../src/walk.js";

const UNKNOWN = 99;

/** A walker whose routing answers `kind` whatever it is told. */
function walkerFor(kind: number, released: string[]): Walker {
  const step = { FOREBAY_STEP_DONE: 0, FOREBAY_STEP_REPLY: 1 };
  const answer = { kind, log: [], notices: [], walk: { release: () => released.push("walk") } } as unknown as StepAnswer;
  return {
    routing: { step: async () => answer },
    anthropic: {},
    enums: { routing: { forebay_step_kind: step, forebay_notice_kind: {} } },
    settings: {},
    catalog: { follow: async () => undefined, standing: async () => ({ names: [] }), current: async () => ({ names: [] }) },
    servedRecord: { read: async () => undefined, keep: () => undefined },
    writeLog: () => undefined,
    ownService: { argumentFor: () => undefined, release: () => undefined },
  } as unknown as Walker;
}

describe("a walk", () => {
  const request: Request = { headers: [], model: "m", passThrough: false, operation: 0 };

  it("fails with what the user can do at a step it does not know, rather than to end without an answer", async () => {
    const released: string[] = [];
    await expect(walk(walkerFor(UNKNOWN, released), request, {} as ServerResponse, new AbortController().signal)).rejects.toThrow("routing asked for step 99, which this proxy does not know: update the plugins, then send the prompt again");
    expect(released).toEqual(["walk"]);
  });

  it("ends at the step that says it is done", async () => {
    await expect(walk(walkerFor(0, []), request, {} as ServerResponse, new AbortController().signal)).resolves.toBeUndefined();
  });
});
