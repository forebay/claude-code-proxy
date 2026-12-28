import type { ServerResponse } from "node:http";
import { AnswererTold } from "./answerers.js";
import type { Catalog, Snapshot } from "./catalog.js";
import { messageOf, UNKNOWN_ANSWER } from "./error-message.js";
import type { OwnService } from "./own-service.js";
import { Relay, released } from "./relay.js";
import type { Anthropic, CatalogModel, Enums, Handle, LogLine, Pair, Connector, ConnectorHandleAnswer, Report, Routing, SessionPlan, StepAnswer, StepArgument } from "./services.js";
import type { ServedRecord } from "./served-record.js";
import type { ProxySettings } from "./settings.js";
import type { Strangers } from "./strangers.js";
import { dueOf, ToldFirst, type Told } from "./told-first.js";
import { writeBody } from "./wire.js";
import { zoneAt } from "./zone.js";

export interface Walker {
  readonly routing: Routing;
  readonly anthropic: Anthropic;
  readonly enums: Enums;
  readonly settings: ProxySettings;
  readonly catalog: Catalog;
  /** Which provider last answered each model asked for, across the proxy's restarts. */
  readonly servedRecord: ServedRecord;
  /** The providers the session was to run, as they stand at the call. */
  readonly sessionPlan: () => Promise<SessionPlan>;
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

interface Exchange {
  readonly walker: Walker;
  readonly request: Request;
  readonly response: ServerResponse;
  readonly relay: Relay;
  readonly signal: AbortSignal;
  snapshot: Snapshot;
  refreshed: boolean;
  /** Whether the record of who served a model was waited for, read or not. */
  hasAwaitedServers: boolean;
  session?: SessionPlan;
  failureBody?: string;
  /** What the user is to read before the answer, by the kind of its notice, unless another answer began with it by then. */
  readonly told: Map<number | string, Told>;
  readonly answererTold: AnswererTold;
  /** The account whose failure was reported last, which a notice of a refused key is about. */
  failedAccount?: string | undefined;
}

/** With what the user picks another model in Claude Code, which keeps the pick for new windows too. */
const PICK_MODEL = "/model";

function argumentOf(exchange: Exchange, walk?: Handle, report?: Report): StepArgument {
  const { settings, servedRecord } = exchange.walker;
  const { servers } = servedRecord;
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
    pick_model: PICK_MODEL,
    takes_model_id: 1,
    ...(servers === undefined ? {} : { servers, servers_awaited: exchange.hasAwaitedServers ? 1 : 0 }),
    ...(exchange.session === undefined ? {} : { session: exchange.session }),
    ...(walk === undefined ? {} : { walk }),
    ...(report === undefined ? {} : { report: { now: Date.now(), ...report } }),
  };
}

/**
 * Whether Claude Code renews its login when this request is refused.
 * @implNote It does for what it streams, and not for the probe of the limits a window sends first, which it does not.
 */
function mayRenew({ ir }: Request): boolean {
  return ir?.stream === 1;
}

/** What tells the key a provider's model was asked with apart from any other. */
function keyOf({ provider, model }: StepAnswer, account: string | undefined): string {
  return JSON.stringify([provider, model, account ?? null]);
}

/**
 * Notes what the user is told of a refused login, of the refused key for what the step before `called`, or of a window opened
 * without the login, only in a window, where nothing else tells of it: a program that reads the answer has the log alone.
 */
function noteToTell({ walker, told, failedAccount }: Exchange, { notices }: StepAnswer, called: StepAnswer | undefined): void {
  const kinds = walker.enums.routing.forebay_notice_kind;
  const refusedKey = keyOf(called ?? {} as StepAnswer, failedAccount);
  const isDue = new Map([
    [kinds.FOREBAY_NOTICE_LOGIN_REFUSED, () => walker.ownService.tellsRefusal()],
    [kinds.FOREBAY_NOTICE_KEY_REFUSED, () => walker.ownService.tellsKeyRefusal(refusedKey)],
    [kinds.FOREBAY_NOTICE_LOGIN_MISSING, () => walker.ownService.tellsMissingLogin()],
  ]);
  for (const { kind, text } of notices) {
    if (isDue.has(kind) && walker.ownService.isReadInWindow()) told.set(kind === kinds.FOREBAY_NOTICE_KEY_REFUSED ? refusedKey : kind, { text: `${text}\n\n`, isDue: isDue.get(kind)! });
  }
}

async function stepped(exchange: Exchange, previous?: StepAnswer, report?: Report): Promise<StepAnswer> {
  const answer = await exchange.walker.routing.step({ argument: argumentOf(exchange, previous?.walk, report) });
  exchange.walker.writeLog(answer.log);
  if (answer.has_rest_until === 1) exchange.walker.ownService.rested(exchange.request.model, answer.rest_until!);
  if (answer.is_login_refused === 1 && mayRenew(exchange.request)) exchange.walker.ownService.refused();
  if (report !== undefined && report.accounts === undefined) exchange.failedAccount = report.account;
  noteToTell(exchange, answer, previous);
  await exchange.answererTold.stepped(answer);
  return answer;
}

/** Has a window hear of the key again once it was taken. */
function noteKeyTaken(exchange: Exchange, answer: StepAnswer, report: Report): void {
  const { FOREBAY_REPORT_RESPONSE, FOREBAY_REPORT_STREAMED } = exchange.walker.enums.routing.forebay_report_kind;
  if (typeof answer.provider !== "string") return;
  if (report.kind !== FOREBAY_REPORT_RESPONSE && report.kind !== FOREBAY_REPORT_STREAMED) return;
  exchange.walker.ownService.keyTaken(keyOf(answer, report.account));
}

function drawnToken(): bigint {
  return crypto.getRandomValues(new BigUint64Array(1))[0]!;
}

/** Asks the provider to end the call `token` names; a cancel that fails leaves this consumer nothing more to end. */
function cancelCall(connector: Connector, token: bigint): void {
  Promise.resolve()
    .then(() => connector.cancel({ argument: { token } }))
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
async function underToken<Answer>(exchange: Exchange, connector: Connector, call: (token: bigint) => Promise<Answer>): Promise<Answer> {
  const token = drawnToken();
  const cancel = (): void => cancelCall(connector, token);
  exchange.signal.addEventListener("abort", cancel, { once: true });
  try {
    return await call(token);
  } finally {
    exchange.signal.removeEventListener("abort", cancel);
  }
}

async function handled(exchange: Exchange, connector: Connector, answer: StepAnswer, token: bigint): Promise<ConnectorHandleAnswer> {
  const account = typeof answer.account === "string" ? { account: answer.account } : {};
  try {
    return await connector.handle({ argument: { request: requestFor(exchange, answer), headers: exchange.walker.catalog.headersFor(connector, exchange.request.headers), token, ...account } });
  } catch (error) {
    return { kind: exchange.walker.enums.connector.forebay_connector_handle_kind.FOREBAY_CONNECTOR_HANDLE_THROWN, message: messageOf(error) };
  }
}

function failureReport(failure: NonNullable<ConnectorHandleAnswer["failure"]>, enums: Enums): Report {
  const { status, headers, has_retry_after, retry_after_milliseconds, body } = failure;
  const given = Object.entries({ headers, has_retry_after, retry_after_milliseconds, message: body ?? undefined }).filter(([, value]) => value !== undefined);
  return { kind: enums.routing.forebay_report_kind.FOREBAY_REPORT_FAILURE, status, now: Date.now(), ...Object.fromEntries(given) };
}

/** The most a wait is longer than step says, by chance, so that many who wait for one account do not ask it at once. */
const SPREAD_MILLISECONDS = 500;

/** Sleeps as long as step says and a little more; undefined once the client went away, which ends the sleep. */
async function waited({ signal, walker }: Exchange, { wait_milliseconds: named }: StepAnswer): Promise<Report | undefined> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, named! + Math.random() * SPREAD_MILLISECONDS);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });
  return signal.aborted ? undefined : { kind: walker.enums.routing.forebay_report_kind.FOREBAY_REPORT_WAITED };
}

/**
 * Calls the provider step named, or reports why it is not asked; undefined once the client went away. The report names the
 * plugin that was called and the account the provider served on.
 */
async function called(exchange: Exchange, answer: StepAnswer): Promise<Report | undefined> {
  const connector = exchange.walker.catalog.whoOffers(answer.provider!, answer.model!);
  if (typeof connector === "string") return { kind: exchange.walker.enums.routing.forebay_report_kind.FOREBAY_REPORT_UNASKED, message: connector };
  const plugin = exchange.walker.catalog.pluginOf(connector);
  return underToken(exchange, connector, async (token) => {
    const served = await handled(exchange, connector, answer, token);
    const report = await answered(exchange, connector, served, token);
    return report && { ...report, ...(plugin === undefined ? {} : { plugin }), ...(typeof served.account === "string" ? { account: served.account } : {}) };
  });
}

/**
 * Asks the provider step named for its accounts.
 * @implNote One that cannot tell them is reported to have none, so the walk goes on as it does past the last of them.
 */
async function listed(exchange: Exchange, answer: StepAnswer): Promise<Report> {
  const kind = exchange.walker.enums.routing.forebay_report_kind.FOREBAY_REPORT_ACCOUNTS;
  try {
    const connector = exchange.walker.catalog.whoOffers(answer.provider!, answer.model!);
    if (typeof connector === "string") return { kind, accounts: [] };
    const { accounts } = await connector.accounts({ argument: { model: answer.model! } });
    return { kind, accounts };
  } catch (error) {
    exchange.walker.writeLog([{ level: exchange.walker.enums.routing.forebay_log_level.FOREBAY_LOG_WARN, message: `${answer.provider} could not list its accounts: ${messageOf(error)}` }]);
    return { kind, accounts: [] };
  }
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

/** What the answer that begins may tell, what is of the user's own logins and keys first. */
function toTell({ walker, told, answererTold }: Exchange): Told[] {
  const stranger = strangerToTell(walker);
  return [...told.values(), ...answererTold.tolds, ...(stranger === undefined ? [] : [stranger])];
}

/** Hands the client what the provider served, a stream to its end and released. */
async function answered(exchange: Exchange, connector: Connector, served: ConnectorHandleAnswer, token: bigint): Promise<Report | undefined> {
  const { enums } = exchange.walker;
  if (served.kind === enums.connector.forebay_connector_handle_kind.FOREBAY_CONNECTOR_HANDLE_RESPONSE) {
    const told = dueOf(toTell(exchange));
    const response = told === undefined ? served.response : toldIn(served.response, told, enums);
    const body = await exchange.walker.anthropic.encode_response({ argument: { response, shares_conversation: 1 } });
    writeBody(exchange.response, body.status, body.headers, body.bytes);
    return { kind: enums.routing.forebay_report_kind.FOREBAY_REPORT_RESPONSE };
  }
  if (served.kind === enums.connector.forebay_connector_handle_kind.FOREBAY_CONNECTOR_HANDLE_FAILURE) {
    exchange.failureBody = served.failure!.body ?? "";
    if (served.failure!.status === GONE) await exchange.walker.catalog.modelGone();
    return failureReport(served.failure!, enums);
  }
  if (served.kind === enums.connector.forebay_connector_handle_kind.FOREBAY_CONNECTOR_HANDLE_STREAM) {
    return exchange.relay.relayed(connector, served.stream, token, new ToldFirst(toTell(exchange), enums.anthropic));
  }
  if (served.stream !== undefined && served.stream !== null) await released(connector, served.stream);
  return { kind: enums.routing.forebay_report_kind.FOREBAY_REPORT_THROWN, message: served.message ?? UNKNOWN_ANSWER };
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
      return called(exchange, answer);
    case step.FOREBAY_STEP_WAIT:
      return waited(exchange, answer);
    case step.FOREBAY_STEP_LIST_ACCOUNTS:
      return listed(exchange, answer);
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
      throw new Error(`routing asked for step ${answer.kind}, which this proxy does not know: update the plugins, then send the prompt again`);
  }
}

/** What the first step reads: a listing waits for the round it lists, any other for one only when C says so. */
async function firstSnapshot(walker: Walker, request: Request): Promise<Snapshot> {
  await walker.catalog.follow();
  return request.answerHere === undefined ? walker.catalog.standing() : walker.catalog.current();
}

/**
 * The snapshot the next target is chosen over, read right before it is asked.
 * @implNote A target may take minutes to fail, in which the user may take the next one out, their own login above all.
 */
async function snapshotNow(walker: Walker): Promise<Snapshot> {
  await walker.catalog.follow();
  return walker.catalog.standing();
}

function isServed({ kind, after_bytes }: Report, { FOREBAY_REPORT_RESPONSE, FOREBAY_REPORT_STREAMED }: Enums["routing"]["forebay_report_kind"]): boolean {
  return kind === FOREBAY_REPORT_RESPONSE || kind === FOREBAY_REPORT_STREAMED || after_bytes === 1;
}

/** The step after this one, which goes on with its walk where it has one; the snapshot is read anew before. */
async function nextStep(exchange: Exchange, previous: StepAnswer, report?: Report): Promise<StepAnswer> {
  if (report === undefined || !isServed(report, exchange.walker.enums.routing.forebay_report_kind)) exchange.snapshot = await snapshotNow(exchange.walker);
  const answer = await stepped(exchange, previous, report);
  previous.walk?.release();
  return answer;
}

/**
 * Walks one request along the chain C answers, step by step, until C says it is done: every branch is C's, and this
 * holds only the calls, the I/O and their order.
 */
export async function walk(walker: Walker, request: Request, response: ServerResponse, signal: AbortSignal): Promise<void> {
  const { ownService } = walker;
  const answererTold = new AnswererTold(ownService.answerers, request.model, async () => (ownService.isReadInWindow() ? { id: ownService.window } : undefined), walker.enums.routing.forebay_notice_kind);
  const exchange: Exchange = { walker, request, response, relay: new Relay(walker.anthropic, walker.enums, response, signal), signal, snapshot: await firstSnapshot(walker, request), refreshed: false, hasAwaitedServers: false, told: new Map(), answererTold };
  let answer = await stepped(exchange);
  try {
    while (answer.kind !== walker.enums.routing.forebay_step_kind.FOREBAY_STEP_DONE && !signal.aborted) {
      if (answer.kind === walker.enums.routing.forebay_step_kind.FOREBAY_STEP_REFRESH_MODELS) {
        await walker.catalog.refreshed();
        exchange.refreshed = true;
        answer = await nextStep(exchange, answer);
        continue;
      }
      if (answer.kind === walker.enums.routing.forebay_step_kind.FOREBAY_STEP_READ_SERVERS) {
        await walker.servedRecord.read();
        exchange.hasAwaitedServers = true;
        answer = await nextStep(exchange, answer);
        continue;
      }
      if (answer.kind === walker.enums.routing.forebay_step_kind.FOREBAY_STEP_ASK_SESSION) {
        exchange.session = await walker.sessionPlan();
        answer = await nextStep(exchange, answer);
        continue;
      }
      const report = await performed(exchange, answer);
      if (report === undefined || answer.walk === undefined) break;
      noteKeyTaken(exchange, answer, report);
      if (signal.aborted) break;
      answer = await nextStep(exchange, answer, report);
    }
  } finally {
    answer.walk?.release();
    exchange.relay.release();
    walker.ownService.release();
    walker.servedRecord.keep();
  }
}
