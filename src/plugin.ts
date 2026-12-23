import { createServer, type Server } from "node:http";
import type { PluginContext } from "@weivel/typescript/context";
import { Catalog } from "./catalog.js";
import { messageOf } from "./error-message.js";
import { OwnMemory } from "./own-memory.js";
import { serve, type Proxy } from "./serve.js";
import { ANTHROPIC_ENUM_NAMES, LOG_ENUM_NAMES, PROVIDER_ENUM_NAMES, ROUTING_ENUM_NAMES, type Anthropic, type Config, type Enums, type Log, type LogLine, type Provider, type Routing, type Session, type SessionPlan } from "./services.js";
import { Strangers } from "./strangers.js";
import { modelMapReader, readSettings, type ProxySettings } from "./settings.js";

const PROVIDER_CAPABILITY = "forebay.provider";

interface Running {
  readonly server: Server;
  readonly catalog: Catalog;
  readonly unwatch: () => void;
  readonly strangers: Strangers;
}

/**
 * Epoch milliseconds that only run forward.
 * @implNote The catalog tells how long it waited for a provider by them, and a system sets its clock back while running.
 */
function steadyNow(): number {
  return performance.timeOrigin + performance.now();
}

function required<Service>(context: PluginContext, id: string): Service {
  const service = context.services.get(context.service<Service>(id));
  if (service === undefined) throw new Error(`claude-code-proxy reaches no ${id} service`);
  return service;
}

/**
 * Every enum entry this plugin reads, from the descriptions of what it reaches, refusing the activation when one lacks a
 * name it reads.
 *
 * @implNote They are read once, at the activation, which holds because a header's enums are append-only: an entry never
 * changes its number while the plugin runs.
 */
function enumsOf(context: PluginContext, reached: { routing: Routing; anthropic: Anthropic; log: Log }): Enums {
  const { services, capabilities } = context;
  return {
    routing: context.requireEnums(services.enumsOf(reached.routing), ROUTING_ENUM_NAMES, "routing"),
    anthropic: context.requireEnums(services.enumsOf(reached.anthropic), ANTHROPIC_ENUM_NAMES, "anthropic"),
    provider: context.requireEnums(capabilities.enumsOf(context.capability(PROVIDER_CAPABILITY)), PROVIDER_ENUM_NAMES, PROVIDER_CAPABILITY),
    log: context.requireEnums(services.enumsOf(reached.log), LOG_ENUM_NAMES, "weivel.log"),
  };
}

function logWriter(log: Log, enums: Enums): (lines: readonly LogLine[]) => void {
  const { FOREBAY_LOG_WARN } = enums.routing.forebay_log_level;
  const { WEIVEL_STANDARD_LOG_INFO, WEIVEL_STANDARD_LOG_WARN } = enums.log.weivel_standard_log_level;
  return (lines) => {
    for (const line of lines) {
      void log.write({ level: line.level === FOREBAY_LOG_WARN ? WEIVEL_STANDARD_LOG_WARN : WEIVEL_STANDARD_LOG_INFO, message: line.message }).catch(() => undefined);
    }
  };
}

async function refusalAsError<Answer>(call: Promise<Answer>): Promise<Answer> {
  try {
    return await call;
  } catch (error) {
    const { detail, fix } = error as { detail?: string | null; fix?: string | null };
    if (typeof detail === "string") throw new Error(typeof fix === "string" ? `${detail}; fix: ${fix}` : detail, { cause: error });
    throw error;
  }
}

function listened(server: Server, port: number, address: string): Promise<NodeJS.ErrnoException | undefined> {
  return new Promise((resolve) => {
    const failed = (error: NodeJS.ErrnoException): void => resolve(error);
    server.once("error", failed);
    server.listen(port, address, () => {
      server.off("error", failed);
      resolve(undefined);
    });
  });
}

/** Listens where C's `port` answers for the setting; a listen that fails is refused in C's words. */
async function listening(routing: Routing, settings: ProxySettings, server: Server): Promise<number> {
  const argument = { value: settings.port, interface_command: settings.interfaceCommand };
  const { port, address } = await refusalAsError(routing.port({ argument }));
  const error = await listened(server, port, address);
  if (error === undefined) return port;
  const failure = { in_use: error.code === "EADDRINUSE" ? 1 : 0, detail: error.message };
  await refusalAsError(routing.port({ argument: { ...argument, failure } }));
  throw error;
}

/**
 * The providers this session was to run as they stand now, each by the name the user's map knows it by, or why that cannot be
 * told, which C never takes for none.
 * @implNote Each member is named, since a struct of the binding refuses one it does not declare.
 */
async function planOf(session: Session, catalog: Catalog): Promise<SessionPlan> {
  try {
    const { plugins } = await session.providers_of({ argument: { service: PROVIDER_CAPABILITY } });
    return { providers: plugins.map(({ id, is_serving, is_awaited, is_next_session, is_switched_off, reason }) => ({ id: catalog.providerOf(id), is_serving, is_awaited, is_next_session, is_switched_off, reason })) };
  } catch (error) {
    const { detail, fix } = error as { detail?: string | null; fix?: string | null };
    return { providers: [], unknown: detail ?? messageOf(error), ...(fix ? { unknown_fix: fix } : {}) };
  }
}

/**
 * Answers the providers switched off as the settings say at each call, telling the log once when they cannot be read.
 * @implNote Until they can be read again what they last said holds, so a file cut short switches nothing.
 */
function switchedOffReader(session: Session, warn: (message: string) => void): () => Promise<ReadonlySet<string>> {
  let warned: string | undefined;
  return async () => {
    const { ids, unread } = await session.switched_off({});
    if (unread && unread !== warned) warn(`${unread}, so every provider stays switched on or off as it was`);
    warned = unread ?? undefined;
    return new Set(ids);
  };
}

async function started(context: PluginContext): Promise<Running> {
  const routing = required<Routing>(context, "routing");
  const anthropic = required<Anthropic>(context, "anthropic");
  const log = required<Log>(context, "weivel.log");
  const session = required<Session>(context, "session");
  const enums = enumsOf(context, { routing, anthropic, log });
  const settings = await readSettings(required<Config>(context, "weivel.config"));
  const providerType = context.capability<Provider>(PROVIDER_CAPABILITY);
  const writeLog = logWriter(log, enums);
  const warn = (message: string): void => writeLog([{ level: enums.routing.forebay_log_level.FOREBAY_LOG_WARN, message }]);
  const limits = await routing.limits({});
  const providers = (): Provider[] => context.capabilities.all(providerType);
  const pluginOf = (provider: Provider): string | undefined => context.capabilities.providerOf(provider);
  const catalog = await Catalog.opened({ providers, pluginOf, routing, enums: enums.routing, profile: settings.profile, settings: settings.record, writeLog, now: steadyNow });
  if (providers().length > 0) catalog.noticed();
  const unwatch = context.capabilities.watch(providerType, () => catalog.noticed());
  const proxy: { -readonly [Key in keyof Proxy]: Proxy[Key] } = { routing, anthropic, enums, settings, port: 0, limits, catalog, servedBy: new Map(), ownMemory: new OwnMemory(), sessionPlan: () => planOf(session, catalog), pluginOf, switchedOff: switchedOffReader(session, warn), modelMap: modelMapReader(session, settings, warn), entry: async () => (await session.entry({})).secret, strangers: new Strangers(warn), writeLog };
  const server = createServer((incoming, response) => void serve(proxy, incoming, response));
  try {
    await refusalAsError(proxy.entry());
    proxy.port = await listening(routing, settings, server);
  } catch (error) {
    unwatch();
    catalog.release();
    throw error;
  }
  return { server, catalog, unwatch, strangers: proxy.strangers };
}

function stopped(stopping: Running): Promise<void> {
  stopping.unwatch();
  stopping.catalog.release();
  stopping.strangers.summed();
  return new Promise((resolve) => {
    stopping.server.close(() => resolve());
    stopping.server.closeAllConnections();
  });
}

function proxyPlugin(): { activate(context: PluginContext): Promise<void>; deactivate(): Promise<void> } {
  let running: Running | undefined;
  return {
    async activate(context) {
      running = await started(context);
    },
    async deactivate() {
      const stopping = running;
      running = undefined;
      if (stopping !== undefined) await stopped(stopping);
    },
  };
}

export default proxyPlugin();
