import type { Config, RoutingProfile, Session } from "./services.js";

export interface ProxySettings {
  readonly upstream: unknown;
  readonly port: unknown;
  readonly placeholderAuthorization: unknown;
  readonly profile: RoutingProfile;
  readonly interfaceCommand: unknown;
  /** The settings record `model_map` reads the stored map from, `routing` as the config holds it. */
  readonly record: { readonly routing: unknown };
}

type Tree = Readonly<Record<string, unknown>>;

/** A setting whole as the config holds it, undefined when it is neither stored nor defaulted. */
async function settingOf(config: Config, key: string): Promise<unknown> {
  const answer = await config.get_tree({ key });
  return typeof answer === "symbol" ? undefined : answer;
}

function member(record: unknown, name: string): unknown {
  return typeof record === "object" && record !== null && !Array.isArray(record) ? (record as Tree)[name] : undefined;
}

function profileOf(routing: unknown): RoutingProfile {
  return {
    tier_source_provider: member(routing, "tierSourceProvider"),
    tier_order: member(routing, "tierOrder"),
    tier_fallback: member(routing, "tierFallback"),
    tier_regex: member(routing, "tierRegex"),
    native_model_pattern: member(routing, "nativeModelPattern"),
    default_context: member(routing, "defaultContext"),
    default_output: member(routing, "defaultOutput"),
  };
}

const MODEL_MAP = "routing.modelMap";

/** `routing` as the config held it at the start, with the stored map as it is now, no member for none. */
function withMap(routing: unknown, json: string | null | undefined): Tree {
  const { modelMap: _, ...rest } = (routing ?? {}) as Tree;
  return json ? { ...rest, modelMap: JSON.parse(json) } : rest;
}

/**
 * Answers the record with the model map as the user has it at each call, telling the log once when it cannot be read.
 * @implNote Until it can be read again what it last said holds, so a file cut short undoes no choice. Of two calls at once
 * the later one's reading holds, whichever ends first.
 */
export function modelMapReader(session: Session, { record }: ProxySettings, warn: (message: string) => void): () => Promise<ProxySettings["record"]> {
  let current = record;
  let warned: string | undefined;
  let begun = 0;
  let taken = 0;
  return async () => {
    const call = ++begun;
    const { json, unread } = await session.setting({ argument: { key: MODEL_MAP } });
    if (call < taken) return current;
    taken = call;
    if (unread && unread !== warned) warn(`${unread}, so the models stay chosen as they were`);
    warned = unread ?? undefined;
    if (!unread) current = { routing: withMap(record.routing, json) };
    return current;
  };
}

export async function readSettings(config: Config): Promise<ProxySettings> {
  const routing = await settingOf(config, "routing");
  return {
    upstream: await settingOf(config, "upstream"),
    port: await settingOf(config, "proxy.port"),
    placeholderAuthorization: await settingOf(config, "proxy.placeholderAuthorization"),
    profile: profileOf(routing),
    interfaceCommand: member(routing, "interfaceCommand"),
    record: { routing },
  };
}
