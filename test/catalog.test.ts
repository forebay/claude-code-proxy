import { afterEach, describe, expect, it, vi } from "vitest";
import { Catalog } from "../src/catalog.js";
import type { CatalogEventAnswer, CatalogEventArgument, LogLine, Connector, Routing, RoutingEnums, RoutingProfile } from "../src/services.js";

interface Pending {
  resolve(answer: CatalogEventAnswer): void;
}

/** Settles with "settled" once `work` settles, or "hung" when it is still pending after a few turns of the loop. */
async function settledOrHung(work: Promise<unknown>): Promise<string> {
  const turns = new Promise<string>((resolve) => setImmediate(() => setImmediate(() => resolve("hung"))));
  return Promise.race([work.then(() => "settled", () => "settled"), turns]);
}

/**
 * A routing whose catalog events stay in flight until the test answers them, which no real call does: the native
 * catalog answers within the call, so only a fake can hold a release between an event and its answer.
 */
function heldRouting(pending: Pending[], handleReleases: { count: number }): Routing {
  return {
    catalog_open: async () => ({ catalog: { release: () => (handleReleases.count += 1) }, timers: [] }),
    catalog_event: () => new Promise<CatalogEventAnswer>((resolve) => pending.push({ resolve })),
    catalog_read: async () => ({ implementations: [], providers: [], slots: [], entries: [], entry_sources: [] }),
  } as unknown as Routing;
}

/** The fake routing's own enums, which its answers are written in. */
const ENUMS: RoutingEnums = {
  forebay_catalog_event_kind: { FOREBAY_CATALOG_READ: 1, FOREBAY_CATALOG_NO_MODEL: 2, FOREBAY_CATALOG_ANSWERED: 3, FOREBAY_CATALOG_TIMER: 4 },
  forebay_catalog_timer_kind: { FOREBAY_CATALOG_ROUND_CLOSE: 1, FOREBAY_CATALOG_PERIOD: 2 },
  forebay_catalog_timer_change: { FOREBAY_CATALOG_SET: 1 },
  forebay_log_level: { FOREBAY_LOG_WARN: 2 },
  weivel_status: { WEIVEL_STATUS_OUT_OF_MEMORY: 4 },
} as Partial<RoutingEnums> as RoutingEnums;

const ASKING_ANSWER: CatalogEventAnswer = {
  wait_round: 1,
  ask_round: 1,
  asks: ["implementation-1"],
  timers: [{ change: ENUMS.forebay_catalog_timer_change.FOREBAY_CATALOG_SET, kind: ENUMS.forebay_catalog_timer_kind.FOREBAY_CATALOG_ROUND_CLOSE, round: 1, due: 2_000 }],
  released: [],
  log: [],
};

const NOTHING_ANSWER: CatalogEventAnswer = { wait_round: 0, ask_round: 0, asks: [], timers: [], released: [], log: [] };

const NOTHING_SWITCHED_OFF = async (): Promise<ReadonlySet<string>> => new Set();

const NOTHING_MAPPED = async (): Promise<{ settings: { routing: unknown } }> => ({ settings: { routing: {} } });

afterEach(() => {
  vi.useRealTimers();
});

describe("the catalog's reading of what the user chose", () => {
  it("never puts an older one over a newer, whichever ends first", async () => {
    const answers: ((ids: ReadonlySet<string>) => void)[] = [];
    const offered: (readonly string[] | undefined)[] = [];
    const routing = heldRouting([], { count: 0 });
    routing.catalog_event = async ({ argument }) => (offered.push(argument.implementations), NOTHING_ANSWER);
    const provider = {} as Connector;
    const catalog = await Catalog.opened({ providers: () => [provider], pluginOf: () => "alpha", routing, enums: ENUMS, profile: {} as RoutingProfile, settings: { routing: {} }, modelMap: NOTHING_MAPPED, switchedOff: () => new Promise((resolve) => answers.push(resolve)), writeLog: () => undefined, now: () => 0 });
    const [older, newer] = [catalog.follow(), catalog.follow()];

    answers[1]!(new Set(["alpha"]));
    await newer;
    answers[0]!(new Set());
    await older;
    await catalog.standing();

    expect(offered).toEqual([[]]);
    catalog.release();
  });

  it("tells routing the newest one last, so a prompt sent right after a choice never goes by the one before", async () => {
    const answers: ((choice: { settings: { routing: unknown } }) => void)[] = [];
    const told: unknown[] = [];
    const routing = heldRouting([], { count: 0 });
    routing.catalog_event = async ({ argument }) => (told.push(argument.settings), NOTHING_ANSWER);
    const catalog = await Catalog.opened({ providers: () => [], pluginOf: () => undefined, routing, enums: ENUMS, profile: {} as RoutingProfile, settings: { routing: {} }, modelMap: () => new Promise((resolve) => answers.push(resolve)), switchedOff: NOTHING_SWITCHED_OFF, writeLog: () => undefined, now: () => 0 });
    const asked = async (): Promise<void> => {
      await catalog.follow();
      await catalog.standing();
    };
    const chosen = { routing: { modelMap: { opus: [{ provider: "alpha", model: "m" }] } } };
    const [before, after] = [asked(), asked()];

    answers[1]!({ settings: chosen });
    await after;
    answers[0]!({ settings: { routing: {} } });
    await before;

    expect(told).toEqual([chosen, chosen]);
    catalog.release();
  });

  it("has a stop wait for the one that still runs, which else holds its files open after the end", async () => {
    let answer: (ids: ReadonlySet<string>) => void = () => undefined;
    const catalog = await Catalog.opened({ providers: () => [], pluginOf: () => undefined, routing: heldRouting([], { count: 0 }), enums: ENUMS, profile: {} as RoutingProfile, settings: { routing: {} }, modelMap: NOTHING_MAPPED, switchedOff: () => new Promise((resolve) => (answer = resolve)), writeLog: () => undefined, now: () => 0 });
    void catalog.follow();

    const stopped = catalog.release();

    expect(await settledOrHung(stopped)).toBe("hung");
    answer(new Set());
    expect(await settledOrHung(stopped)).toBe("settled");
  });

  it("begins none once the stop has begun, which would not wait for it", async () => {
    let begun = 0;
    const catalog = await Catalog.opened({ providers: () => [], pluginOf: () => undefined, routing: heldRouting([], { count: 0 }), enums: ENUMS, profile: {} as RoutingProfile, settings: { routing: {} }, modelMap: NOTHING_MAPPED, switchedOff: async () => ((begun += 1), new Set<string>()), writeLog: () => undefined, now: () => 0 });
    const before = begun;
    const stopped = catalog.release();

    await expect(catalog.follow()).rejects.toThrow("the proxy is stopping");

    await stopped;
    expect(begun).toBe(before);
  });
});

describe("the catalog's I/O around its release", () => {
  it("lets a request whose READ was in flight at the release read now, setting no timer and starting no ask", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending: Pending[] = [];
    const handleReleases = { count: 0 };
    let asks = 0;
    const provider = { models: async () => ((asks += 1), { provider: "alpha" }) } as unknown as Connector;
    const logged: LogLine[] = [];
    const catalog = await Catalog.opened({ providers: () => [provider], pluginOf: () => "alpha", routing: heldRouting(pending, handleReleases), enums: ENUMS, profile: {} as RoutingProfile, settings: { routing: {} }, modelMap: NOTHING_MAPPED, switchedOff: NOTHING_SWITCHED_OFF, writeLog: (lines) => logged.push(...lines), now: () => 0 });

    const reading = catalog.current();
    catalog.release();
    pending[0]!.resolve(ASKING_ANSWER);

    expect(await settledOrHung(reading)).toBe("settled");
    await expect(reading).rejects.toThrow("the catalog was released");
    expect(asks).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(handleReleases.count).toBe(1);
  });
});

describe("the catalog's answer for a provider whose models were refused", () => {
  it("reports a null rejection as a failed answer whose message is its text", async () => {
    const pending: Pending[] = [];
    const events: CatalogEventArgument[] = [];
    const routing = heldRouting(pending, { count: 0 });
    const held = routing.catalog_event.bind(routing);
    routing.catalog_event = (input) => (events.push(input.argument), held(input));
    const provider = { models: () => Promise.reject(null) } as unknown as Connector;
    const catalog = await Catalog.opened({ providers: () => [provider], pluginOf: () => "alpha", routing, enums: ENUMS, profile: {} as RoutingProfile, settings: { routing: {} }, modelMap: NOTHING_MAPPED, switchedOff: NOTHING_SWITCHED_OFF, writeLog: () => undefined, now: () => 0 });

    const reading = catalog.current().catch((error: unknown) => error);
    pending[0]!.resolve(ASKING_ANSWER);
    await settledOrHung(new Promise(() => undefined));

    expect(events[1]).toMatchObject({ kind: ENUMS.forebay_catalog_event_kind.FOREBAY_CATALOG_ANSWERED, implementation: "implementation-1", failed: 1, message: "null" });
    catalog.release();
    await reading;
  });
});
