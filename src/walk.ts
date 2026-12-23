import type { ServerResponse } from "node:http";
import type { Catalog, Snapshot } from "./catalog.js";
import { messageOf } from "./error-message.js";
import type { OwnService } from "./own-service.js";
import { Relay } from "./relay.js";
import type { Anthropic, CatalogModel, Enums, Handle, LogLine, Pair, Provider, ProviderHandleAnswer, Report, Routing, SessionPlan, StepAnswer, StepArgument } from "./services.js";
import type { ProxySettings } from "./settings.js";
import type { Strangers } from "./strangers.js";
import { ToldFirst } from "./told-first.js";
import { writeBody } from "./wire.js";
import { zoneAt } from "./zone.js";

export interface Walker {
  readonly routing: Routing;
  readonly anthropic: Anthropic;
  readonly enums: Enums;
  readonly settings: ProxySettings;
  readonly catalog: Catalog;
  /** The provider that last answered each model asked for, which C reads to tell when it changes. */
  readonly servedBy: Map<string, string>;
  /** The providers the session was to run, as they stand at the call. */
  readonly sessionPlan: () => Promise<SessionPlan>;
  /** The plugins the user switched off by now, to whose providers no request is sent. */
  readonly switchedOff: () => Promise<ReadonlySet<string>>;
  /** The id of the plugin that provides one, undefined once it does no more. */
  readonly pluginOf: (provider: Provider) => string | undefined;
  /** The settings record with the model map as the user has it now. */
  readonly modelMap: () => Promise<unknown>;
  readonly strangers: Strangers;
  readonly writeLog: (lines: readonly LogLine[]) => void;
  readonly passThrough: () => Promise<void>;
  readonly ownService: OwnService;
  readonly estimateTokens: () => Promise<void>;
}

export interface Request {
  readonly ir?: Record<string, unknown>;
  readonly headers: readonly Pair[];
  readonly model: string | null;
  /** Whether it goes upstream whatever the session holds, as only a request that carries no prompt may. */
  readonly passThrough: boolean;
  /** A forebay_operation. */
  readonly operation: number;
  /** The proxy's own answer over the catalog as it stands now, for a request it answers itself. */
  readonly answerHere?: (snapshot: Snapshot) => Promise<void>;
}

/** What the user is to read before the answer that begins, `isDue` telling whether that one is where they are told. */
interface Told {
  readonly text: string;
  readonly isDue: () => boolean;
}

interface Exchange {
  readonly walker: Walker;
  readonly request: Request;
  readonly response: ServerResponse;
  readonly relay: Relay;
  readonly signal: AbortSignal;
  snapshot: Snapshot;
  refreshed: boolean;
  session?: SessionPlan;
  failureBody?: string;
  /** What the user is to read before the answer, unless another answer began with it by then. */
  told?: Told;
}

function argumentOf(exchange: Exchange, walk?: Handle, report?: Report): StepArgument {
  const { settings, servedBy } = exchange.walker;
  const before = servedBy.get(exchange.request.model ?? "");
  return {
    providers: exchange.snapshot.names,
    profile: settings.profile,
    slots: exchange.snapshot.slots,
    catalog: exchange.snapshot.catalog,
    model: exchange.request.model,
    pass_through: exchange.request.passThrough ? 1 : 0,
    operation: exchange.request.operation,
    refreshed: exchange.refreshed ? 1 : 0,
    interface_command: settings.interfaceCommand,
    own_service: exchange.walker.ownService.argumentFor(exchange.request.model),
    ...(before === undefined ? {} : { served_by: before }),
    ...(exchange.session === undefined ? {} : { session: exchange.session }),
    ...(walk === undefined ? {} : { walk }),
    ...(report === undefined ? {} : { report }),
  };
}

/**
 * Whether Claude Code renews its login when this request is refused.
 * @implNote It does for what it streams, and not for the probe of the limits a window sends first, which it does not.
 */
function mayRenew({ ir }: Request): boolean {
  return ir?.stream === 1;
}

/** What tells a provider's model apart from the same one at another provider. */
function targetOf({ provider, model }: StepAnswer): string {
  return JSON.stringify([provider, model]);
}

/**
 * What the user is told of a refused login, or of the refused key for what the step before `called`, only in a window, where nothing else tells
 * of it: a program that reads the answer has the log alone.
 */
function refusalToTell({ walker }: Exchange, { notices }: StepAnswer, called: StepAnswer | undefined): Told | undefined {
  const kinds = walker.enums.routing.forebay_notice_kind;
  const isDue = new Map([
    [kinds.FOREBAY_NOTICE_LOGIN_REFUSED, () => walker.ownService.tellsRefusal()],
    [kinds.FOREBAY_NOTICE_KEY_REFUSED, () => walker.ownService.tellsKeyRefusal(targetOf(called!))],
  ]);
  const refusal = notices.find(({ kind }) => isDue.has(kind));
  return refusal !== undefined && walker.ownService.isReadInWindow() ? { text: `${refusal.text}\n\n`, isDue: isDue.get(refusal.kind)! } : undefined;
}

async function stepped(exchange: Exchange, previous?: StepAnswer, report?: Report): Promise<StepAnswer> {
  const answer = await exchange.walker.routing.step({ argument: argumentOf(exchange, previous?.walk, report) });
  exchange.walker.writeLog(answer.log);
  if (answer.has_rest_until === 1) exchange.walker.ownService.rested(exchange.request.model, answer.rest_until!);
  if (answer.is_login_refused === 1 && mayRenew(exchange.request)) exchange.walker.ownService.refused();
  exchange.told ??= refusalToTell(exchange, answer, previous);
  return answer;
}

/** Notes which provider answered the model asked for, once one did. */
function noteServed(exchange: Exchange, answer: StepAnswer, report: Report): void {
  const { FOREBAY_REPORT_RESPONSE, FOREBAY_REPORT_STREAMED } = exchange.walker.enums.routing.forebay_report_kind;
  if (typeof answer.provider !== "string") return;
  if (report.kind !== FOREBAY_REPORT_RESPONSE && report.kind !== FOREBAY_REPORT_STREAMED) return;
  exchange.walker.servedBy.set(exchange.request.model ?? "", answer.provider);
  exchange.walker.ownService.keyTaken(targetOf(answer));
}

function drawnToken(): bigint {
  return crypto.getRandomValues(new BigUint64Array(1))[0]!;
}

/** Asks the provider to end the call `token` names; a cancel that fails leaves this consumer nothing more to end. */
function cancelCall(provider: Provider, token: bigint): void {
  Promise.resolve()
    .then(() => provider.cancel({ argument: { token } }))
    .catch(() => undefined);
}

function lower(request: Record<string, unknown>, most: bigint): void {
  if (BigInt(request.max_tokens as bigint | number) > most) request.max_tokens = most;
  const thinking = request.thinking as { has_budget_tokens?: number; budget_tokens?: bigint | number } | null | undefined;
  if (thinking?.has_budget_tokens === 1 && BigInt(thinking.budget_tokens!) >= BigInt(request.max_tokens as bigint | number)) {
    request.thinking = { ...thinking, budget_tokens: BigInt(request.max_tokens as bigint | number) / 2n };
  }
}

/**
 * The request the provider is handed: the model the step chose and, when the client named no maximum, the model's
 * output limit the step answered, since a format such as Anthropic's requires one. A maximum the client named for a model
 * of its own is lowered to what the step answers as the most, and a thinking budget to half of that.
 */
function requestFor(exchange: Exchange, answer: StepAnswer): Record<string, unknown> {
  const request: Record<string, unknown> = { ...exchange.request.ir, model: answer.model! };
  if (request.has_max_tokens !== 1 && answer.has_output === 1 && answer.output !== undefined) {
    request.has_max_tokens = 1;
    request.max_tokens = answer.output;
  }
  if (answer.has_most_output === 1 && answer.most_output !== undefined) lower(request, answer.most_output);
  return request;
}

/**
 * Performs `call` under a token of its own, which `provider` is asked to cancel if the client goes before `call`
 * settled, its stream released by then: a `next` that waits for the provider ends only so.
 */
async function underToken<Answer>(exchange: Exchange, provider: Provider, call: (token: bigint) => Promise<Answer>): Promise<Answer> {
  const token = drawnToken();
  const cancel = (): void => cancelCall(provider, token);
  exchange.signal.addEventListener("abort", cancel, { once: true });
  try {
    return await call(token);
  } finally {
    exchange.signal.removeEventListener("abort", cancel);
  }
}

async function handled(exchange: Exchange, provider: Provider, request: Record<string, unknown>, token: bigint): Promise<ProviderHandleAnswer> {
  try {
    return await provider.handle({ argument: { request, headers: exchange.request.headers, token } });
  } catch (error) {
    return { kind: exchange.walker.enums.provider.forebay_provider_handle_kind.FOREBAY_PROVIDER_HANDLE_THROWN, message: messageOf(error) };
  }
}

function failureReport(failure: NonNullable<ProviderHandleAnswer["failure"]>, enums: Enums): Report {
  const { status, headers, has_retry_after, retry_after_milliseconds, body } = failure;
  const given = Object.entries({ headers, has_retry_after, retry_after_milliseconds, message: body ?? undefined }).filter(([, value]) => value !== undefined);
  return { kind: enums.routing.forebay_report_kind.FOREBAY_REPORT_FAILURE, status, now: Date.now(), ...Object.fromEntries(given) };
}

/**
 * Calls the provider step named, unless the user switched it off since the request came.
 * @implNote A request may have waited for a round or for another target's answer until here.
 */
async function calledWhileOn(exchange: Exchange, answer: StepAnswer): Promise<Report | undefined> {
  const switchedOff = await exchange.walker.switchedOff();
  const plugin = exchange.walker.pluginOf(exchange.snapshot.byName.get(answer.provider!)!);
  if (plugin !== undefined && !switchedOff.has(plugin)) return called(exchange, answer);
  return { kind: exchange.walker.enums.routing.forebay_report_kind.FOREBAY_REPORT_THROWN, message: `${answer.provider} ${plugin === undefined ? "is not there any more" : "was switched off"}` };
}

/**
 * Calls the provider step named, one of the providers this walk handed `step`, and answers the report of how it went,
 * or undefined once the client went away.
 */
function called(exchange: Exchange, answer: StepAnswer): Promise<Report | undefined> {
  const provider = exchange.snapshot.byName.get(answer.provider!)!;
  return underToken(exchange, provider, async (token) => answered(exchange, provider, await handled(exchange, provider, requestFor(exchange, answer), token)));
}

/** What a provider answers for a model it listed and no longer offers. */
const GONE = 410;

/** The whole answer with the text before its first block. */
function toldIn(response: unknown, text: string, enums: Enums): unknown {
  const given = response as { readonly content?: readonly unknown[] };
  return { ...given, content: [ToldFirst.block(text, enums.anthropic), ...(given.content ?? [])] };
}

/** What the user is told of a program that was turned away, when nothing of their own logins and keys is to be told. */
function strangerToTell({ strangers, ownService }: Walker): Told | undefined {
  const notice = strangers.noticeFor(ownService.window);
  if (notice === undefined || !ownService.isReadInWindow()) return undefined;
  const isDue = (): boolean => {
    strangers.toldIn(ownService.window);
    return true;
  };
  return { text: `${notice}\n\n`, isDue };
}

function toldFirst({ walker, ...exchange }: Exchange): ToldFirst | undefined {
  const told = exchange.told ?? strangerToTell(walker);
  return told === undefined ? undefined : new ToldFirst(told.text, told.isDue, walker.enums.anthropic);
}

/** Hands the client what the provider served, a stream to its end and released. */
async function answered(exchange: Exchange, provider: Provider, served: ProviderHandleAnswer): Promise<Report | undefined> {
  const { enums } = exchange.walker;
  if (served.kind === enums.provider.forebay_provider_handle_kind.FOREBAY_PROVIDER_HANDLE_RESPONSE) {
    const told = exchange.told ?? strangerToTell(exchange.walker);
    const response = told?.isDue() ? toldIn(served.response, told.text, enums) : served.response;
    const body = await exchange.walker.anthropic.encode_response({ argument: { response, shares_conversation: 1 } });
    writeBody(exchange.response, body.status, body.headers, body.bytes);
    return { kind: enums.routing.forebay_report_kind.FOREBAY_REPORT_RESPONSE };
  }
  if (served.kind === enums.provider.forebay_provider_handle_kind.FOREBAY_PROVIDER_HANDLE_FAILURE) {
    exchange.failureBody = served.failure!.body ?? "";
    if (served.failure!.status === GONE) await exchange.walker.catalog.modelGone();
    return failureReport(served.failure!, enums);
  }
  if (served.kind === enums.provider.forebay_provider_handle_kind.FOREBAY_PROVIDER_HANDLE_STREAM) {
    return exchange.relay.relayed(provider, served.stream, toldFirst(exchange));
  }
  return { kind: enums.routing.forebay_report_kind.FOREBAY_REPORT_THROWN, message: served.message ?? null };
}

async function rateLimited(exchange: Exchange, answer: StepAnswer): Promise<void> {
  const now = Date.now();
  const reset = answer.has_reset_at === 1 ? answer.reset_at : now;
  const argument = { upstream_headers: answer.headers, has_reset_at: answer.has_reset_at, reset_at: answer.reset_at, now, ...zoneAt(reset) };
  const reply = await exchange.walker.anthropic.rate_limit_reply({ argument });
  writeBody(exchange.response, reply.status, reply.headers, reply.body);
}

const SERVICE_UNAVAILABLE = 503;

/**
 * Whether C answered a 503 that the same request may end, which it says by leaving out the header against it.
 * @implNote Its connection is closed, since a provider that is late joins only while nobody is connected to the proxy, which
 * repeats over one connection would never leave.
 */
function mayEndItself({ status, headers }: StepAnswer): boolean {
  return status === SERVICE_UNAVAILABLE && !headers.some(({ name }) => name === "x-should-retry");
}

async function replied(exchange: Exchange, answer: StepAnswer): Promise<void> {
  const { response } = exchange;
  if (answer.reply_kind === exchange.walker.enums.routing.forebay_reply_kind.FOREBAY_REPLY_RATE_LIMITED) return rateLimited(exchange, answer);
  if (answer.reply_kind === exchange.walker.enums.routing.forebay_reply_kind.FOREBAY_REPLY_PROVIDER_FAILURE) {
    writeBody(response, answer.status, answer.headers, exchange.failureBody!);
    return;
  }
  if (mayEndItself(answer)) response.setHeader("connection", "close");
  const body = await exchange.walker.anthropic.error_envelope({ argument: { reply_kind: answer.reply_kind, message: answer.message! } });
  writeBody(response, answer.status, [...body.headers, ...answer.headers], body.bytes);
}

/** Performs one step; answers the report it owes `step`, or undefined when the walk ends here. */
async function performed(exchange: Exchange, answer: StepAnswer): Promise<Report | undefined> {
  const step = exchange.walker.enums.routing.forebay_step_kind;
  if (answer.closes_connection === 1) exchange.response.setHeader("connection", "close");
  switch (answer.kind) {
    case step.FOREBAY_STEP_PASS_THROUGH:
      await exchange.walker.passThrough();
      return undefined;
    case step.FOREBAY_STEP_ESTIMATE_TOKENS:
      await exchange.walker.estimateTokens();
      return undefined;
    case step.FOREBAY_STEP_ANSWER_HERE:
      await exchange.request.answerHere!(exchange.snapshot);
      return undefined;
    case step.FOREBAY_STEP_CALL_PROVIDER:
      return calledWhileOn(exchange, answer);
    case step.FOREBAY_STEP_CALL_OWN_SERVICE:
      return exchange.walker.ownService.asked();
    case step.FOREBAY_STEP_ANSWER_OWN_SERVICE:
      await exchange.walker.ownService.answer();
      return undefined;
    case step.FOREBAY_STEP_REPLY:
      await replied(exchange, answer);
      return undefined;
    case step.FOREBAY_STEP_END_STREAM:
      await exchange.relay.endWithError(answer.error_type, answer.message);
      return undefined;
    default:
      return undefined;
  }
}

/** What the first step reads: a listing waits for the round it lists, any other for one only when C says so. */
async function firstSnapshot(walker: Walker, request: Request): Promise<Snapshot> {
  const [switchedOff, settings] = await Promise.all([walker.switchedOff(), walker.modelMap()]);
  walker.catalog.withhold(switchedOff);
  walker.catalog.follow(settings);
  return request.answerHere === undefined ? walker.catalog.standing() : walker.catalog.current();
}

/**
 * Walks one request along the chain C answers, step by step, until C says it is done: every branch is C's, and this
 * holds only the calls, the I/O and their order.
 */
export async function walk(walker: Walker, request: Request, response: ServerResponse, signal: AbortSignal): Promise<void> {
  const exchange: Exchange = { walker, request, response, relay: new Relay(walker.anthropic, walker.enums, response, signal), signal, snapshot: await firstSnapshot(walker, request), refreshed: false };
  let answer = await stepped(exchange);
  try {
    while (answer.kind !== walker.enums.routing.forebay_step_kind.FOREBAY_STEP_DONE && !signal.aborted) {
      if (answer.kind === walker.enums.routing.forebay_step_kind.FOREBAY_STEP_REFRESH_MODELS) {
        exchange.snapshot = await walker.catalog.refreshed();
        exchange.refreshed = true;
        answer.walk?.release();
        answer = await stepped(exchange);
        continue;
      }
      if (answer.kind === walker.enums.routing.forebay_step_kind.FOREBAY_STEP_ASK_SESSION) {
        exchange.session = await walker.sessionPlan();
        answer.walk?.release();
        answer = await stepped(exchange);
        continue;
      }
      const report = await performed(exchange, answer);
      if (report === undefined || answer.walk === undefined) break;
      noteServed(exchange, answer, report);
      const previous = answer;
      answer = await stepped(exchange, previous, report);
      previous.walk?.release();
    }
  } finally {
    answer.walk?.release();
    exchange.relay.release();
    walker.ownService.release();
  }
}
