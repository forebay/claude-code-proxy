import { end } from "../ended.js";

interface SettingAnswer {
  readonly value: { readonly kind: number; readonly text: string | null };
}

interface Config {
  get(input: { readonly key: string }): Promise<SettingAnswer | symbol>;
}

interface Context {
  service(id: string): unknown;
  capability(id: string): unknown;
  provide(capability: unknown, implementation: object): void;
  readonly services: { get(service: unknown): unknown; register(service: unknown, object: object): unknown };
}

/**
 * A stream the test provider answers: its call's token, its events, how it ends, how long its last `next` waits or that
 * it waits until its token is cancelled, how long each earlier one does, and whether one runs.
 */
interface Stream {
  readonly token: bigint;
  readonly hangs: boolean;
  readonly eventMilliseconds: number;
  readonly events: object[];
  readonly failure: string | undefined;
  readonly hangMilliseconds: number;
  reading: boolean;
}

/** What the test reads of the provider through the service it registers, and `end`, after which the proxy finds it gone. */
interface Probe {
  end(): void;
  /** Has a provider whose setting `modelsHeld` is on answer the asks for its models it held back until then, and any later at once. */
  answer(): void;
  /** Has the provider answer in another mode from now on. */
  turn(mode: string): void;
  /** Has it offer these models alone from now on, any other gone. */
  offer(models: readonly string[]): void;
  released: number;
  releasedWhileReading: number;
  asks: number;
  /** When it was first asked for its models, from which its delay counts. */
  firstAskedAt?: number;
  cancelled: number;
  readonly handledTokens: bigint[];
  readonly cancelledTokens: bigint[];
  readonly handledMaxTokens: (bigint | number | null)[];
  /** The account each call was to be served on, null for one that left the pick to the provider. */
  readonly handledAccounts: (string | null)[];
  /** The models its accounts were asked for. */
  readonly listedFor: string[];
  readonly handledModels: string[];
  /** The conversation the last call carried, as JSON. */
  lastMessages?: string;
  /** The names of the client's headers each call was handed, in lower case. */
  readonly handledHeaders: string[][];
}

/** One of the provider's accounts, from its setting `accounts`: `a=rate-limited,b=stream`, each answering in its own mode. */
interface Account {
  readonly id: string;
  readonly mode: string;
}

function accountsIn(setting: string | undefined): Account[] {
  return (setting ?? "").split(",").filter(Boolean).map((one) => ({ id: one.split("=")[0]!, mode: one.split("=")[1]! }));
}

const TEXT = 1;
const RESPONSE = 1;
const FAILURE = 2;
const STREAM = 3;
const EVENT = 1;
const END = 2;
const STREAM_FAILED = 3;
const THROWN = 4;
const HANG_BOUND_MILLISECONDS = 10_000;

async function optionalText(config: Config, key: string): Promise<string | undefined> {
  const answer = await config.get({ key });
  return typeof answer === "symbol" || answer.value.kind !== TEXT || answer.value.text === null ? undefined : answer.value.text;
}

async function text(config: Config, key: string): Promise<string> {
  const value = await optionalText(config, key);
  if (value === undefined) throw new Error(`the test provider's setting ${key} holds no text`);
  return value;
}

function waited(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function streamed(model: string, text: string): object[] {
  return [
    { kind: 1, id: "msg_test", model, role: "assistant" },
    { kind: 2, index: 0, block_kind: 1 },
    { kind: 3, index: 0, text },
    { kind: 7, index: 0 },
    { kind: 8, stop_reason: "end_turn" },
    { kind: 9 },
  ];
}

/** An answer that thinks without a signature, as of a model that signs nothing. */
function thought(model: string, text: string): object[] {
  const [start, , , , ...end] = streamed(model, text);
  return [
    start!,
    { kind: 2, index: 0, block_kind: 5 },
    { kind: 4, index: 0, text: "let me see" },
    { kind: 7, index: 0 },
    { kind: 2, index: 1, block_kind: 1 },
    { kind: 3, index: 1, text },
    { kind: 7, index: 1 },
    ...end,
  ];
}

function stream(events: object[], failure: string | undefined, more: Partial<Stream> = {}): object {
  return { kind: STREAM, stream: { token: 0n, hangs: false, eventMilliseconds: 0, events, failure, hangMilliseconds: 0, reading: false, ...more } satisfies Stream };
}

/** Limited for a second at its first call, as by a limit per minute that is all but over. */
function brieflyLimited(calls: number, name: string, request: { model: string }, token: bigint): object {
  if (calls > 1) return handled("stream", name, request, token);
  return { kind: FAILURE, failure: { status: 429, headers: [{ name: "retry-after", value: "1" }], body: `{"limited":"${name}"}` } };
}

/**
 * An account whose limit of a moment is followed by a long one: the first call that names it meets that limit, and any later
 * is refused from the provider's own notes, which name no account.
 */
function limitedAgain(named: number, name: string): { readonly answer: object; readonly isNamed: boolean } {
  const headers = [{ name: "retry-after", value: named === 0 ? "1" : "20" }];
  return { answer: { kind: FAILURE, failure: { status: 429, headers, body: `{"limited":"${name}"}` } }, isNamed: named < 2 };
}

function handled(mode: string, name: string, request: { model: string }, token: bigint): object {
  if (mode === "plain") {
    return { kind: RESPONSE, response: { id: "msg_test", model: request.model, stop_reason: "end_turn", content: [{ kind: 1, text: `served by ${name}` }] } };
  }
  if (mode === "rate-limited") {
    const headers = [
      { name: "content-type", value: "application/json" },
      { name: "retry-after", value: "120" },
      { name: "x-upstream", value: name },
    ];
    return { kind: FAILURE, failure: { status: 429, headers, body: `{"limited":"${name}"}` } };
  }
  if (mode === "refuses-the-region") return { kind: FAILURE, failure: { status: 403, headers: [], body: '{"error":{"message":"not in your region"}}' } };
  if (/^\d{3}$/.test(mode)) return { kind: FAILURE, failure: { status: Number(mode), headers: [], body: `{"failed":"${name}"}` } };
  if (mode === "thinks") {
    const content = [{ kind: 5, text: "let me see" }, { kind: 1, text: `served by ${name}` }];
    return { kind: RESPONSE, response: { id: "msg_test", model: request.model, stop_reason: "end_turn", content } };
  }
  if (mode === "thinks-in-a-stream") return stream(thought(request.model, `streamed by ${name}`), undefined);
  if (mode === "stream") return stream(streamed(request.model, `streamed by ${name}`), undefined);
  if (mode === "unknown-block") return stream([{ kind: 2, index: 0, block_kind: 99 }], undefined);
  if (mode === "unknown-answer") return { ...stream([], undefined), kind: 99 };
  if (mode === "stream-fails-first") return stream([], `${name} broke before its first event`);
  if (mode === "hang") return stream(streamed(request.model, "first").slice(0, 3), undefined, { hangMilliseconds: 500 });
  if (mode === "hang-next") return stream(streamed(request.model, "first").slice(0, 3), undefined, { token, hangs: true });
  if (mode === "hang-first-next") return stream([], undefined, { token, hangs: true });
  if (mode === "endless") return stream(Array.from({ length: 1_000 }, () => ({ kind: 3, index: 0, text: "on" })), undefined, { token, eventMilliseconds: 20 });
  return stream(streamed(request.model, "partial").slice(0, 3), `${name} broke mid stream`);
}

/**
 * Waits until `cancel` names `token`, answering whether it did.
 * @implNote The wait is bounded, as a provider bounds its upstream wait, so a consumer that never cancels cannot hang
 * the host's stop.
 */
async function cancelledWhile(waiting: Map<bigint, () => void>, token: bigint): Promise<boolean> {
  const cancelled = await new Promise<boolean>((resolve) => {
    const bound = setTimeout(() => resolve(false), HANG_BOUND_MILLISECONDS);
    waiting.set(token, () => {
      clearTimeout(bound);
      resolve(true);
    });
  });
  waiting.delete(token);
  return cancelled;
}

/** What a mode such as late-503 answers with, once the test has turned the provider to another. */
async function lateMode(now: () => string): Promise<string> {
  const late = now();
  while (now() === late) await waited(5);
  return late.slice("late-".length);
}

async function hungUntilCancelled(waiting: Map<bigint, () => void>, token: bigint, name: string): Promise<object> {
  const cancelled = await cancelledWhile(waiting, token);
  return { kind: THROWN, message: cancelled ? `${name} was cancelled` : `${name} was never cancelled` };
}

/** @implNote A hanging stream's last `next` settles on its own after its wait, as a provider bounds its upstream wait. */
async function next(waiting: Map<bigint, () => void>, stream: Stream): Promise<object> {
  const event = stream.events.shift();
  if (event !== undefined) {
    if (stream.eventMilliseconds > 0) await waited(stream.eventMilliseconds);
    return { kind: EVENT, event };
  }
  stream.reading = true;
  if (stream.hangs) {
    const cancelled = await cancelledWhile(waiting, stream.token);
    stream.reading = false;
    return { kind: STREAM_FAILED, failure: cancelled ? "the stream was cancelled" : "the stream was never cancelled" };
  }
  await waited(stream.hangMilliseconds);
  stream.reading = false;
  return stream.failure === undefined ? { kind: END } : { kind: STREAM_FAILED, failure: stream.failure };
}

export default {
  async activate(context: Context): Promise<void> {
    const config = context.services.get(context.service("weivel.config")) as Config;
    let mode = await text(config, "mode");
    const name = await text(config, "name");
    const model = await text(config, "model");
    const modelsDelay = Number(await optionalText(config, "modelsDelay"));
    const emptyUntilAsk = Number(await optionalText(config, "emptyUntilAsk"));
    const activateDelay = Number(await optionalText(config, "activateDelay"));
    const firstAskDelay = Number(await optionalText(config, "firstAskDelay"));
    const firstAskModel = (await optionalText(config, "firstAskModel")) ?? model;
    const output = await optionalText(config, "output");
    const window = await optionalText(config, "context");
    const limits = { ...(window === undefined ? {} : { has_context: 1, context: Number(window) }), ...(output === undefined ? {} : { has_output: 1, output: Number(output) }) };
    const accounts = accountsIn(await optionalText(config, "accounts"));
    let offered: readonly string[] | undefined;
    let answer = (): void => undefined;
    const held = (await optionalText(config, "modelsHeld")) === "on" ? new Promise<void>((resolve) => (answer = resolve)) : undefined;
    const probe: Probe = { end: () => end(implementation), answer: () => answer(), turn: (now) => (mode = now), offer: (models) => (offered = models), released: 0, releasedWhileReading: 0, asks: 0, cancelled: 0, handledTokens: [], cancelledTokens: [], handledMaxTokens: [], handledAccounts: [], listedFor: [], handledModels: [], handledHeaders: [] };
    const waiting = new Map<bigint, () => void>();
    let asks = 0;
    context.services.register(context.service(`${await text(config, "plugin")}:probe`), probe);
    if (activateDelay > 0) await waited(activateDelay);
    const implementation = {
      async models() {
        asks += 1;
        probe.asks = asks;
        probe.firstAskedAt ??= Date.now();
        const first = asks === 1;
        if (mode === "models-refused") throw new Error(`${name}\u0000broke`);
        const delay = first && firstAskDelay > 0 ? firstAskDelay : modelsDelay;
        if (delay > 0) await waited(delay);
        await held;
        const id = first ? firstAskModel : model;
        const ids = offered ?? [id];
        const models = asks < emptyUntilAsk ? [] : ids.map((one) => ({ id: one, name: one, ...limits }));
        return { provider: name, models, has_ranking: 0, default_model: model, asked_headers: ["X-Asked", "cookie", "authorization"] };
      },
      async handle(input: { argument: { request: { model: string; has_max_tokens?: number; max_tokens?: bigint | number }; headers: readonly { name: string }[]; token: bigint; account?: string | null } }) {
        const { request, token, account, headers } = input.argument;
        probe.handledHeaders.push(headers.map((header) => header.name.toLowerCase()));
        probe.handledAccounts.push(account ?? null);
        probe.handledTokens.push(token);
        probe.handledModels.push(request.model);
        probe.lastMessages = JSON.stringify((request as { readonly messages?: unknown }).messages, (_key, member: unknown) => (typeof member === "bigint" ? Number(member) : member));
        probe.handledMaxTokens.push(request.has_max_tokens === 1 ? request.max_tokens ?? null : null);
        if (offered !== undefined && !offered.includes(request.model)) return handled("410", name, request, token);
        if (accounts.length > 0) {
          const asked = accounts.find(({ id }) => id === (account ?? accounts[0]!.id))!;
          if (asked.mode === "limited-again") {
            const { answer, isNamed } = limitedAgain(probe.handledAccounts.filter((one) => one === asked.id).length, name);
            return { ...answer, ...(isNamed ? { account: asked.id } : {}) };
          }
          const served = asked.mode === "briefly-limited" ? brieflyLimited(probe.handledTokens.length, `${name} on ${asked.id}`, request, token) : handled(asked.mode, `${name} on ${asked.id}`, request, token);
          return { ...served, account: asked.id };
        }
        if (mode.startsWith("late-")) return handled(await lateMode(() => mode), name, request, token);
        if (mode === "hang-handle") return hungUntilCancelled(waiting, token, name);
        if (mode === "limited-once") return handled(probe.handledTokens.length === 1 ? "rate-limited" : "stream", name, request, token);
        return handled(mode, name, request, token);
      },
      async accounts(input: { argument: { model: string } }) {
        probe.listedFor.push(input.argument.model);
        if (mode === "accounts-unreadable") throw new Error(`${name} cannot read its accounts`);
        return { accounts: accounts.map(({ id }) => ({ id, kind: null, available: 1, knows_available_at: 0, available_at: 0 })) };
      },
      next(input: { stream: Stream }) {
        return next(waiting, input.stream);
      },
      async cancel(input: { argument: { token: bigint } }) {
        const { token } = input.argument;
        probe.cancelled += 1;
        probe.cancelledTokens.push(token);
        waiting.get(token)?.();
      },
      cancel_next(input: { argument: { token: bigint } }) {
        return this.cancel(input);
      },
      release_stream(input: { stream: Stream }) {
        probe.released += 1;
        if (input.stream.reading) probe.releasedWhileReading += 1;
      },
    };
    context.provide(context.capability("forebay.connector"), implementation);
  },
};
