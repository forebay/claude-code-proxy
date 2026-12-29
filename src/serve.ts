import type { IncomingMessage, ServerResponse } from "node:http";
import type { Catalog, Snapshot } from "./catalog.js";
import { messageOf } from "./error-message.js";
import { NotMeantForUpstream, takenAddress } from "./meant-for.js";
import type { OwnMemory } from "./own-memory.js";
import { OwnService } from "./own-service.js";
import { passThrough } from "./pass-through.js";
import type { Anthropic, Body, CatalogModel, Enums, Http, LimitsAnswer, LogLine, Pair, RouteAnswer, Routing, SessionEntry, SessionPlan } from "./services.js";
import type { ServedRecord } from "./served-record.js";
import type { ProxySettings } from "./settings.js";
import type { Strangers } from "./strangers.js";
import { walk, type Request } from "./walk.js";
import { BodyTooLarge, bodyOf, disconnectSignal, drainedUnread, pairsOf, writeBody } from "./wire.js";

export interface Proxy {
  readonly routing: Routing;
  readonly anthropic: Anthropic;
  readonly http: Http;
  readonly enums: Enums;
  readonly settings: ProxySettings;
  readonly port: number;
  readonly limits: LimitsAnswer;
  readonly catalog: Catalog;
  readonly servedRecord: ServedRecord;
  readonly ownMemory: OwnMemory;
  readonly sessionPlan: () => Promise<SessionPlan>;
  /** The secret the session's windows ask with, as it stands now. */
  readonly entry: () => Promise<SessionEntry>;
  readonly strangers: Strangers;
  readonly writeLog: (lines: readonly LogLine[]) => void;
}

function written(response: ServerResponse, body: Body): void {
  writeBody(response, body.status, body.headers, body.bytes);
}

/** An error reply: the status is the deciding answer's, the body and its headers `error_envelope`'s. */
async function envelope(proxy: Proxy, response: ServerResponse, status: number, replyKind: number, message: string, headers: readonly Pair[] = []): Promise<void> {
  const body = await proxy.anthropic.error_envelope({ argument: { reply_kind: replyKind, message } });
  writeBody(response, status, [...body.headers, ...headers], body.bytes);
}

/**
 * Answers what C's arrival decided, or false when the request is to be routed, its path then without the secret.
 * @implNote Written over the one that came, so nothing after this can log, answer or send on the secret.
 */
async function answeredArrival(proxy: Proxy, incoming: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const { secret, earlier } = await proxy.entry();
  const arrival = await proxy.routing.arrival({ argument: { path: incoming.url!, headers: pairsOf(incoming.headers), port: proxy.port, secret, earlier_secrets: earlier } });
  if (arrival.kind === proxy.enums.routing.forebay_arrival_kind.FOREBAY_ARRIVAL_HEALTH) {
    response.writeHead(arrival.status, { "content-type": arrival.content_type! });
    response.end(arrival.body!);
    return true;
  }
  if (arrival.kind === proxy.enums.routing.forebay_arrival_kind.FOREBAY_ARRIVAL_REFUSE) {
    if (arrival.is_stranger === 1) proxy.strangers.refused(arrival.notice!);
    await envelope(proxy, response, arrival.status, arrival.reply_kind, arrival.message!, arrival.headers);
    return true;
  }
  incoming.url = arrival.path!;
  return false;
}

/** The model id a lookup names, undefined when its escapes are malformed. */
function modelIdOf(lookup: string): string | undefined {
  try {
    return decodeURIComponent(lookup);
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

/** Whether the provider is there and no longer offers the model, so that a message passes it over. */
function isWithdrawn(catalog: Snapshot["catalog"], name: string | null, id: string): boolean {
  const named = catalog.filter(({ provider }) => provider === name);
  return named.length > 0 && !named.some(({ models }) => (models ?? []).some((model) => model.id === id));
}

interface Answering {
  readonly model: CatalogModel;
  readonly provider: string;
}

/**
 * The model C's routing would answer a request for `id` with, as a listing tells it, and who provides it; undefined when none would, or the
 * application's own service, whose models are not known here.
 */
async function answeringModel(proxy: Proxy, { slots, catalog, listed, sources }: Snapshot, id: string): Promise<Answering | undefined> {
  const { chain } = await proxy.routing.resolve({ argument: { profile: proxy.settings.profile, slots, providers: catalog, requested_model: id } });
  const first = chain.find(({ provider, model }) => model === null || !isWithdrawn(catalog, provider, model));
  if (first === undefined || first.model === null) return undefined;
  const model = listed[sources.findIndex(({ provider, model }) => provider === first.provider && model === first.model)] ?? { id: first.model, name: first.name! };
  return { model, provider: first.provider! };
}

/**
 * Answers a lookup with the model a message naming the same id is answered with, so a client learns what an alias or a
 * name it knows stands for here; C answers one no slot and no provider has a model for, or a malformed one, as unknown.
 */
async function lookedUp(proxy: Proxy, response: ServerResponse, lookup: string, id: string | undefined, snapshot: Snapshot): Promise<void> {
  const answering = id === undefined ? undefined : await answeringModel(proxy, snapshot, id);
  const argument = answering === undefined ? { models: [], providers: [], id: id ?? lookup } : { models: [answering.model], providers: [answering.provider], id: answering.model.id };
  written(response, await proxy.anthropic.model_lookup({ argument }));
}

async function listed(proxy: Proxy, response: ServerResponse, { listed: models, sources }: Snapshot): Promise<void> {
  written(response, await proxy.anthropic.model_listing({ argument: { models, providers: sources.map(({ provider }) => provider) } }));
}

/** A request the proxy answers itself, unless C sends it upstream as it came. */
function answeredHere(proxy: Proxy, incoming: IncomingMessage, answerHere: NonNullable<Request["answerHere"]>): Request {
  return { headers: pairsOf(incoming.headers), model: null, passThrough: false, operation: proxy.enums.routing.forebay_operation.FOREBAY_OPERATION_ANSWERED_HERE, answerHere };
}

/** The model a body C cannot read asks for, null for one that names none; a NUL, which C takes in no text, is left out of it. */
function modelNamedIn(body: Buffer): string | null {
  try {
    const { model } = JSON.parse(body.toString("utf8")) as { model?: unknown };
    return typeof model === "string" ? model.replaceAll("\0", "") : null;
  } catch {
    return null;
  }
}

/** The request as the walk takes it, one whose body C cannot read answered with the reply of C's decode. */
async function decoded(proxy: Proxy, incoming: IncomingMessage, body: Buffer, response: ServerResponse, operation: number): Promise<Request> {
  const answer = await proxy.anthropic.decode_request({ argument: { bytes: body, headers: pairsOf(incoming.headers), shares_conversation: 1 } });
  if (answer.request === undefined) {
    return { ...answeredHere(proxy, incoming, () => envelope(proxy, response, answer.status, answer.reply_kind, answer.message!)), model: modelNamedIn(body) };
  }
  return { ir: answer.request, headers: answer.forwarded_headers, model: answer.request.model, passThrough: false, operation };
}

/** The request of the route C chose. */
async function requestOf(proxy: Proxy, { kind: route, model_id }: RouteAnswer, incoming: IncomingMessage, body: Buffer, response: ServerResponse): Promise<Request> {
  const kinds = proxy.enums.anthropic.forebay_anthropic_route_kind;
  const operations = proxy.enums.routing.forebay_operation;
  if (route === kinds.FOREBAY_ANTHROPIC_ROUTE_MESSAGES) return decoded(proxy, incoming, body, response, operations.FOREBAY_OPERATION_MESSAGE);
  if (route === kinds.FOREBAY_ANTHROPIC_ROUTE_COUNT_TOKENS) return decoded(proxy, incoming, body, response, operations.FOREBAY_OPERATION_COUNT_TOKENS);
  if (route === kinds.FOREBAY_ANTHROPIC_ROUTE_MODEL_LIST) return answeredHere(proxy, incoming, (snapshot) => listed(proxy, response, snapshot));
  if (route === kinds.FOREBAY_ANTHROPIC_ROUTE_MODEL_LOOKUP) {
    const id = modelIdOf(model_id!);
    return { ...answeredHere(proxy, incoming, (snapshot) => lookedUp(proxy, response, model_id!, id, snapshot)), model: id ?? null };
  }
  const carriesPrompt = route === kinds.FOREBAY_ANTHROPIC_ROUTE_OTHER_PROMPT;
  return { headers: pairsOf(incoming.headers), model: null, passThrough: !carriesPrompt, operation: carriesPrompt ? operations.FOREBAY_OPERATION_OTHER_PROMPT : operations.FOREBAY_OPERATION_MESSAGE };
}

/** The models a prompt names that no provider takes, which decide whether it may go to the application's own service. */
async function promptModels(proxy: Proxy, { operation }: Request, body: Buffer): Promise<readonly string[]> {
  if (operation !== proxy.enums.routing.forebay_operation.FOREBAY_OPERATION_OTHER_PROMPT || body.length === 0) return [];
  return (await proxy.anthropic.prompt_models({ argument: { bytes: body } })).models;
}

async function routed(proxy: Proxy, incoming: IncomingMessage, address: string | undefined, response: ServerResponse, signal: AbortSignal): Promise<void> {
  const body = await bodyOf(incoming, proxy.limits.max_request_bytes);
  const route = await proxy.anthropic.route_request({ argument: { method: incoming.method!, path: incoming.url!, has_body: body.length > 0 ? 1 : 0 } });
  const request = await requestOf(proxy, route, incoming, body, response);
  const { upstream, placeholderAuthorization } = proxy.settings;
  const through = { routing: proxy.routing, enums: proxy.enums.routing, anthropic: proxy.anthropic, http: proxy.http, upstream, address, placeholderAuthorization, keyHeaders: route.key_headers ?? [], writeLog: proxy.writeLog };
  const estimateTokens = async (): Promise<void> => written(response, await proxy.anthropic.estimate_tokens({ argument: { bytes: body } }));
  const models = await promptModels(proxy, request, body);
  const ownService = new OwnService({ through, incoming, body, response, signal, models }, proxy.ownMemory);
  const walker = { routing: proxy.routing, anthropic: proxy.anthropic, enums: proxy.enums, settings: proxy.settings, catalog: proxy.catalog, servedRecord: proxy.servedRecord, sessionPlan: proxy.sessionPlan, strangers: proxy.strangers, writeLog: proxy.writeLog, passThrough: () => passThrough(through, incoming, body, response, signal), ownService, estimateTokens };
  await walk(walker, request, response, signal);
}

async function tooLarge(proxy: Proxy, incoming: IncomingMessage, response: ServerResponse): Promise<void> {
  await drainedUnread(incoming, response);
  const { too_large_status, too_large_reply_kind, too_large_message } = proxy.limits;
  await envelope(proxy, response, too_large_status, too_large_reply_kind, too_large_message);
}

async function failed(proxy: Proxy, response: ServerResponse, error: unknown): Promise<void> {
  const failure = await proxy.routing.failure({ argument: { reason: proxy.enums.routing.forebay_failure_reason.FOREBAY_REQUEST_FAILED, detail: messageOf(error) } });
  proxy.writeLog(failure.log);
  await envelope(proxy, response, failure.status, failure.reply_kind, failure.message);
}

const SERVICE_UNAVAILABLE = 503;

/** @implNote A 403 would have Claude Code take the user's own login for refused, and a repeat would be kept back as well. */
async function keptBack(proxy: Proxy, response: ServerResponse, { message }: NotMeantForUpstream): Promise<void> {
  await envelope(proxy, response, SERVICE_UNAVAILABLE, proxy.enums.routing.forebay_reply_kind.FOREBAY_REPLY_API_ERROR, message, [{ name: "x-should-retry", value: "false" }]);
}

function answeredFailure(proxy: Proxy, incoming: IncomingMessage, response: ServerResponse, error: unknown): Promise<void> {
  if (error instanceof BodyTooLarge) return tooLarge(proxy, incoming, response);
  return error instanceof NotMeantForUpstream ? keptBack(proxy, response, error) : failed(proxy, response, error);
}

/** Answers one request to the proxy, asking C at every turn: the arrival, the route, the decode and each step. */
export async function serve(proxy: Proxy, incoming: IncomingMessage, response: ServerResponse): Promise<void> {
  const signal = disconnectSignal(response);
  const address = takenAddress(incoming);
  try {
    if (await answeredArrival(proxy, incoming, response)) return;
    await routed(proxy, incoming, address, response, signal);
  } catch (error) {
    if (signal.aborted) return;
    await answeredFailure(proxy, incoming, response, error).catch(() => response.destroy());
  }
}
