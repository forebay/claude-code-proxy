import { messageOf } from "./error-message.js";
import type { CatalogEventAnswer, CatalogEventArgument, CatalogModel, CatalogProvider, CatalogReadAnswer, CatalogTimer, Handle, LogLine, Connector, ModelSource, Routing, RoutingEnums, RoutingProfile, Slot, Pair } from "./services.js";
import type { Choice } from "./settings.js";

/** What routing reads of the providers as the catalog stands. */
export interface Snapshot {
  readonly names: string[];
  readonly catalog: readonly CatalogProvider[];
  readonly slots: readonly Slot[];
  /** The models as a listing tells them. */
  readonly listed: readonly CatalogModel[];
  /** Whose model each listed one is, in that order. */
  readonly sources: readonly ModelSource[];
}

export interface CatalogOptions {
  readonly providers: () => Connector[];
  /** The id of the plugin that provides one, undefined once it does no more. */
  readonly pluginOf: (connector: Connector) => string | undefined;
  readonly routing: Routing;
  readonly enums: RoutingEnums;
  readonly profile: RoutingProfile;
  readonly settings: Choice["settings"];
  /** What the user chose, as it stands now. */
  readonly modelMap: () => Promise<Choice>;
  /** The plugins the user switched off by now. */
  readonly switchedOff: () => Promise<ReadonlySet<string>>;
  readonly writeLog: (lines: readonly LogLine[]) => void;
  readonly now: () => number;
}

/** What a plugin's provider answered last: the name it goes by, and the models it offers. */
interface Offer {
  readonly name: string;
  readonly models: ReadonlySet<string>;
}

type EventFacts = Omit<CatalogEventArgument, "catalog" | "now">;

function detailOrMessageOf(error: unknown): string {
  const detail = (error as { detail?: unknown } | null | undefined)?.detail;
  if (typeof detail === "string") return detail;
  return messageOf(error);
}

function isOutOfMemory(error: unknown, enums: RoutingEnums): boolean {
  return (error as { status?: unknown } | null | undefined)?.status === enums.weivel_status.WEIVEL_STATUS_OUT_OF_MEMORY;
}

function timerKey(kind: number, round: number): string {
  return `${kind}:${round}`;
}

/** The model as its provider stated it: of two plugins that go by the name, the first that offers it, as C's entries take it. */
function statedModel(providers: readonly CatalogProvider[], source: ModelSource): CatalogModel | undefined {
  const named = providers.filter(({ provider }) => provider === source.provider);
  return named.flatMap(({ models }) => models ?? []).find(({ id }) => id === source.model);
}

/**
 * C's entries as a listing tells them, a size nobody stated left out. C fills an unstated window with the setting, 0
 * unless the user set one, and an unstated output limit with the number a request is sent with, which is no model's own.
 */
function listedModels({ entries, entry_sources, providers }: CatalogReadAnswer): CatalogModel[] {
  return entries.map((entry, index) => ({
    ...entry,
    has_context: Number(entry.context) > 0 ? 1 : 0,
    has_output: statedModel(providers, entry_sources[index]!)?.has_output === 1 ? 1 : 0,
  }));
}

/**
 * The providers' models, kept by forebay-library's catalog object: this performs the asks it names, sets and clears
 * the timers it names and parks each request on the round it names until it lists that round as released.
 */
export class Catalog {
  readonly #options: CatalogOptions;
  readonly #handle: Handle;
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #parked = new Map<number, (() => void)[]>();
  readonly #names = new WeakMap<Connector, string>();
  /** What each plugin's provider answered last, by whose name the user's map knows it. */
  readonly #offers = new Map<string, Offer>();
  #withheld: ReadonlySet<string> = new Set();
  #choice: Choice;
  #begunReading = 0;
  #takenReading = 0;
  readonly #readings = new Set<Promise<void>>();
  #byName = new Map<string, Connector>();
  readonly #askedHeaders = new WeakMap<Connector, ReadonlySet<string>>();
  #named = 0;
  #released = false;

  private constructor(options: CatalogOptions, handle: Handle) {
    this.#options = options;
    this.#choice = { settings: options.settings };
    this.#handle = handle;
  }

  static async opened(options: CatalogOptions): Promise<Catalog> {
    const { catalog, timers } = await options.routing.catalog_open({ argument: { now: options.now(), profile: options.profile, settings: options.settings } });
    const opened = new Catalog(options, catalog);
    opened.#timed(timers);
    return opened;
  }

  /** The snapshot a request reads, once it reported READ and waited on the round C named. */
  async current(): Promise<Snapshot> {
    await this.#requested(this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_READ);
    return this.#read();
  }

  /** The snapshot as it stands, an open round not waited on: a step that needs that round answers refresh models. */
  async standing(): Promise<Snapshot> {
    await this.#reported(this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_READ);
    return this.#read();
  }

  /**
   * Has routing go by what the user chose by now, from the next read on: the model map, and the providers switched off, which
   * it takes for ones that are not there.
   * @implNote Requests share the catalog, so of two readings at once the one begun later counts, whichever ends first.
   */
  async follow(): Promise<void> {
    this.#refuseOnceReleased();
    const reading = this.#readChoice();
    this.#readings.add(reading);
    await reading.finally(() => this.#readings.delete(reading));
  }

  async #readChoice(): Promise<void> {
    const reading = (this.#begunReading += 1);
    const [withheld, choice] = await Promise.all([this.#options.switchedOff(), this.#options.modelMap()]);
    if (reading < this.#takenReading) return;
    this.#takenReading = reading;
    this.#withheld = withheld;
    this.#choice = choice;
  }

  /** The name the plugin's provider goes by, which it may have chosen freely, or the plugin's id while it answered none. */
  providerOf(plugin: string): string {
    return this.#offers.get(plugin)?.name ?? plugin;
  }

  /** Whether the settings, as `follow` read them last, enable the plugin no more. */
  isUnwanted(plugin: string): boolean {
    return this.#withheld.has(plugin);
  }

  /** The id of the plugin that offers the connector, undefined while it leaves. */
  pluginOf(connector: Connector): string | undefined {
    return this.#options.pluginOf(connector);
  }

  /**
   * The provider to ask for the model of the one that goes by `name`, or why nobody is, as the beginning of a sentence.
   * @implNote A plugin is asked only for a model it lists, also when it alone goes by the name: another of that name may not
   * have answered yet. One that is withheld counts too, so that neither of two gets what the user sends the other.
   */
  whoOffers(name: string, model: string): Connector | string {
    const named = this.#options.providers().filter((connector) => this.#offerOf(connector)?.name === name);
    const [first, second] = named.filter((connector) => this.#offerOf(connector)!.models.has(model));
    if (second !== undefined) return `the plugins ${this.#options.pluginOf(first!)} and ${this.#options.pluginOf(second)} both offer ${model} as ${name}`;
    if (first === undefined) return named.length > 0 ? `the provider ${name} does not offer ${model}` : `the provider ${name} is not running any more`;
    return this.#isWithheld(first) ? `the provider ${name} was switched off` : first;
  }

  /** Has the providers asked anew for their models, once one says that a model it listed is no more. */
  async modelGone(): Promise<void> {
    await this.#reported(this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_MODEL_GONE);
  }

  /**
   * Has routing see which implementations are offered now, as a provider joins or leaves, so one that comes and goes
   * between two requests still counts as offered in this session.
   */
  noticed(): void {
    void this.#reported(this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_READ);
  }

  /** Settles once the models were asked for anew, or an open round that asks for them closed, as a step that found none wants. */
  async refreshed(): Promise<void> {
    await this.#requested(this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_NO_MODEL);
  }

  /** Those of the client's headers the connector asked for, the only ones it is handed: any other may tell of the user. */
  headersFor(connector: Connector, headers: readonly Pair[]): Pair[] {
    const asked = this.#askedHeaders.get(connector);
    return headers.filter(({ name }) => asked?.has(name.toLowerCase()));
  }

  /** Ends what the catalog does, and settles once no reading of the settings runs any more. */
  async release(): Promise<void> {
    if (!this.#released) this.#end();
    await Promise.allSettled(this.#readings);
  }

  #refuseOnceReleased(): void {
    if (this.#released) throw new Error("the catalog was released, so the proxy is stopping");
  }

  #end(): void {
    this.#released = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    for (const waiters of this.#parked.values()) waiters.forEach((resume) => resume());
    this.#parked.clear();
    this.#handle.release();
  }

  /**
   * The names of the implementations offered now, in order, each named once for as long as it lives.
   * @implNote Only the implementations offered now are held by name, so one that left can be collected.
   */
  #offered(): string[] {
    const offered = this.#options.providers().filter((connector) => !this.#isWithheld(connector)).map((connector) => {
      let name = this.#names.get(connector);
      if (name === undefined) {
        this.#named += 1;
        name = `implementation-${this.#named}`;
        this.#names.set(connector, name);
      }
      return [name, connector] as const;
    });
    this.#byName = new Map(offered);
    return offered.map(([name]) => name);
  }

  #offerOf(connector: Connector): Offer | undefined {
    const plugin = this.#options.pluginOf(connector);
    return plugin === undefined ? undefined : this.#offers.get(plugin);
  }

  /** @implNote One whose plugin cannot be told is on its way out, and may be of a plugin that is withheld. */
  #isWithheld(connector: Connector): boolean {
    const plugin = this.#options.pluginOf(connector);
    return plugin === undefined || this.#withheld.has(plugin);
  }

  async #read(): Promise<Snapshot> {
    this.#refuseOnceReleased();
    const read = await this.#options.routing.catalog_read({ argument: { catalog: this.#handle } });
    read.implementations.forEach((implementation, index) => {
      const connector = this.#byName.get(implementation);
      const plugin = connector === undefined ? undefined : this.#options.pluginOf(connector);
      const { provider: name, models } = read.providers[index]!;
      if (plugin !== undefined) this.#offers.set(plugin, { name, models: new Set((models ?? []).map(({ id }) => id)) });
    });
    return { names: read.providers.map(({ provider }) => provider), catalog: read.providers, slots: read.slots, listed: listedModels(read), sources: read.entry_sources };
  }

  async #requested(kind: number): Promise<void> {
    await (await this.#reported(kind))?.waited;
  }

  /** Reports a request's event and does what C answers, the round it names left to its caller to wait on. */
  async #reported(kind: number): Promise<{ readonly waited: Promise<void> } | undefined> {
    if (this.#released) return undefined;
    let answer: CatalogEventAnswer;
    try {
      const isRead = kind === this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_READ;
      answer = await this.#event({ kind, implementations: this.#offered(), ...(isRead ? this.#told() : {}) });
    } catch (error) {
      this.#warn(error);
      return undefined;
    }
    if (this.#released) return undefined;
    const waited = answer.wait_round === 0 ? Promise.resolve() : this.#waitedOn(answer.wait_round);
    this.#acted(answer);
    return { waited };
  }

  /** What a read tells routing of the user's choice. */
  #told(): Pick<EventFacts, "settings" | "settings_unread"> {
    const { settings, unread } = this.#choice;
    return unread === undefined ? { settings } : { settings, settings_unread: unread };
  }

  #event(facts: EventFacts): Promise<CatalogEventAnswer> {
    return this.#options.routing.catalog_event({ argument: { catalog: this.#handle, now: this.#options.now(), ...facts } });
  }

  #waitedOn(round: number): Promise<void> {
    if (this.#released) return Promise.resolve();
    return new Promise((resume) => {
      const waiters = this.#parked.get(round) ?? [];
      waiters.push(resume);
      this.#parked.set(round, waiters);
    });
  }

  #acted(answer: CatalogEventAnswer): void {
    if (this.#released) return;
    this.#options.writeLog(answer.log);
    this.#timed(answer.timers);
    for (const implementation of answer.asks) void this.#asked(answer.ask_round, implementation);
    for (const round of answer.released) {
      this.#parked.get(round)?.forEach((resume) => resume());
      this.#parked.delete(round);
    }
  }

  #timed(timers: readonly CatalogTimer[]): void {
    for (const { change, kind, round, due } of timers) {
      const key = timerKey(kind, round);
      clearTimeout(this.#timers.get(key));
      this.#timers.delete(key);
      if (change !== this.#options.enums.forebay_catalog_timer_change.FOREBAY_CATALOG_SET) continue;
      const timer = setTimeout(() => {
        this.#timers.delete(key);
        void this.#fired(kind, round);
      }, Math.max(0, due - this.#options.now()));
      timer.unref();
      this.#timers.set(key, timer);
    }
  }

  /**
   * @implNote Only an OUT_OF_MEMORY is reported again, at once: nothing else would close the round or re-set the
   * period. Any other refusal is the host's misuse, logged once.
   */
  async #fired(kind: number, round: number): Promise<void> {
    if (this.#released) return;
    const facts = kind === this.#options.enums.forebay_catalog_timer_kind.FOREBAY_CATALOG_PERIOD ? { implementations: this.#offered() } : {};
    let answer: CatalogEventAnswer;
    try {
      answer = await this.#event({ kind: this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_TIMER, timer: kind, round, ...facts });
    } catch (error) {
      this.#warn(error);
      if (isOutOfMemory(error, this.#options.enums)) setImmediate(() => void this.#fired(kind, round));
      return;
    }
    if (!this.#released) this.#acted(answer);
  }

  async #asked(round: number, implementation: string): Promise<void> {
    let facts: EventFacts;
    try {
      const connector = this.#byName.get(implementation)!;
      const { provider, models, has_ranking, ranking, default_model, asked_headers } = await connector.models({});
      this.#askedHeaders.set(connector, new Set((asked_headers ?? []).map((name) => name.toLowerCase())));
      facts = { kind: this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_ANSWERED, round, implementation, models: { provider, models, has_ranking, ranking, default_model } };
    } catch (error) {
      facts = { kind: this.#options.enums.forebay_catalog_event_kind.FOREBAY_CATALOG_ANSWERED, round, implementation, failed: 1, message: detailOrMessageOf(error) };
    }
    if (this.#released) return;
    const answer = await this.#event(facts).catch((error: unknown) => this.#failed(facts, error));
    if (answer !== undefined && !this.#released) this.#acted(answer);
  }

  /**
   * Reports the answer `refused` stopped as failed, so its provider is asked again after the usual pause; C's refusal of
   * that too means it settled the ask itself, and only the first refusal is logged.
   */
  async #failed(facts: EventFacts, refused: unknown): Promise<CatalogEventAnswer | undefined> {
    const { kind, round, implementation } = facts;
    try {
      return await this.#event({ kind, round, implementation, failed: 1, message: detailOrMessageOf(refused) });
    } catch {
      this.#warn(refused);
      return undefined;
    }
  }

  #warn(error: unknown): void {
    try {
      this.#options.writeLog([{ level: this.#options.enums.forebay_log_level.FOREBAY_LOG_WARN, message: detailOrMessageOf(error) }]);
    } catch {
      // A warning that cannot be written must not turn a handled refusal into an unhandled rejection.
    }
  }
}
