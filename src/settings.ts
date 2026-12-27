import type { Config, RoutingProfile, Session } from "./services.js";

export interface ProxySettings {
  readonly upstream: unknown;
  readonly port: unknown;
  readonly placeholderAuthorization: unknown;
  readonly profile: RoutingProfile;
  readonly interfaceCommand: unknown;
  /** The names of the headers that tell of the own login's limits. */
  readonly limitHeaders: unknown;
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

const ROUTING = "routing";

const MODELS_LOST = "the models you chose are missing from your settings, so choose them again or start with your own login";

/** What the user chose: the record `model_map` reads, and why it cannot be read now, the one read before then holding. */
export interface Choice {
  readonly settings: ProxySettings["record"];
  readonly unread?: string;
}

/** `routing` as the config held it at the start with the map it holds now, no member for none; one that is no record as it is. */
function withMap(routing: unknown, now: unknown): unknown {
  if (typeof now !== "object" || now === null || Array.isArray(now)) return now;
  const { modelMap: _, ...rest } = (routing ?? {}) as Tree;
  const map = member(now, "modelMap");
  return map === undefined ? rest : { ...rest, modelMap: map };
}

/**
 * Answers what the user chose as it stands at each call, telling the log once when it cannot be read.
 * @implNote Until it can be read again what it last said holds, so a file cut short undoes no choice. Of two calls at once
 * the later one's reading holds, whichever ends first.
 */
export function modelMapReader(session: Session, { record }: ProxySettings, warn: (message: string) => void): () => Promise<Choice> {
  let current: Choice = { settings: record };
  let warned: string | undefined;
  let begun = 0;
  let taken = 0;
  return async () => {
    const call = ++begun;
    const { json, unread: why, is_lost } = await session.setting({ argument: { key: ROUTING } });
    const unread = is_lost === 1 ? MODELS_LOST : why;
    if (call < taken) return current;
    taken = call;
    if (unread && unread !== warned) warn(`${unread}; until then the models stay chosen as they were`);
    warned = unread ?? undefined;
    current = unread ? { settings: current.settings, unread } : { settings: { routing: withMap(record.routing, json ? JSON.parse(json) : {}) } };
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
    limitHeaders: await settingOf(config, "limitHeaders"),
    record: { routing },
  };
}
