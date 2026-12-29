import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { startHost, type RunningHost } from "@weivel/typescript/program";
import { freePort } from "@weivel/typescript/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { abandonedAfterFirstBytes, askedWith, pending, sent, type Answer } from "./fixtures/client.js";
import { CAN_HOLD_A_FILE, heldAlone } from "./fixtures/held-file.js";
import { bundled, homeWith, HOST_ID, LANGUAGE, REPOSITORY, type Home, type Install } from "./fixtures/home.js";
import { fakeUpstream, type Upstream } from "./fixtures/upstream.js";

const MODEL = "claude-sonnet-4-5";
const MESSAGES = JSON.stringify({ model: MODEL, max_tokens: 16, messages: [{ role: "user", content: "hi" }] });
const STREAMED_MESSAGES = JSON.stringify({ model: MODEL, max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] });
const ANSWER_BOUND = 30_000;
const RUN_BOUND = 60_000;
/** An id that is none of Claude Code's own names, so whoever asks by it picked it; nobody offers it. */
const PICKED = "unknown-model";
/** A model's own id, the ids Claude Code writes it as, each other tier, and an id nobody knows. */
const EVERY_MODEL = [MODEL, "claude-sonnet-4-5-20250929", "claude-sonnet-4-5[1m]", "sonnet", "claude-haiku-4-5", "claude-opus-4-5", "claude-fable-5", PICKED];

interface Logged {
  readonly level: string;
  readonly message: string;
}

interface Running {
  readonly home: Home;
  readonly host: RunningHost;
  readonly logged: Logged[];
}

let bundles: string;
let proxyBundle: string;
let providerBundle: string;
let upstream: Upstream;
const running: Running[] = [];
const blockers: Server[] = [];

/** A choice for another name than the tests ask by. As the only one it stands in for those too, once its provider is there. */
const chosenElsewhere = (provider: string, model = MODEL): Record<string, unknown> => ({ routing: { modelMap: { elsewhere: [{ provider, model }] } } });
const CHOSEN_ELSEWHERE = chosenElsewhere("alpha");
const NOTHING_CHOSEN = { routing: {} };

function proxyInstall(port: number, settings: Record<string, unknown> = CHOSEN_ELSEWHERE): Install {
  const manifest = JSON.parse(readFileSync(join(REPOSITORY, "plugin.json"), "utf8"));
  return { manifest, bundle: proxyBundle, settings: { proxy: { port }, upstream: upstream.url, ...settings } };
}

/** The user's stored model map, a chain of the two providers for the one model. */
function chainOfBoth(): Record<string, unknown> {
  const chain = [
    { provider: "alpha", model: MODEL },
    { provider: "beta", model: MODEL },
  ];
  return { routing: { modelMap: { sonnet: chain, default: chain } } };
}

/** The user's stored model map, each slot the one `provider/model` given. */
function mapped(slots: Record<string, string>): Record<string, unknown> {
  const chains = Object.entries(slots).map(([slot, target]) => {
    const [provider, model] = target.split("/");
    return [slot, [{ provider, model }]];
  });
  return { routing: { modelMap: Object.fromEntries(chains) } };
}

/** The request body asking for `model`. */
function asking(model: string): string {
  return JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "hi" }] });
}

/** Ends the provider while the proxy runs, as when its process dies. */
function end(run: Running, provider: string): void {
  run.host.service<{ end(): void }>(provider, `${provider}:probe`)!.end();
}

/**
 * Expects the refusal, in Claude Code's format, whose message holds `why` and a way out, and which Claude Code is told
 * not to repeat unless a provider may still answer.
 */
function expectRefused(answer: Answer, why: string): void {
  expect(answer.status, answer.body).toBe(503);
  expect(JSON.parse(answer.body)).toMatchObject({ type: "error", error: { type: "api_error", message: expect.stringContaining(why) } });
  expect(answer.body).toMatch(/start again|try again|send the prompt again/);
  expect(answer.headers["x-should-retry"], answer.body).toBe(/has not answered yet|not there yet/.test(answer.body) ? undefined : "false");
}

/** Asks for each model in turn, expecting every one refused for `why`. */
async function expectEveryModelRefused(port: number, why: string): Promise<void> {
  for (const model of EVERY_MODEL) expectRefused(await sent(port, { path: "/v1/messages", body: asking(model) }), why);
}

/** Every line the loader's log holds, readable once the run stopped and its writer wrote them. */
function loggedIn(home: Home): string {
  const files = readdirSync(home.base, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".log"));
  return files.map((file) => readFileSync(join(home.base, file), "utf8")).join("\n");
}

/** Writes `modelMap` as the proxy's settings file by hand, as an editor would, past the check a set makes. */
function storeByHand(home: Home, modelMap: unknown): void {
  const file = home.installs.find((install) => install.id === "claude-code-proxy")!.settings_file;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ routing: { modelMap } }));
}

/** The loader's ready record the run published: ready, or the refusal naming the plugin that did not start. */
function readyRecord(home: Home): Record<string, unknown> {
  return JSON.parse(readFileSync(join(home.processes, `${HOST_ID}.ready.json`), "utf8"));
}

function waited(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function listedIds(body: string): string[] {
  return JSON.parse(body).data.map((model: { id: string }) => model.id);
}

/** Answers once the proxy on `port` answers its health check. */
async function listening(port: number): Promise<void> {
  for (;;) {
    const answer = await sent(port, { method: "GET", path: "/health" }).catch(() => undefined);
    if (answer?.status === 200) return;
    await waited(20);
  }
}

/** What the test provider records of the calls made to it. */
interface CallProbe {
  turn(mode: string): void;
  offer(models: readonly string[]): void;
  readonly asks: number;
  readonly released: number;
  readonly releasedWhileReading: number;
  readonly cancelled: number;
  readonly handledTokens: readonly bigint[];
  readonly cancelledTokens: readonly bigint[];
  readonly handledMaxTokens: readonly (bigint | number | null)[];
  readonly handledAccounts: readonly (string | null)[];
  readonly listedFor: readonly string[];
  readonly handledModels: readonly string[];
  readonly handledHeaders: readonly (readonly string[])[];
}

interface Change {
  readonly port: number;
  readonly sentBeforeTheChange: boolean;
  readonly first: Promise<Answer>;
  readonly second: Answer;
}

/**
 * Starts zeta at once and zulu 600 ms later unless its settings delay it otherwise, sends a first `/v1/models` while
 * only zeta is offered, and a second once zulu is, which changes the list.
 */
async function changedDuringARound(zeta: Record<string, unknown>, zulu: Record<string, unknown>, chosen?: Record<string, unknown>): Promise<Change> {
  const port = await freePort();
  let activated = false;
  // Ids that sort after the proxy's: runtime activates in that order, so the proxy listens before they activate.
  const run = started([
    proxyInstall(port, chosen),
    providerInstall("zeta", "plain", zeta),
    providerInstall("zulu", "plain", { model: "claude-haiku-4-5", activateDelay: "600", ...zulu }),
  ]).then((running) => {
    activated = true;
    return running;
  });
  await listening(port);
  await waited(100);
  const sentBeforeTheChange = !activated;
  const first = sent(port, { method: "GET", path: "/v1/models" });
  await run;
  const second = await sent(port, { method: "GET", path: "/v1/models" });
  return { port, sentBeforeTheChange, first, second };
}

function providerInstall(id: string, mode: string, settings: Record<string, unknown> = {}): Install {
  const manifest = {
    contracts: { [`weivel.${LANGUAGE}`]: 1, "forebay.connector": 1, "weivel.config": 1, [`${id}:probe`]: 1 },
    importName: id,
    id,
    version: "1.0.0",
    language: LANGUAGE,
    entry: "index.js",
    capabilities: { provides: ["forebay.connector"] },
    services: { consumes: ["weivel.config"], provides: [`${id}:probe`] },
    config: { defaults: {} },
  };
  return { manifest, bundle: providerBundle, settings: { mode, plugin: id, name: id, model: MODEL, ...settings } };
}

/** A provider of a layer in another language, which this run of the typescript layer alone never reaches. */
function farProviderInstall(): Install {
  const install = providerInstall("far", "plain");
  return { ...install, manifest: { ...install.manifest, language: "c", contracts: { ...(install.manifest.contracts as object), "weivel.c": 1 } } };
}

/** Writes what a window's launch notes of the session: where the c layer listens and what became of it. */
function noteLayer(home: Home, repair: Record<string, unknown>): void {
  const wire = join(dirname(home.processes), "wire");
  mkdirSync(wire, { recursive: true });
  writeFileSync(join(wire, `${HOST_ID}.json`), JSON.stringify({ secret: "0".repeat(64), endpoints: { c: join(home.base, "c.sock") }, repairs: { c: repair } }));
}

const LATE = "is still starting";

/** The repair of a layer that is late, which a window that watches renews. */
function late(): Record<string, unknown> {
  const now = Date.now();
  return { state: "again", text: "the window was told", why: LATE, due: now, started: now, until: now + RUN_BOUND };
}

/** Every request that carries a prompt or asks for models. */
const EVERY_ASKING = [
  { path: "/v1/messages", body: MESSAGES },
  { path: "/v1/messages", body: STREAMED_MESSAGES },
  { path: "/v1/messages/count_tokens", body: MESSAGES },
  { path: "/v1/messages/batches", body: JSON.stringify({ requests: [] }) },
  { path: "/v1/messages", body: "no json" },
  { method: "GET", path: "/v1/models" },
  { method: "GET", path: `/v1/models/${MODEL}` },
];

/** Has alpha be enabled and not installed as the session began, as after a cleared cache. */
function withoutAlphasBundle(home: Home): void {
  rmSync(home.installs.find(({ id }) => id === "alpha")!.bundle, { recursive: true });
  const file = join(dirname(home.processes), "wire", `${HOST_ID}.plugins`);
  const { planned } = JSON.parse(readFileSync(file, "utf8"));
  delete planned.alpha;
  writeFileSync(file, JSON.stringify({ planned, missing: { alpha: true } }));
}

/** The file the session's secret is in, as a launch reads it. */
function entryFileOf(home: Home): string {
  return join(home.processes, "..", "wire", `${HOST_ID}.entry`);
}

function entryOf(home: Home): string {
  return readFileSync(entryFileOf(home), "utf8");
}

/** Puts a folder where the runtime writes the port it moves a taken one to, so the proxy meets the taken one itself. */
function keepsNoPort(home: Home): void {
  mkdirSync(join(home.base, "application", "config", "access", "claude-code-proxy.json", "in the way"), { recursive: true });
}

function settingsOf(home: Home): string {
  return join(home.base, "portable", "settings.json");
}

/** Switches a plugin on or off as its user does beside an open window. */
function switched(home: Home, id: string, enabled: boolean): void {
  const settings = JSON.parse(readFileSync(settingsOf(home), "utf8"));
  settings.plugins[id].enabled = enabled;
  writeFileSync(settingsOf(home), JSON.stringify(settings));
}

/** Stores settings of a plugin's own, which its next start reads. */
function setIn(home: Home, id: string, changed: Record<string, unknown>): void {
  const file = home.installs.find((install) => install.id === id)!.settings_file;
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...changed }));
}

/**
 * Notes that the user chose models, or takes the note away, beside the settings file the tests write the map in, as runtime
 * does when an interface stores a choice or that there is none.
 */
function noteChoice(home: Home, stands: boolean): void {
  const file = join(home.base, "application", "config", "settings.json");
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  settings.remembered = stands ? { "claude-code-proxy": { routing: { modelMap: true } } } : undefined;
  writeFileSync(file, JSON.stringify(settings));
}

/** Takes every model out, as an interface does. */
function takeOutAll(home: Home): void {
  storeByHand(home, {});
  noteChoice(home, false);
}

function disable(home: Home, id: string): void {
  switched(home, id, false);
}

/** Ends the front door and starts another for the same session, as whoever watches it does. */
async function replaced(run: Running): Promise<void> {
  await run.host.stop();
  const log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  running.push({ ...run, host: await startHost({ hostLibraryPath: run.home.runtime, arguments: [LANGUAGE, HOST_ID], log }) });
  running.splice(running.indexOf(run), 1);
}

async function started(installs: readonly Install[], prepared: (home: Home) => void = () => undefined): Promise<Running> {
  const home = await homeWith(installs);
  prepared(home);
  const logged: Logged[] = [];
  const log = {
    debug: (message: string) => logged.push({ level: "debug", message }),
    info: (message: string) => logged.push({ level: "info", message }),
    warn: (message: string) => logged.push({ level: "warn", message }),
    error: (message: string) => logged.push({ level: "error", message }),
  };
  askedWith((installs[0]!.settings.proxy as { port: number }).port, () => entryOf(home), String(installs[0]!.settings.upstream));
  const host = await startHost({ hostLibraryPath: home.runtime, arguments: [LANGUAGE, HOST_ID], log });
  const run = { home, host, logged };
  running.push(run);
  return run;
}

function blocked(port: number): Promise<void> {
  const server = createServer();
  blockers.push(server);
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
}

beforeAll(async () => {
  bundles = mkdtempSync(join(tmpdir(), "ccp-bundles-"));
  proxyBundle = await bundled(join(REPOSITORY, "test", "fixtures", "proxy", "index.ts"), join(bundles, "proxy"));
  providerBundle = await bundled(join(REPOSITORY, "test", "fixtures", "provider", "index.ts"), join(bundles, "provider"));
}, RUN_BOUND);

beforeEach(async () => {
  upstream = await fakeUpstream();
});

afterAll(() => rmSync(bundles, { recursive: true, force: true }));

afterEach(async () => {
  for (const run of running.splice(0).reverse()) {
    try {
      await run.host.stop();
    } finally {
      run.home.remove();
    }
  }
  for (const server of blockers.splice(0)) await new Promise((closed) => server.close(() => closed(undefined)));
  await upstream.close();
});

describe("claude-code-proxy under the host program, over runtime in a temporary home", () => {
  it("answers a plain reply from the provider", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "plain")]);

    const answer = await sent(port, { path: "/v1/messages", body: MESSAGES });

    expect(answer.status, answer.body).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({ type: "message", model: MODEL, content: [{ type: "text", text: "served by alpha" }] });
  }, RUN_BOUND);

  it("relays a streamed reply as Anthropic events", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "stream")]);

    const answer = await sent(port, { path: "/v1/messages", body: STREAMED_MESSAGES });

    expect(answer.status, answer.body).toBe(200);
    expect(answer.headers["content-type"]).toBe("text/event-stream");
    expect(answer.body).toContain("event: message_start");
    expect(answer.body).toContain("streamed by alpha");
    expect(answer.body).toContain("event: message_stop");
  }, RUN_BOUND);

  it("hands a connector the client's headers it asked for and no other, never one that carries a login", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "as-asked")]);
    const headers = { "x-asked": "1", cookie: "a=b", "x-claude-code-session-id": "s", "user-agent": "claude-cli/2.1" };

    const answer = await sent(port, { path: "/v1/messages", headers, body: MESSAGES });

    expect(answer.status, answer.body).toBe(200);
    expect(run.host.service<CallProbe>("alpha", "alpha:probe")?.handledHeaders).toEqual([["x-asked"]]);
  }, RUN_BOUND);

  it.each(["unknown-block", "unknown-answer"])("goes on to the next provider past an answer it does not know, %s, whose stream it lets go", async (mode) => {
    const port = await freePort();
    const run = await started([proxyInstall(port, chainOfBoth()), providerInstall("alpha", mode), providerInstall("beta", "stream")]);

    const answer = await sent(port, { path: "/v1/messages", body: STREAMED_MESSAGES });

    expect(answer.body).toContain("streamed by beta");
    expect(run.host.service<CallProbe>("alpha", "alpha:probe")?.released).toBe(1);
  }, RUN_BOUND);

  it("falls from a rate-limited first provider to the second", async () => {
    const port = await freePort();
    await started([proxyInstall(port, chainOfBoth()), providerInstall("alpha", "rate-limited"), providerInstall("beta", "plain")]);

    const answer = await sent(port, { path: "/v1/messages", body: MESSAGES });

    expect(answer.status, answer.body).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({ content: [{ type: "text", text: "served by beta" }] });
  }, RUN_BOUND);

  it("answers exhaustion with C's rate-limit reply, the reset named in the machine's zone", async () => {
    const zone = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      const port = await freePort();
      await started([proxyInstall(port, chainOfBoth()), providerInstall("alpha", "rate-limited"), providerInstall("beta", "rate-limited")]);

      const answer = await sent(port, { path: "/v1/messages", body: MESSAGES });

      expect(answer.status, answer.body).toBe(429);
      expect(answer.headers["x-upstream"]).toBe("alpha");
      expect(Number(answer.headers["retry-after"])).toBeGreaterThan(100);
      expect(JSON.parse(answer.body)).toMatchObject({ type: "error", error: { type: "rate_limit_error" } });
      expect(JSON.parse(answer.body).error.message).toMatch(/^You've hit your usage limit · resets at \d{1,2}:\d{2} (AM|PM) UTC$/);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  }, RUN_BOUND);

  it("passes a request no route serves through to the upstream, without the placeholder credential", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "plain")]);

    const answer = await sent(port, { method: "GET", path: "/api/oauth/profile?beta=true", headers: { authorization: "Bearer sk-ant-loader-proxy" } });

    expect(answer.status, answer.body).toBe(200);
    expect(answer.headers["x-upstream"]).toBe("fake");
    expect(upstream.received).toHaveLength(1);
    expect(upstream.received[0]).toMatchObject({ method: "GET", url: "/api/oauth/profile?beta=true", body: "" });
    expect(upstream.received[0]?.headers.authorization).toBeUndefined();
  }, RUN_BOUND);

  it.each([
    ["the whole placeholder", "Bearer sk-ant-loader-proxy"],
    ["the bare key", "sk-ant-loader-proxy"],
  ])("passes a request through without an x-api-key carrying %s", async (_form, key) => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "plain")]);

    const answer = await sent(port, { method: "GET", path: "/api/oauth/profile", headers: { "x-api-key": key } });

    expect(answer.status, answer.body).toBe(200);
    expect(upstream.received).toHaveLength(1);
    expect(upstream.received[0]?.headers["x-api-key"]).toBeUndefined();
  }, RUN_BOUND);

  it("passes a request through with an x-api-key that is not the placeholder", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "plain")]);

    await sent(port, { method: "GET", path: "/api/oauth/profile", headers: { "x-api-key": "sk-ant-own-key" } });

    expect(upstream.received[0]?.headers["x-api-key"]).toBe("sk-ant-own-key");
  }, RUN_BOUND);

  it("ends a stream that fails after bytes went out with an Anthropic error event", async () => {
    const port = await freePort();
    await started([proxyInstall(port, chainOfBoth()), providerInstall("alpha", "stream-fails"), providerInstall("beta", "plain")]);

    const answer = await sent(port, { path: "/v1/messages", body: STREAMED_MESSAGES });

    expect(answer.status, answer.body).toBe(200);
    expect(answer.body).toContain("partial");
    expect(answer.body).not.toContain("served by beta");
    expect(answer.body.trimEnd().split("\n\n").at(-1)).toMatch(/^event: error\ndata: .*"alpha broke mid stream"/s);
  }, RUN_BOUND);

  it("releases the provider's stream when the client goes away mid stream", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "hang")]);

    await abandonedAfterFirstBytes(port, { path: "/v1/messages", body: STREAMED_MESSAGES });

    const probe = (): { released: number; releasedWhileReading: number } | undefined => run.host.service("alpha", "alpha:probe");
    expect(probe()?.released).toBe(0);
    await expect.poll(() => probe()?.released, { timeout: 5_000 }).toBe(1);
    expect(probe()?.releasedWhileReading).toBe(0);
  }, RUN_BOUND);

  it("cancels the provider's pending call by its token when the client goes away", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "hang-handle")]);
    const probe = (): CallProbe | undefined => run.host.service("alpha", "alpha:probe");

    const request = pending(port, { path: "/v1/messages", body: MESSAGES });
    await expect.poll(() => probe()?.handledTokens.length, { timeout: 10_000 }).toBe(1);
    expect(probe()?.cancelled).toBe(0);
    await request.abandon();

    await expect.poll(() => probe()?.cancelled, { timeout: 5_000 }).toBe(1);
    expect(typeof probe()?.handledTokens[0]).toBe("bigint");
    expect(probe()?.cancelledTokens).toEqual(probe()?.handledTokens);
  }, RUN_BOUND);

  it.each([
    ["while its stream's next waits", "hang-next"],
    ["between the events of its stream", "endless"],
  ])("cancels a call %s when the client goes away, and then releases the stream", async (_when, mode) => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", mode)]);
    const probe = (): CallProbe | undefined => run.host.service("alpha", "alpha:probe");

    await abandonedAfterFirstBytes(port, { path: "/v1/messages", body: STREAMED_MESSAGES });

    await expect.poll(() => probe()?.released, { timeout: 5_000 }).toBe(1);
    expect(probe()?.releasedWhileReading).toBe(0);
    expect(probe()?.cancelledTokens).toEqual(probe()?.handledTokens);
  }, RUN_BOUND);

  it("cancels a call whose stream has no event yet when the client goes away, and then releases the stream", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "hang-first-next")]);
    const probe = (): CallProbe | undefined => run.host.service("alpha", "alpha:probe");

    const request = pending(port, { path: "/v1/messages", body: STREAMED_MESSAGES });
    await expect.poll(() => probe()?.handledTokens.length, { timeout: 10_000 }).toBe(1);
    await waited(200);
    expect(probe()?.cancelled).toBe(0);
    await request.abandon();

    await expect.poll(() => probe()?.released, { timeout: 5_000 }).toBe(1);
    expect(probe()?.releasedWhileReading).toBe(0);
    expect(probe()?.cancelledTokens).toEqual(probe()?.handledTokens);
  }, RUN_BOUND);

  it("cancels no call whose stream it read to its end", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "stream")]);
    const probe = (): CallProbe | undefined => run.host.service("alpha", "alpha:probe");

    await sent(port, { path: "/v1/messages", body: STREAMED_MESSAGES });

    await expect.poll(() => probe()?.released, { timeout: 5_000 }).toBe(1);
    expect(probe()?.cancelled).toBe(0);
  }, RUN_BOUND);

  it("hands each call to a provider a token of its own", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain")]);
    const probe = (): CallProbe | undefined => run.host.service("alpha", "alpha:probe");

    await sent(port, { path: "/v1/messages", body: MESSAGES });
    await sent(port, { path: "/v1/messages", body: MESSAGES });

    const tokens = probe()?.handledTokens ?? [];
    expect(tokens).toHaveLength(2);
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(probe()?.cancelled).toBe(0);
  }, RUN_BOUND);

  it("hands a request naming no maximum the model's output limit, and keeps one the client named", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain", { output: "321" })]);
    const probe = (): CallProbe | undefined => run.host.service("alpha", "alpha:probe");

    await sent(port, { path: "/v1/messages", body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] }) });
    await sent(port, { path: "/v1/messages", body: MESSAGES });

    expect(probe()?.handledMaxTokens.map((limit) => (limit === null ? null : Number(limit)))).toEqual([321, 16]);
  }, RUN_BOUND);

  it("logs an answer C refuses once, counts it as failed and asks again after the usual pause", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "models-refused")]);
    const probe = run.host.service<{ asks: number }>("alpha", "alpha:probe")!;

    const listed = await sent(port, { method: "GET", path: "/v1/models" });
    const askedAtFirst = probe.asks;
    await waited(3_100);
    await sent(port, { path: "/v1/messages", body: MESSAGES });
    const askedAfterThePause = probe.asks;
    const health = await sent(port, { method: "GET", path: "/health" });
    await run.host.stop();

    expect(listed.status).toBe(200);
    expect(JSON.parse(listed.body)).toMatchObject({ data: [] });
    expect(health).toMatchObject({ status: 200, body: "ok" });
    expect([askedAtFirst, askedAfterThePause]).toEqual([1, 2]);
    expect(loggedIn(run.home).split("holds a NUL, so it cannot cross into C whole").length - 1).toBe(2);
  }, RUN_BOUND);

  it("makes a request arriving during an open round of the same providers wait for that round", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "410", { emptyUntilAsk: "2", modelsDelay: "500" })]);

    const before = await sent(port, { method: "GET", path: "/v1/models" });
    await waited(3_100);
    const refreshing = sent(port, { path: "/v1/messages", body: MESSAGES });
    await waited(150);
    const during = await sent(port, { method: "GET", path: "/v1/models" });

    expect(listedIds(before.body)).toEqual([]);
    expect(listedIds(during.body)).toEqual([MODEL]);
    expect((await refreshing).status).toBe(410);
  }, RUN_BOUND);

  it("lets a change during an open round supersede it, whose waiters then wait for the new round", async () => {
    const change = await changedDuringARound({ firstAskDelay: "2500", modelsDelay: "1700" }, { modelsDelay: "1800" });

    expect(change.sentBeforeTheChange).toBe(true);
    expect(listedIds(change.second.body)).toEqual([MODEL, "claude-haiku-4-5"]);
    expect(listedIds((await change.first).body)).toEqual([MODEL, "claude-haiku-4-5"]);
  }, RUN_BOUND);

  it("counts the answer a provider still owed the superseded round, asking it once", async () => {
    const change = await changedDuringARound({ firstAskDelay: "2500", firstAskModel: "claude-opus-4-1", modelsDelay: "300" }, { modelsDelay: "300" });
    await change.first;
    await waited(2_500);
    const after = await sent(change.port, { method: "GET", path: "/v1/models" });

    expect(change.sentBeforeTheChange).toBe(true);
    expect(listedIds(change.second.body)).toEqual(["claude-opus-4-1", "claude-haiku-4-5"]);
    expect(listedIds(after.body)).toEqual(["claude-opus-4-1", "claude-haiku-4-5"]);
  }, RUN_BOUND);

  it("counts the answer a provider owed a round its budget closed, while the next one waits for it", async () => {
    const change = await changedDuringARound({ firstAskDelay: "4000", firstAskModel: "claude-opus-4-1", modelsDelay: "300" }, { activateDelay: "2600", modelsDelay: "300" }, mapped({ haiku: "zulu/claude-haiku-4-5" }));
    const first = await change.first;
    await waited(1_800);
    const after = await sent(change.port, { method: "GET", path: "/v1/models" });
    const haiku = await sent(change.port, { path: "/v1/messages", body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }) });

    expect(change.sentBeforeTheChange).toBe(true);
    expect(listedIds(first.body)).toEqual([]);
    expect(listedIds(change.second.body)).toEqual(["claude-opus-4-1", "claude-haiku-4-5"]);
    expect(listedIds(after.body)).toEqual(["claude-opus-4-1", "claude-haiku-4-5"]);
    expect(haiku.status, haiku.body).toBe(200);
    expect(JSON.parse(haiku.body)).toMatchObject({ content: [{ type: "text", text: "served by zulu" }] });
  }, RUN_BOUND);

  it("settles a request waiting on an open round when the proxy deactivates, and starts no ask after", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain", { modelsDelay: "3000" })]);
    const probe = run.host.service<{ asks: number }>("alpha", "alpha:probe")!;

    const waiting = sent(port, { method: "GET", path: "/v1/models" }).then(
      () => "settled",
      () => "settled",
    );
    await expect.poll(() => probe.asks).toBe(1);
    await run.host.stop();
    const outcome = await Promise.race([waiting, waited(2_000).then(() => "hung")]);
    await waited(3_500);

    expect(outcome).toBe("settled");
    expect(probe.asks).toBe(1);
  }, RUN_BOUND);

  it("lists the whole catalog to two requests arriving together while the first round is open", async () => {
    const port = await freePort();
    const slow = { modelsDelay: "300" };
    await started([proxyInstall(port), providerInstall("alpha", "plain", slow), providerInstall("beta", "plain", { ...slow, model: "claude-haiku-4-5" })]);

    const answers = await Promise.all([sent(port, { method: "GET", path: "/v1/models" }), sent(port, { method: "GET", path: "/v1/models" })]);

    for (const answer of answers) {
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body).data.map((model: { id: string }) => model.id)).toEqual([MODEL, "claude-haiku-4-5"]);
    }
  }, RUN_BOUND);

  it("falls to the next provider when a stream fails before its first byte", async () => {
    const port = await freePort();
    await started([proxyInstall(port, chainOfBoth()), providerInstall("alpha", "stream-fails-first"), providerInstall("beta", "stream")]);

    const answer = await sent(port, { path: "/v1/messages", body: STREAMED_MESSAGES });

    expect(answer.status, answer.body).toBe(200);
    expect(answer.headers["content-type"]).toBe("text/event-stream");
    expect(answer.body).toContain("streamed by beta");
    expect(answer.body).not.toContain("event: error");
  }, RUN_BOUND);

  it("refuses a request carrying an Origin", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "plain")]);

    const answer = await sent(port, { path: "/v1/messages", headers: { origin: "http://example.org" }, body: MESSAGES });

    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body)).toMatchObject({ type: "error", error: { type: "loader_proxy_error" } });
  }, RUN_BOUND);

  it("refuses a body over C's limit with 413", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "plain")]);

    const answer = await sent(port, { path: "/v1/messages", body: "x".repeat(64 * 1024 * 1024 + 1) });

    expect(answer.status).toBe(413);
    expect(JSON.parse(answer.body)).toMatchObject({ type: "error", error: { type: "loader_proxy_error", message: expect.stringContaining("67108864") } });
  }, RUN_BOUND);

  it("answers a body that is no JSON object with 400", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "plain")]);

    const answer = await sent(port, { path: "/v1/messages", body: "[1, 2]" });

    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body)).toMatchObject({ type: "error", error: { type: "invalid_request_error" } });
  }, RUN_BOUND);

  it("with no provider installed, sends a messages request upstream as C's step answers", async () => {
    const port = await freePort();
    await started([proxyInstall(port, NOTHING_CHOSEN)]);

    const answer = await sent(port, { path: "/v1/messages", body: MESSAGES });

    expect(answer.status, answer.body).toBe(200);
    expect(answer.headers["x-upstream"]).toBe("fake");
    expect(upstream.received[0]).toMatchObject({ method: "POST", url: "/v1/messages", body: MESSAGES });
  }, RUN_BOUND);

  it("with no provider installed, sends a conversation upstream without the lines the user was told in it", async () => {
    const port = await freePort();
    await started([proxyInstall(port, NOTHING_CHOSEN)]);
    const line = { type: "text", text: "forebay: The provider of a model changed: Acme Inc. answers Big. Model now, which beta answered before. Put the model in a slot of the model map to keep it at one.\n\n" };
    const said = { type: "text", text: "hello" };
    const talk = (content: unknown[]): string => JSON.stringify({ ...JSON.parse(MESSAGES), messages: [{ role: "user", content: "hi" }, { role: "assistant", content }, { role: "user", content: "go on" }] });

    const answer = await sent(port, { path: "/v1/messages", body: talk([line, said]) });

    expect(answer.status, answer.body).toBe(200);
    expect(upstream.received[0]?.body).toBe(talk([said]));
  }, RUN_BOUND);

  it("with no provider installed, sends upstream the thinking nobody marked, and none that a provider left", async () => {
    const port = await freePort();
    await started([proxyInstall(port, NOTHING_CHOSEN)]);
    const own = { type: "thinking", thinking: "unsigned" };
    const empty = { type: "thinking", thinking: "unsigned", signature: "" };
    const ours = { type: "thinking", thinking: "a provider's", signature: "forebay:" };
    const said = { type: "text", text: "hello" };
    const talk = (content: unknown[]): string => JSON.stringify({ ...JSON.parse(MESSAGES), messages: [{ role: "user", content: "hi" }, { role: "assistant", content }, { role: "user", content: "go on" }] });

    expect((await sent(port, { path: "/v1/messages", body: talk([own, ours, empty, said]) })).status).toBe(200);

    expect(upstream.received[0]?.body).toBe(talk([own, empty, said]));
  }, RUN_BOUND);

  it("hands an answer's unsigned thinking on marked, and gives it back to the provider without the mark", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "thinks", { model: MODEL })]);
    const probe = run.host.service<CallProbe & { lastMessages: string; turn(mode: string): void }>("alpha", "alpha:probe")!;

    const { content } = JSON.parse((await sent(port, { path: "/v1/messages", body: MESSAGES })).body) as { content: unknown[] };
    expect(content).toEqual([{ type: "thinking", thinking: "let me see", signature: "forebay:" }, { type: "text", text: "served by alpha" }]);
    probe.turn("thinks-in-a-stream");
    const next = JSON.stringify({ ...JSON.parse(MESSAGES), messages: [{ role: "user", content: "hi" }, { role: "assistant", content }, { role: "user", content: "go on" }] });
    expect((await sent(port, { path: "/v1/messages", body: next })).body).toContain('"delta":{"type":"signature_delta","signature":"forebay:"}');

    expect(JSON.parse(probe.lastMessages)[1].content[0]).toMatchObject({ kind: 5, text: "let me see", signature: "" });
    expect(probe.lastMessages).not.toContain("forebay:");
  }, RUN_BOUND);

  it("with no provider installed, sends a messages request upstream without a placeholder x-api-key", async () => {
    const port = await freePort();
    await started([proxyInstall(port, NOTHING_CHOSEN)]);

    const answer = await sent(port, { path: "/v1/messages", headers: { "x-api-key": "Bearer sk-ant-loader-proxy" }, body: MESSAGES });

    expect(answer.status, answer.body).toBe(200);
    expect(upstream.received).toHaveLength(1);
    expect(upstream.received[0]?.headers["x-api-key"]).toBeUndefined();
  }, RUN_BOUND);

  it("falls to the chain's next provider when the first is gone", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, chainOfBoth()), providerInstall("alpha", "plain"), providerInstall("beta", "plain")]);

    end(run, "alpha");
    const answer = await sent(port, { path: "/v1/messages", body: MESSAGES });

    expect(answer.status, answer.body).toBe(200);
    expect(answer.body).toContain("served by beta");
  }, RUN_BOUND);

  it("lists the providers' models and answers health locally", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "plain")]);

    const listed = await sent(port, { method: "GET", path: "/v1/models" });
    const health = await sent(port, { method: "GET", path: "/health" });

    expect(listed.status).toBe(200);
    expect(JSON.parse(listed.body)).toMatchObject({ data: [{ id: MODEL, display_name: MODEL, provider: "alpha" }], first_id: MODEL, has_more: false });
    expect(health).toMatchObject({ status: 200, body: "ok" });
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it.each([
    ["without one", {}, {}],
    ["with the window the user set for it", { routing: { defaultContext: 128_000 } }, { max_input_tokens: 128_000 }],
  ])("lists a model whose provider stated no size %s, and one with its sizes as they are", async (_how, settings, sizes) => {
    const port = await freePort();
    const chosen = { routing: { ...(settings as { routing?: object }).routing, ...(mapped({ sonnet: `alpha/${MODEL}` }).routing as object) } };
    await started([proxyInstall(port, chosen), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { model: "small", context: "32768", output: "4096" })]);

    const listed = await sent(port, { method: "GET", path: "/v1/models" });
    const looked = await sent(port, { method: "GET", path: `/v1/models/${MODEL}` });

    const silent = { type: "model", id: MODEL, display_name: MODEL, created_at: expect.any(String), ...sizes, provider: "alpha" };
    expect(JSON.parse(listed.body).data).toEqual([silent, expect.objectContaining({ id: "small", max_input_tokens: 32_768, max_tokens: 4_096, provider: "beta" })]);
    expect(JSON.parse(looked.body)).toEqual(silent);
  }, RUN_BOUND);

  it("hands a request naming no maximum the default for a model whose provider stated no output limit", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain")]);

    await sent(port, { path: "/v1/messages", body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] }) });

    expect(run.host.service<CallProbe>("alpha", "alpha:probe")?.handledMaxTokens.map(Number)).toEqual([64_000]);
  }, RUN_BOUND);

  it("looks a model up as a message naming it is answered, one picked by its id and a tier nobody mapped among them", async () => {
    const port = await freePort();
    await started([proxyInstall(port, mapped({ opus: "alpha/small" })), providerInstall("alpha", "plain", { model: "small", context: "65536" }), providerInstall("beta", "plain", { model: "local-haiku" })]);
    const answering = async (id: string): Promise<string> => {
      const { body } = await sent(port, { method: "GET", path: `/v1/models/${id}` });
      return JSON.parse(body).id;
    };

    for (const id of ["opus", "sonnet", "claude-sonnet-4-5", "small", "haiku", "claude-haiku-4-5"]) expect(await answering(id), id).toBe("small");
    expect(await answering("local-haiku")).toBe("local-haiku");
    for (const id of ["haiku", "local-haiku"]) expect((await sent(port, { path: "/v1/messages", body: asking(id) })).body).toContain(id === "haiku" ? "served by alpha" : "served by beta");
  }, RUN_BOUND);

  it("answers C's 404 for a model id whose escape is malformed", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "plain")]);

    const looked = await sent(port, { method: "GET", path: "/v1/models/%E0%A4" });

    expect(looked.status, looked.body).toBe(404);
    expect(JSON.parse(looked.body)).toMatchObject({ type: "error", error: { type: "not_found_error" } });
  }, RUN_BOUND);

  it("refuses its activation in C's words when the port is already taken", async () => {
    const port = await freePort();
    await blocked(port);
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain")], keepsNoPort);

    expect(readyRecord(run.home)).toMatchObject({
      refused: expect.stringContaining(`claude-code-proxy is enabled but did not start: its activate threw: port ${port} on 127.0.0.1 is already in use, so the proxy cannot listen; fix: stop what listens on port ${port}`),
      fix: "fix or disable claude-code-proxy",
    });
    expect(readyRecord(run.home).refused).toContain("or choose a free one as proxy.port with claude-code-loader loader settings");
  }, RUN_BOUND);
});

/** A proxy that refuses every tunnel, answering which hosts it was asked for. */
async function refusingTunnels(): Promise<{ readonly url: string; readonly asked: string[] }> {
  const asked: string[] = [];
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", (head) => {
      asked.push(head.toString("latin1").split("\r\n")[0]!);
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    });
  });
  blockers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, asked };
}

describe("an answer of the upstream", () => {
  const PROFILE = { method: "GET", path: "/api/oauth/profile" };

  /** The proxy alone, which sends every request upstream. */
  async function bare(settings: Record<string, unknown> = NOTHING_CHOSEN): Promise<number> {
    const port = await freePort();
    await started([proxyInstall(port, settings)]);
    return port;
  }

  it("is handed on with every repeat of a name, each byte of a value and its body as it was sent", async () => {
    const port = await bare();
    const body = gzipSync("compressed");
    upstream.answersWith((response) => {
      response.writeHead(200, { "set-cookie": ["a=1", "b=2"], "x-name": Buffer.from("zo\u00eb", "utf8").toString("latin1"), "content-encoding": "gzip", "content-length": String(body.length) });
      response.end(body);
    });

    const answer = await sent(port, PROFILE);

    expect(answer.headers).toMatchObject({ "set-cookie": ["a=1", "b=2"], "content-encoding": "gzip", "content-length": String(body.length) });
    expect(Buffer.from(String(answer.headers["x-name"]), "latin1").toString("utf8")).toBe("zo\u00eb");
    expect(answer.body).toBe(body.toString("utf8"));
  }, RUN_BOUND);

  it("is handed on when it is a redirect, which nobody follows", async () => {
    const port = await bare();
    upstream.answersWith((response) => {
      response.writeHead(307, { location: "/elsewhere" });
      response.end();
    });

    expect(await sent(port, PROFILE)).toMatchObject({ status: 307, headers: { location: "/elsewhere" } });
    expect(upstream.received).toHaveLength(1);
  }, RUN_BOUND);

  it.each([
    ["before it began", (_response: ServerResponse): void => undefined],
    ["in the middle of it", (response: ServerResponse): void => void response.writeHead(200).write("begun")],
  ])("is ended at the upstream once the client goes away %s", async (_when, begin) => {
    const port = await bare();
    const ended = new Promise<void>((resolve) => {
      upstream.answersWith((response) => {
        response.once("close", () => resolve());
        begin(response);
      });
    });

    const request = pending(port, PROFILE);
    await vi.waitFor(() => expect(upstream.received).toHaveLength(1), ANSWER_BOUND);
    await waited(200);
    await request.abandon();

    await ended;
  }, RUN_BOUND);

  it("is broken off for the client when it breaks off", async () => {
    const port = await bare();
    upstream.answersWith((response) => {
      response.writeHead(200, { "content-length": "100" });
      response.write("begun", () => response.destroy());
    });

    await expect(sent(port, PROFILE)).rejects.toThrow();
  }, RUN_BOUND);

  it("is asked for through the proxy the environment names", async () => {
    const proxy = await refusingTunnels();
    vi.stubEnv("HTTPS_PROXY", proxy.url);
    vi.stubEnv("NO_PROXY", "");
    try {
      const port = await bare({ ...NOTHING_CHOSEN, upstream: "https://upstream.invalid" });

      const answer = await sent(port, PROFILE);
      expect(answer.status).toBe(502);
      expect(answer.body).toContain(`the proxy ${proxy.url}, named in the variable HTTPS_PROXY, refused`);
      expect(proxy.asked).toEqual(["CONNECT upstream.invalid:443 HTTP/1.1"]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, RUN_BOUND);

  it("says how a host in its own letters is written, when a setting names one", async () => {
    const port = await bare({ ...NOTHING_CHOSEN, upstream: "https://b\u00fccher.invalid" });

    const answer = await sent(port, { ...PROFILE, address: "https://b%C3%BCcher.invalid" });

    expect(answer.status).toBe(502);
    expect(answer.body).toContain("if https://xn--bcher-kva.invalid:443 is the server a setting names, write its host there in that form");
  }, RUN_BOUND);

  it("never repeats a login an upstream holds, which it refuses", async () => {
    const port = await bare({ ...NOTHING_CHOSEN, upstream: "http://someone:hidden@upstream.invalid" });

    const answer = await sent(port, PROFILE);

    expect(answer.status).toBe(500);
    expect(answer.body).toContain("the setting upstream holds no absolute http or https URL without a login");
    expect(answer.body).not.toMatch(/someone|hidden/);
  }, RUN_BOUND);

  it("may be silent for forty requests at once while a file is read and another is answered", async () => {
    const port = await bare();
    const silent: ServerResponse[] = [];
    upstream.answersWith((response, { url }) => {
      if (url === "/quick") response.end("quick");
      else silent.push(response.writeHead(200));
    });
    const waiting = Array.from({ length: 40 }, () => pending(port, PROFILE));
    try {
      await vi.waitFor(() => expect(silent).toHaveLength(40), ANSWER_BOUND);
      const begun = Date.now();
      await readFile(join(REPOSITORY, "plugin.json"));
      expect((await sent(port, { method: "GET", path: "/quick" })).body).toBe("quick");
      expect(Date.now() - begun).toBeLessThan(2_000);
    } finally {
      await Promise.all(waiting.map((request) => request.abandon()));
    }
  }, RUN_BOUND);
});

describe("what the proxy sends upstream", () => {
  it.each([
    ["only another model", CHOSEN_ELSEWHERE],
    ["only sonnet", mapped({ sonnet: `alpha/${MODEL}` })],
    ["only the default", mapped({ default: `alpha/${MODEL}` })],
    ["only fable", mapped({ fable: `alpha/${MODEL}` })],
    ["a slot in another case", mapped({ Sonnet: `alpha/${MODEL}` })],
    ["a slot of a whole id", mapped({ [MODEL]: `alpha/${MODEL}` })],
  ])("is no model once its provider is gone, with %s mapped", async (_what, settings) => {
    const port = await freePort();
    const run = await started([proxyInstall(port, settings), providerInstall("alpha", "plain")]);
    const served = await sent(port, { path: "/v1/messages", body: MESSAGES });

    end(run, "alpha");

    expect(served.body).toContain("served by alpha");
    await expectEveryModelRefused(port, "the provider alpha is not running, so nothing serves");
    expectRefused(await sent(port, { path: "/v1/messages", body: STREAMED_MESSAGES }), "the provider alpha is not running");
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it.each([
    ["sonnet", mapped({ sonnet: "alpha/m" })],
    ["default", mapped({ default: "alpha/m" })],
    ["fable", mapped({ fable: "alpha/m" })],
    ["Sonnet", mapped({ Sonnet: "alpha/m" })],
  ])("is no model with %s mapped to a provider that was never installed, which the log says once", async (_slot, settings) => {
    const port = await freePort();
    const run = await started([proxyInstall(port, settings)]);

    await expectEveryModelRefused(port, "the provider alpha is not running, so nothing serves");
    await run.host.stop();

    expect(upstream.received).toHaveLength(0);
    expect(loggedIn(run.home).split("no provider is running").length - 1).toBe(1);
  }, RUN_BOUND);

  it("is no model while another provider still runs", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { model: "other-model" })]);
    await sent(port, { path: "/v1/messages", body: MESSAGES });

    end(run, "alpha");

    await expectEveryModelRefused(port, "the provider alpha is not running, so nothing serves");
    expect((await sent(port, { path: "/v1/messages", body: asking("other-model") })).body).toContain("served by beta");
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it("is no model when the provider naming the tiers is gone, since the user's slot still serves", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, mapped({ fable: `alpha/${MODEL}` })), providerInstall("alpha", "plain"), providerInstall("claude-code-provider", "plain", { model: "claude-fable-5" })]);
    const before = await sent(port, { path: "/v1/messages", body: asking("claude-fable-5-1") });

    end(run, "claude-code-provider");

    expect(before.body).toContain("served by alpha");
    for (const model of EVERY_MODEL.filter((one) => one !== PICKED)) expect((await sent(port, { path: "/v1/messages", body: asking(model) })).body).toContain("served by alpha");
    expectRefused(await sent(port, { path: "/v1/messages", body: asking(PICKED) }), `so nothing serves ${PICKED}`);
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it("is no model of a provider that came and went before the first request", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain")]);

    end(run, "alpha");

    await expectEveryModelRefused(port, "is not running, so nothing serves");
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it.each([
    ["only another model", CHOSEN_ELSEWHERE, "the provider alpha has not answered"],
    ["sonnet", mapped({ sonnet: `alpha/${MODEL}` }), "the provider alpha has not answered"],
  ])("is no model of a provider that has not answered, which is served once it did, with %s mapped", async (_what, settings, why) => {
    const port = await freePort();
    const run = await started([proxyInstall(port, settings), providerInstall("alpha", "plain", { modelsHeld: "on" })]);

    const sonnet = await sent(port, { path: "/v1/messages", body: MESSAGES });
    const haiku = await sent(port, { path: "/v1/messages", body: asking("claude-haiku-4-5") });
    expectRefused(sonnet, why);
    expectRefused(haiku, why);

    run.host.service<{ answer(): void }>("alpha", "alpha:probe")!.answer();

    await expect.poll(async () => (await sent(port, { path: "/v1/messages", body: MESSAGES })).body, { timeout: ANSWER_BOUND }).toContain("served by alpha");
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it.each([
    ["only another model", CHOSEN_ELSEWHERE, "the provider alpha has not answered"],
    ["sonnet", mapped({ sonnet: `alpha/${MODEL}` }), "the provider alpha has not answered"],
  ])("is no model of a provider whose models are refused, which is the user's to end after ten seconds, with %s mapped", async (_what, settings, why) => {
    const wall = Date.now;
    let setBack = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => wall() - setBack);
    const port = await freePort();
    await started([proxyInstall(port, settings), providerInstall("alpha", "models-refused")]);

    const first = await sent(port, { path: "/v1/messages", body: MESSAGES });
    await expectEveryModelRefused(port, why);
    await waited(10_000);
    setBack = 60_000;
    const last = await sent(port, { path: "/v1/messages", body: MESSAGES }).finally(() => clock.mockRestore());

    expectRefused(first, `${why} yet`);
    expectRefused(last, `${why} which models it serves`);
    expect(last.body).toContain("see why in the log");
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it.each([
    ["only another model", CHOSEN_ELSEWHERE, `alpha:${MODEL}`],
    ["sonnet", mapped({ sonnet: `alpha/${MODEL}` }), "claude-sonnet-4-5-20250929"],
  ])("is no reason to wait for a provider that has not answered when it is known who is meant, with %s mapped", async (_what, settings, model) => {
    const port = await freePort();
    const run = await started([proxyInstall(port, settings), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { model: "other-model", modelsDelay: "1500" })]);
    const probe = run.host.service<{ firstAskedAt: number }>("beta", "beta:probe")!;

    const begun = Date.now();
    const served = await sent(port, { path: "/v1/messages", body: asking(model) });
    const took = Date.now() - begun;
    const other = await sent(port, { path: "/v1/messages", body: asking("other-model") });

    expect(served.body).toContain("served by alpha");
    expect(took).toBeLessThan(1_000);
    expect(other.body).toContain("served by beta");
    expect(Date.now() - probe.firstAskedAt).toBeGreaterThan(1_400);
  }, RUN_BOUND);

  it("has a slot nobody filled wait for a provider that has not answered before one stands in for it", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { modelsDelay: "2500" })]);

    const begun = Date.now();
    const served = await sent(port, { path: "/v1/messages", body: MESSAGES });

    expect(served.body).toContain("served by alpha");
    expect(Date.now() - begun).toBeGreaterThan(1_000);
  }, RUN_BOUND);

  it("waits for a provider that may offer the model too when neither the id nor the map says who is meant", async () => {
    const port = await freePort();
    const model = "plain-large";
    await started([proxyInstall(port), providerInstall("alpha", "plain", { model }), providerInstall("beta", "plain", { model, modelsDelay: "1500" })]);

    expectRefused(await sent(port, { path: "/v1/messages", body: asking(model) }), `pick alpha:${model} or beta:${model} with /model`);
  }, RUN_BOUND);

  it("is no reason to refuse a provider that takes five seconds to answer while requests keep coming", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain", { modelsDelay: "5000" })]);
    const probe = run.host.service<{ asks: number }>("alpha", "alpha:probe")!;

    const begun = Date.now();
    let answer = await sent(port, { path: "/v1/messages", body: MESSAGES });
    while (answer.status !== 200 && Date.now() - begun < 15_000) {
      expect(answer.body).toContain("has not answered yet");
      await waited(1_500);
      answer = await sent(port, { path: "/v1/messages", body: MESSAGES });
    }

    expect(answer.body).toContain("served by alpha");
    expect(Date.now() - begun).toBeLessThan(9_000);
    expect(probe.asks).toBe(1);
  }, RUN_BOUND);

  it("stays with the provider that served it until the user switches that one off, whose going the log tells once", async () => {
    const port = await freePort();
    const model = "plain-large";
    const run = await started([proxyInstall(port, chosenElsewhere("alpha", "none")), providerInstall("alpha", "plain", { model, firstAskModel: "plain-small" }), providerInstall("beta", "plain", { model })]);
    const ask = (): Promise<Answer> => sent(port, { path: "/v1/messages", body: asking(model) });

    const first = await ask();
    end(run, "beta");
    await waited(3_100);
    const held = await ask();
    disable(run.home, "beta");
    const later = [await ask(), await ask()];
    await run.host.stop();

    expect(first.body).toContain("served by beta");
    expect(held.status).toBe(503);
    expect(JSON.parse(held.body).error.message).toContain(`it served ${model} last, so nothing was sent to alpha, which offers it too: pick alpha:${model} with /model, or `);
    for (const answer of later) expect(answer.body).toContain("served by alpha");
    expect(loggedIn(run.home).split(`alpha serves ${model}, which beta served before`).length - 1).toBe(1);
  }, RUN_BOUND);

  it("is no model another provider offers while the one it is mapped to has not answered", async () => {
    const port = await freePort();
    await started([proxyInstall(port, mapped({ sonnet: "beta/other-model" })), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { model: "other-model", modelsDelay: "1000" })]);

    const answer = await sent(port, { path: "/v1/messages", body: MESSAGES });

    expect(answer.body).toContain("served by beta");
  }, RUN_BOUND);

  it("is a listing of models, a lookup and a body the proxy cannot read from a session with no provider and nothing mapped alone", async () => {
    const unreadable = JSON.stringify({ model: MODEL, max_tokens: 16, messages: [{ role: "user", content: "a\u0000b" }] });
    const asked = [
      { method: "GET", path: "/v1/models?limit=1000" },
      { method: "GET", path: `/v1/models/${MODEL}` },
      { path: "/v1/messages", body: unreadable },
      { path: "/v1/messages/count_tokens", body: unreadable },
    ];
    const bare = await freePort();
    const withProvider = await freePort();
    const withMap = await freePort();
    await started([proxyInstall(bare, NOTHING_CHOSEN)]);
    await started([proxyInstall(withProvider), providerInstall("alpha", "plain")]);
    await started([proxyInstall(withMap, mapped({ sonnet: `alpha/${MODEL}` }))]);

    for (const what of asked) expect((await sent(bare, what)).headers["x-upstream"], what.path).toBe("fake");
    const here = [];
    for (const port of [withProvider, withMap]) for (const what of asked) here.push((await sent(port, what)).status);

    expect(upstream.received.map(({ url }) => url)).toEqual(asked.map(({ path }) => path));
    expect(upstream.received[2]?.body).toBe(unreadable);
    expect(here).toEqual([200, 200, 400, 400, 200, 200, 400, 400]);
  }, RUN_BOUND);

  it("is no body and no text in a query, whatever the method and the path", async () => {
    const port = await freePort();
    await started([proxyInstall(port, mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "plain")]);
    const asked = [
      ...["GET", "HEAD", "DELETE", "OPTIONS"].map((method) => ({ method, path: "/v1/messages", headers: { "content-length": String(MESSAGES.length) }, body: MESSAGES })),
      { method: "GET", path: "/v1/messages", headers: { "transfer-encoding": "chunked" }, body: MESSAGES },
      { method: "GET", path: "/v1/messages?prompt=hi" },
      { path: "/%2576%31/%256dessages", body: MESSAGES },
      ...["/v1alpha/chat", "/chat/completions", "/", "/api/claude_cli_feedback", "/api/event_logging/batch", "/api/oauth/account/settings"].map((path) => ({ path, body: MESSAGES })),
    ];

    for (const what of asked) expect((await sent(port, what)).status, `${what.path} ${JSON.stringify(what)}`).toBe(400);

    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it("is nothing while a provider of the session is late, which each 503 names and Claude Code repeats", async () => {
    const port = await freePort();
    await started([proxyInstall(port), farProviderInstall()], (home) => noteLayer(home, late()));
    for (const asked of EVERY_ASKING) await sent(port, asked);
    const answer = await sent(port, { path: "/v1/messages", body: MESSAGES });
    expectRefused(answer, `the provider far is not there yet, as the c layer ${LATE}`);
    expect(answer.headers.connection).toBe("close");
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("is nothing after a provider of the session was given up, whose 503 says why and is not repeated", async () => {
    const port = await freePort();
    await started([proxyInstall(port, chosenElsewhere("far")), farProviderInstall()], (home) => noteLayer(home, { state: "away", cause: "given up", text: "the window was told", why: "ended 4 times" }));
    for (const asked of EVERY_ASKING) await sent(port, asked);
    const answer = await sent(port, { path: "/v1/messages", body: MESSAGES });
    expectRefused(answer, "the provider far is not running, as the c layer ended 4 times");
    expect(answer.headers.connection).not.toBe("close");
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("is nothing while it cannot be told how the session's providers stand", async () => {
    const port = await freePort();
    const { home } = await started([proxyInstall(port, chosenElsewhere("far")), farProviderInstall()], (home) => noteLayer(home, late()));
    writeFileSync(join(dirname(home.processes), "wire", `${HOST_ID}.json`), "{");
    for (const asked of EVERY_ASKING) await sent(port, asked);
    expectRefused(await sent(port, { path: "/v1/messages", body: MESSAGES }), "the provider far is not running, so nothing serves claude-sonnet-4-5");
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it.each([
    ["written in the proxy's language", () => providerInstall("alpha", "plain"), "alpha", {}],
    ["of another layer", () => farProviderInstall(), "far", {}],
    ["that has not answered yet", () => providerInstall("alpha", "plain", { modelsDelay: "60000" }), "alpha", {}],
  ])("is nothing after a provider %s was disabled and the front door replaced", async (_which, provider, id) => {
    const port = await freePort();
    const run = await started([proxyInstall(port, chosenElsewhere(id)), provider()], (home) => noteLayer(home, late()));
    disable(run.home, id);
    await replaced(run);
    for (const asked of EVERY_ASKING) await sent(port, asked);
    expectRefused(await sent(port, { path: "/v1/messages", body: MESSAGES }), `the provider ${id} is not running, as it was disabled while this session was open`);
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("is nothing while the provider the user chose is enabled and not installed, nor once it is disabled", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain")], withoutAlphasBundle);
    expectRefused(await sent(port, { path: "/v1/messages", body: MESSAGES }), "the provider alpha is not running, so nothing serves claude-sonnet-4-5");
    disable(run.home, "alpha");
    expectRefused(await sent(port, { path: "/v1/messages", body: MESSAGES }), "nothing serves claude-sonnet-4-5");
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("is served by the provider that runs while another is late", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "plain"), farProviderInstall()], (home) => noteLayer(home, late()));
    expect((await sent(port, { path: "/v1/messages", body: MESSAGES })).status).toBe(200);
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("is everything again in a session started without the provider", async () => {
    const first = await freePort();
    const withAlpha = await started([proxyInstall(first), providerInstall("alpha", "plain")]);
    await sent(first, { path: "/v1/messages", body: MESSAGES });
    await withAlpha.host.stop();
    const second = await freePort();
    await started([proxyInstall(second, NOTHING_CHOSEN)]);

    const answer = await sent(second, { path: "/v1/messages", body: MESSAGES });

    expect(answer.headers["x-upstream"], answer.body).toBe("fake");
  }, RUN_BOUND);

  it("is nothing while the stored map cannot be read, unless no provider is there that it can be meant for", async () => {
    const damaged = (home: Home): void => storeByHand(home, { sonnet: { provider: "alpha", model: MODEL } });
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "plain")], damaged);
    expectRefused(await sent(port, { path: "/v1/messages", body: MESSAGES }), "no request is routed, since the stored model map routing.modelMap holds sonnet as no list");
    expectRefused(await sent(port, { path: "/v1/messages/count_tokens", body: MESSAGES }), "no request is routed");
    expect(upstream.received).toHaveLength(0);

    const alone = await freePort();
    await started([proxyInstall(alone)], damaged);
    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) expect((await sent(alone, { path, headers: LOGIN, body: MESSAGES })).headers["x-upstream"], path).toBe("fake");
  }, RUN_BOUND);

  it("serves a slot no tier names from the provider the user chose for it", async () => {
    const port = await freePort();
    await started([proxyInstall(port, mapped({ fable: "beta/other-model", sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { model: "other-model" })]);

    const fable = await sent(port, { path: "/v1/messages", body: asking("claude-fable-5") });
    const sonnet = await sent(port, { path: "/v1/messages", body: MESSAGES });

    expect(fable.body).toContain("served by beta");
    expect(sonnet.body).toContain("served by alpha");
  }, RUN_BOUND);

  it.each([
    ["only another model", CHOSEN_ELSEWHERE],
    ["sonnet", mapped({ sonnet: `alpha/${MODEL}` })],
  ])("is no prompt sent to another path, with %s mapped", async (_what, settings) => {
    const port = await freePort();
    const run = await started([proxyInstall(port, settings), providerInstall("alpha", "plain")]);
    const served = ["/v1/messages/", "/v1//messages", "/v1/./messages", "/v1/%6dessages"];
    const refused = ["/v1/messages/batches", "/v1/complete", "/v1/v1/messages", "/v1/files"];

    const count = await sent(port, { path: "/v1/messages/count_tokens?beta=true", body: MESSAGES });
    for (const path of served) expect((await sent(port, { path, body: MESSAGES })).body, path).toContain("served by alpha");
    for (const path of refused) expect(await sent(port, { path, body: MESSAGES }), path).toMatchObject({ status: 400, body: expect.stringContaining("invalid_request_error") });
    end(run, "alpha");
    for (const path of [...served, "/v1/messages/count_tokens"]) expectRefused(await sent(port, { path, body: MESSAGES }), "the provider alpha is not running");
    for (const path of refused) expect((await sent(port, { path, body: MESSAGES })).status, path).toBe(400);
    await run.host.stop();

    expect(count.status, count.body).toBe(200);
    expect(JSON.parse(count.body).input_tokens).toBeGreaterThan(8);
    expect(loggedIn(run.home)).toContain(`the tokens of a request for ${MODEL} are estimated here`);
    expect(upstream.received).toHaveLength(0);
  }, RUN_BOUND);

  it("is every path as it came in a session with no provider and nothing mapped", async () => {
    const port = await freePort();
    await started([proxyInstall(port, NOTHING_CHOSEN)]);
    const paths = ["/v1/messages", "/v1/messages/", "/v1//messages", "/v1/messages/count_tokens", "/v1/messages/batches", "/v1/complete"];

    for (const path of paths) expect((await sent(port, { path, body: MESSAGES })).headers["x-upstream"], path).toBe("fake");

    expect(upstream.received.map(({ body }) => body)).toEqual(paths.map(() => MESSAGES));
  }, RUN_BOUND);

  it.each([
    ["of 0 bytes", "", { "content-length": "0" }],
    ["of 1 byte", "x", { "content-length": "1" }],
    ["of 3 MiB", "x".repeat(3 * 1024 * 1024), { "content-length": String(3 * 1024 * 1024) }],
    ["of 3 MiB that came in chunks", "x".repeat(3 * 1024 * 1024), { "transfer-encoding": "chunked" }],
  ] as [string, string, Record<string, string>][])("is a body %s with its own length and the login beside it", async (_size, body, framing) => {
    const port = await freePort();
    await started([proxyInstall(port, NOTHING_CHOSEN)]);
    const login = { authorization: "Bearer the-users-own", cookie: "a=b; c=d", "x-api-key": "the-users-key" };

    for (const method of ["POST", "PATCH", "DELETE"]) expect((await sent(port, { method, path: "/v1/messages", headers: { ...login, ...framing }, body })).status).toBe(200);

    expect(upstream.received.map(({ body: arrived }) => arrived === body)).toEqual([true, true, true]);
    for (const { headers } of upstream.received) {
      expect(headers).toMatchObject({ ...login, "content-length": String(body.length), host: new URL(upstream.url).host });
      expect(headers["transfer-encoding"]).toBeUndefined();
    }
  }, RUN_BOUND);

  it("is a DELETE without a body and a length", async () => {
    const port = await freePort();
    await started([proxyInstall(port, NOTHING_CHOSEN)]);

    expect((await sent(port, { method: "DELETE", path: "/v1/messages" })).status).toBe(200);

    expect(upstream.received.map(({ body, headers }) => [body, headers["content-length"], headers["transfer-encoding"]])).toEqual([["", undefined, undefined]]);
  }, RUN_BOUND);

  it("is no body of a GET or a HEAD, which goes without one", async () => {
    const port = await freePort();
    await started([proxyInstall(port, NOTHING_CHOSEN)]);

    const framings: Record<string, string>[] = [{ "content-length": String(MESSAGES.length) }, { "transfer-encoding": "chunked" }];

    for (const method of ["GET", "HEAD"]) {
      for (const headers of framings) expect((await sent(port, { method, path: "/v1/models", headers, body: MESSAGES })).status).toBe(200);
      expect((await sent(port, { method, path: "/v1/models" })).status).toBe(200);
    }

    expect(upstream.received.map(({ body }) => body)).toEqual(["", "", "", "", "", ""]);
    for (const { headers } of upstream.received) expect([headers["content-length"], headers["transfer-encoding"]]).toEqual([undefined, undefined]);
  }, RUN_BOUND);

  it("names no login in the answer and the log when it cannot be reached", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, NOTHING_CHOSEN)]);
    upstream.answersWith((response) => response.destroy());

    const answer = await sent(port, { path: "/v1/messages", headers: { authorization: "Bearer the-users-own", cookie: "the-users-own", "x-api-key": "the-users-own" }, body: MESSAGES });

    expect(upstream.received[0]?.headers).toMatchObject({ authorization: "Bearer the-users-own", cookie: "the-users-own", "x-api-key": "the-users-own" });
    expect(answer.status).toBe(502);
    await run.host.stop();
    expect(JSON.stringify(answer) + loggedIn(run.home) + JSON.stringify(run.logged)).not.toContain("the-users-own");
  }, RUN_BOUND);

  it("is what carries no prompt in every session", async () => {
    const port = await freePort();
    await started([proxyInstall(port, mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "plain")]);

    const hello = await sent(port, { method: "HEAD", path: "/api/hello" });
    const read = await sent(port, { method: "GET", path: "/api/oauth/profile" });

    expect(hello.headers["x-upstream"]).toBe("fake");
    expect(read.headers["x-upstream"]).toBe("fake");
  }, RUN_BOUND);
});

const OPUS = "claude-opus-4-5";
const LOGIN = { authorization: "Bearer the-users-own", "user-agent": "claude-cli/2.1", "anthropic-beta": "a,b" };
const OWN_LOGIN = { ownLogin: true };
const ALPHA = { provider: "alpha", model: MODEL };

/** Written as no encoder of ours would, so a body read and written again shows. */
const OWN_BODY = `{ "model" : "${OPUS}",\n "max_tokens":16, "n":1.0e1, "messages" : [ {"role":"user","content":"h\\u0069"} ] }`;

function chained(slots: Record<string, unknown[]>): Record<string, unknown> {
  return { routing: { modelMap: slots } };
}

function limitedUntil(milliseconds: number): (response: ServerResponse) => void {
  return (response) => {
    response.writeHead(429, { "content-type": "application/json", "anthropic-ratelimit-unified-reset": String(milliseconds / 1000), "x-own": "yes" });
    response.end('{"type":"error", "error":{"type":"rate_limit_error","message":"limited"}}');
  };
}

/** What a window of Claude Code sends for a prompt, with the line it is told of a refused login once. */
const WINDOW = { ...LOGIN, "user-agent": "claude-cli/2.1.355 (external, cli)", "x-claude-code-session-id": "one" };
const TALK = JSON.stringify({ model: OPUS, max_tokens: 16, stream: true, tools: [{ name: "Read", input_schema: { type: "object" } }], messages: [{ role: "user", content: "hi" }] });
const REFUSED_LINE = "forebay: Your own login was refused, so another model answers until you sign in again: type /login.";

function refusing(...logins: string[]): (response: ServerResponse) => void {
  return (response) => void response.writeHead(logins.includes(response.req.headers.authorization ?? "") ? 401 : 200, { "x-own": "yes" }).end("{}");
}

/** Who answered a window's prompt, and whether the answer began with the line. */
function answeredBy({ status, headers, body }: Answer): string {
  const who = status === 200 && headers["x-own"] !== "yes" ? "alpha" : `own ${status}`;
  return body.includes(REFUSED_LINE) ? `${who}, told` : who;
}

function served(answer: Answer): string {
  return answer.status === 200 ? JSON.parse(answer.body).content?.[0]?.text ?? "the upstream" : `${answer.status}`;
}

describe("a provider the user switches off while windows are open", () => {
  const REFUSAL = "the provider alpha is switched off, so nothing serves claude-sonnet-4-5: switch it on again or choose another model in the interface, which claude-code-loader opens";
  const ask = async (port: number, body = MESSAGES): Promise<Answer> => sent(port, { path: "/v1/messages", body });
  const probeOf = (run: Running): CallProbe => run.host.service<CallProbe>("alpha", "alpha:probe")!;

  it("gets no prompt from that moment on, nor does the upstream, and serves at once when it is switched on again", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain")]);
    expect((await ask(port)).status).toBe(200);
    disable(run.home, "alpha");
    for (const asked of EVERY_ASKING) await sent(port, asked);
    const refused = await ask(port);
    expect(refused).toMatchObject({ status: 503, headers: { "x-should-retry": "false" } });
    expect(JSON.parse(refused.body).error.message).toBe(REFUSAL);
    expect(listedIds((await sent(port, { method: "GET", path: "/v1/models" })).body)).toEqual([]);
    expect(probeOf(run).handledTokens).toHaveLength(1);
    expect(upstream.received).toEqual([]);

    switched(run.home, "alpha", true);
    expect((await ask(port)).status).toBe(200);
  }, RUN_BOUND);

  it("is passed over for the next target of an order", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, chainOfBoth()), providerInstall("alpha", "plain"), providerInstall("beta", "plain")]);
    expect((await ask(port)).body).toContain("served by alpha");
    disable(run.home, "alpha");
    expect((await ask(port)).body).toContain("served by beta");
    switched(run.home, "alpha", true);
    expect((await ask(port)).body).toContain("served by alpha");
  }, RUN_BOUND);

  it("is known by its plugin, whatever name it answers, and refused by the name the user maps", async () => {
    const port = await freePort();
    const named = { name: "another-name" };
    const target = { provider: "another-name", model: MODEL };
    const run = await started([proxyInstall(port, chained({ sonnet: [target] })), providerInstall("test-provider", "plain", named), providerInstall("beta", "plain", { model: "beta-large" })]);
    const other = run.host.service<CallProbe>("test-provider", "test-provider:probe")!;
    expect((await ask(port)).body).toContain("served by another-name");
    disable(run.home, "test-provider");
    const refused = await ask(port);
    expect(refused.status).toBe(503);
    expect(JSON.parse(refused.body).error.message).toBe(REFUSAL.replace("alpha", "another-name"));
    storeByHand(run.home, { sonnet: [target, { provider: "beta", model: "beta-large" }] });
    expect((await ask(port)).body).toContain("served by beta");
    expect(other.handledTokens).toHaveLength(1);
    switched(run.home, "test-provider", true);
    expect((await ask(port)).body).toContain("served by another-name");
  }, RUN_BOUND);

  it("is not mistaken for another plugin that answers its name", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("beta", "plain", { name: "alpha" }), providerInstall("alpha", "plain", { name: "third", model: "third-large" })]);
    disable(run.home, "alpha");
    expect((await ask(port)).body).toContain("served by alpha");
  }, RUN_BOUND);

  it("ends an answer that is running as it is", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "hang")]);
    const running = ask(port, STREAMED_MESSAGES);
    while (probeOf(run).handledTokens.length === 0) await waited(5);
    disable(run.home, "alpha");
    const meanwhile = await ask(port, STREAMED_MESSAGES);
    expect(meanwhile.status).toBe(503);
    expect(await running).toMatchObject({ status: 200, body: expect.stringContaining("first") });
  }, RUN_BOUND);

  it("is not asked by a request that waited for another target while it was switched off", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, chained({ opus: [OWN_LOGIN, ALPHA] })), providerInstall("alpha", "plain")]);
    upstream.answersWith((response) => {
      disable(run.home, "alpha");
      response.writeHead(529).end("{}");
    });
    expect(await sent(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY })).toMatchObject({ status: 529, body: "{}" });
    expect(probeOf(run).handledTokens).toEqual([]);
  }, RUN_BOUND);

  it("stays as it was while the settings cannot be read, which the log says once", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain")]);
    const whole = readFileSync(settingsOf(run.home), "utf8");
    writeFileSync(settingsOf(run.home), whole.slice(0, 20));
    expect([(await ask(port)).status, (await ask(port)).status]).toEqual([200, 200]);
    writeFileSync(settingsOf(run.home), whole);
    disable(run.home, "alpha");
    expect((await ask(port)).status).toBe(503);
    writeFileSync(settingsOf(run.home), "");
    expect(JSON.parse((await ask(port)).body).error.message).toBe(REFUSAL);
    rmSync(settingsOf(run.home));
    expect((await ask(port)).status).toBe(503);
    await run.host.stop();
    expect(loggedIn(run.home).match(/so every provider stays switched on or off as it was/g)).toHaveLength(3);
  }, RUN_BOUND);
});

describe("a session in which the user has chosen no model", () => {
  const OPUS_NAMED = { model: "claude-opus-local" };
  const NO_CHOICE = "no model is chosen, and this window was opened without your Claude login: choose a model in the interface, which claude-code-loader opens, then send the prompt again, or sign in and open a new window";
  const ask = async (port: number, headers: Record<string, string> = LOGIN, model = OPUS): Promise<Answer> => sent(port, { path: "/v1/messages", headers, body: asking(model) });

  /** One with a model that is called like the one asked for, and one with none. */
  const PROVIDERS: Record<string, Record<string, unknown>> = { "with models": OPUS_NAMED, "with none": { emptyUntilAsk: "99" } };

  async function beside(provider: Record<string, unknown>, settings: Record<string, unknown> = NOTHING_CHOSEN, mode = "plain"): Promise<{ port: number; run: Running; handled: () => number }> {
    const port = await freePort();
    const run = await started([proxyInstall(port, settings), providerInstall("alpha", mode, provider)]);
    return { port, run, handled: () => run.host.service<CallProbe>("alpha", "alpha:probe")!.handledTokens.length };
  }

  it.each(Object.keys(PROVIDERS))("has the own login answer beside a provider %s, which gets nothing", async (which) => {
    const { port, handled } = await beside(PROVIDERS[which]!);
    const batch = JSON.stringify({ requests: [{ custom_id: "a", params: { model: OPUS } }] });
    const ways = [
      { path: "/v1/messages", body: OWN_BODY },
      { path: "/v1/messages/count_tokens", body: OWN_BODY },
      { path: "/v1/messages/batches", body: batch },
      { method: "GET", path: "/v1/models" },
      { method: "GET", path: `/v1/models/${OPUS}` },
    ];
    for (const way of ways) expect((await sent(port, { ...way, headers: LOGIN })).headers["x-upstream"], way.path).toBe("fake");
    expect(upstream.received.map(({ url }) => url)).toEqual(ways.map(({ path }) => path));
    expect(upstream.received[0]).toMatchObject({ headers: LOGIN, body: OWN_BODY });
    expect(handled()).toBe(0);
  }, RUN_BOUND);

  it.each(Object.keys(PROVIDERS))("sends nothing without a login beside a provider %s, and says how to choose", async (which) => {
    const { port, handled } = await beside(PROVIDERS[which]!);
    const without: Record<string, string>[] = [{}, { authorization: "Bearer sk-ant-loader-proxy" }];
    for (const headers of without) {
      expect(JSON.parse((await ask(port, headers)).body).error.message).toBe(NO_CHOICE);
      for (const path of ["/v1/messages/count_tokens", "/v1/messages/batches"]) expectRefused(await sent(port, { path, headers, body: OWN_BODY }), "no model is chosen");
    }
    expect(upstream.received).toEqual([]);
    expect(handled()).toBe(0);
  }, RUN_BOUND);

  it("tells a window that asks for a provider's model what to do, which is a new window for a slot's name and another pick for a picked model", async () => {
    const { port, handled } = await beside(PROVIDERS["with models"]!);
    const refused = (model: string): string => `no model is chosen, so your Claude login answers, and ${model} is none of its models`;
    expectRefused(await ask(port, LOGIN, "opus"), `${refused("opus")}: open a new window`);
    expectRefused(await ask(port, LOGIN, "a-model-of-alpha"), `${refused("a-model-of-alpha")}: pick one of them with /model, then send the prompt again`);
    expect(upstream.received).toEqual([]);
    expect(handled()).toBe(0);
  }, RUN_BOUND);

  it("follows with the next prompt of an open window once a model is chosen, and back once the last one is taken out", async () => {
    const { port, run, handled } = await beside(PROVIDERS["with models"]!);
    const CHOSEN = [{ provider: "alpha", model: "claude-opus-local" }];
    expect(served(await ask(port))).toBe("the upstream");
    storeByHand(run.home, { opus: CHOSEN });
    expect(served(await ask(port))).toBe("served by alpha");
    storeByHand(run.home, { opus: [] });
    expect(served(await ask(port))).toBe("the upstream");
    storeByHand(run.home, { haiku: CHOSEN });
    expect(served(await ask(port))).toBe("served by alpha");
    expect([upstream.received.length, handled()]).toEqual([2, 2]);
  }, RUN_BOUND);

  it("sends no prompt on to the login that a provider was asked for as the last choice was taken out", async () => {
    const { port, run } = await beside(OPUS_NAMED, chained({ opus: [{ provider: "alpha", model: "claude-opus-local" }] }), "hang-handle");
    const running = sent(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY });
    while (run.host.service<CallProbe>("alpha", "alpha:probe")!.handledTokens.length === 0) await waited(5);
    takeOutAll(run.home);
    expect((await running).status).toBeGreaterThanOrEqual(400);
    expect(upstream.received).toEqual([]);
    expect(served(await ask(port))).toBe("the upstream");
  }, RUN_BOUND);

  /** Claude Code sends a prompt again by itself after such an answer, but when a header forbids it. */
  const isRepeated = ({ status, headers }: Answer): boolean => headers["x-should-retry"] !== "false" && (status === 429 || status >= 500);

  it.each(["503", "529", "429", "rate-limited"])("has Claude Code send no prompt again that a provider answered %s after the last choice was taken out", async (failure) => {
    const { port, run } = await beside(OPUS_NAMED, chained({ opus: [{ provider: "alpha", model: "claude-opus-local" }] }), `late-${failure}`);
    const probe = run.host.service<CallProbe & { turn(mode: string): void }>("alpha", "alpha:probe")!;
    const asked = { path: "/v1/messages", headers: LOGIN, body: OWN_BODY };
    const running = sent(port, asked);
    while (probe.handledTokens.length === 0) await waited(5);
    takeOutAll(run.home);
    probe.turn("plain");
    const answer = await running;
    expect(answer.status, answer.body).toBe(failure === "rate-limited" ? 429 : Number(failure));
    if (isRepeated(answer)) await sent(port, asked);
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("sends a body that cannot be read to the login only when it names a model of the login's", async () => {
    const { port } = await beside(PROVIDERS["with models"]!);
    const unreadable = (model: string): string => JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "a\u0000b" }] });
    expect((await sent(port, { path: "/v1/messages", headers: LOGIN, body: unreadable("a-model-of-alpha") })).status).toBe(400);
    expect((await sent(port, { path: "/v1/messages", headers: LOGIN, body: '{"messages": [' })).status).toBe(400);
    expect(upstream.received).toEqual([]);
    expect(served(await sent(port, { path: "/v1/messages", headers: LOGIN, body: unreadable(OPUS) }))).toBe("the upstream");
  }, RUN_BOUND);

  it("sends nothing in the next session either once the models that were chosen are gone, until the user decides", async () => {
    const MISSING = "nothing was sent: the models you chose are missing from your settings, so choose them again or start with your own login. The interface, which claude-code-loader opens";
    const CHOSEN = { opus: [{ provider: "alpha", model: "claude-opus-local" }] };
    const { port, run } = await beside(OPUS_NAMED, chained(CHOSEN));
    const file = run.home.installs.find(({ id }) => id === "claude-code-proxy")!.settings_file;
    const whole = JSON.parse(readFileSync(file, "utf8"));
    noteChoice(run.home, true);
    const emptied = (): void => writeFileSync(file, JSON.stringify({ ...whole, routing: {} }));
    emptied();
    await replaced(run);
    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) expectRefused(await sent(port, { path, headers: LOGIN, body: OWN_BODY }), MISSING);
    expect(upstream.received).toEqual([]);
    writeFileSync(file, JSON.stringify({ ...whole, routing: { modelMap: CHOSEN } }));
    expect(served(await ask(port))).toBe("served by alpha");
    noteChoice(run.home, false);
    emptied();
    expect(served(await ask(port))).toBe("the upstream");
  }, RUN_BOUND);

  it("takes settings it cannot read for no missing choice, from the first prompt on, and goes on once they are repaired", async () => {
    const port = await freePort();
    const cut = '{"routing": {"modelMap": {"opus": [{"prov';
    const settingsOfProxy = (home: Home): string => home.installs.find(({ id }) => id === "claude-code-proxy")!.settings_file;
    let whole = "";
    const run = await started([proxyInstall(port, NOTHING_CHOSEN), providerInstall("alpha", "plain", OPUS_NAMED)], (home) => (whole = readFileSync(settingsOfProxy(home), "utf8")));
    expect(served(await ask(port))).toBe("the upstream");
    for (const damaged of [cut, undefined, JSON.stringify({ ...JSON.parse(whole), routing: 5 }), JSON.stringify({ ...JSON.parse(whole), routing: { modelMap: { opus: "alpha" } } })]) {
      if (damaged === undefined) rmSync(settingsOfProxy(run.home));
      else writeFileSync(settingsOfProxy(run.home), damaged);
      const refused = await ask(port);
      expectRefused(refused, "nothing was sent: ");
      expectRefused(await ask(port), "nothing was sent: ");
      writeFileSync(settingsOfProxy(run.home), whole);
      expect(served(await ask(port)), damaged).toBe("the upstream");
    }
    expect(upstream.received).toHaveLength(5);
    expect(run.host.service<CallProbe>("alpha", "alpha:probe")!.handledTokens).toEqual([]);
  }, RUN_BOUND);

  it("keeps the own login answering through damaged settings in a session of no provider at all", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, NOTHING_CHOSEN)]);
    expect(served(await ask(port))).toBe("the upstream");
    writeFileSync(run.home.installs[0]!.settings_file, "{");
    expect(served(await ask(port))).toBe("the upstream");
  }, RUN_BOUND);
});

describe("the model map the user changes while windows are open", () => {
  const BETA_MODEL = "beta-large";
  const BETA = { provider: "beta", model: BETA_MODEL };
  const ask = async (port: number, model = "sonnet", headers: Record<string, string> = {}): Promise<Answer> => sent(port, { path: "/v1/messages", headers, body: asking(model) });

  async function both(slots: Record<string, unknown[]>, mode = "plain"): Promise<{ port: number; run: Running }> {
    const port = await freePort();
    return { port, run: await started([proxyInstall(port, chained(slots)), providerInstall("alpha", mode), providerInstall("beta", "plain", { model: BETA_MODEL })]) };
  }

  it("counts from the next prompt, for the names a window asks by", async () => {
    const { port, run } = await both({ sonnet: [ALPHA], default: [ALPHA] });
    expect([served(await ask(port)), served(await ask(port, "default"))]).toEqual(["served by alpha", "served by alpha"]);
    storeByHand(run.home, { sonnet: [BETA], default: [ALPHA] });
    expect([served(await ask(port)), served(await ask(port, "default")), served(await ask(port, MODEL.replace("4-5", "9")))]).toEqual(["served by beta", "served by alpha", "served by beta"]);
    storeByHand(run.home, { sonnet: [BETA], default: [BETA] });
    expect(served(await ask(port, "default"))).toBe("served by beta");
  }, RUN_BOUND);

  it.each(["fable", "swift"])("leaves whoever asks by the name of the tier %s to the default once it is taken out", async (tier) => {
    const port = await freePort();
    const { modelMap } = chained({ sonnet: [ALPHA], [tier]: [BETA] }).routing as { modelMap: unknown };
    const routing = { modelMap, ...(tier === "swift" ? { tierOrder: ["opus", tier] } : {}) };
    const run = await started([proxyInstall(port, { routing }), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { model: BETA_MODEL })]);
    const everyName = [tier, `claude-${tier}-5-1`];
    for (const name of everyName) expect(served(await ask(port, name)), name).toBe("served by beta");
    const file = run.home.installs.find(({ id }) => id === "claude-code-proxy")!.settings_file;
    writeFileSync(file, JSON.stringify({ routing: { ...routing, modelMap: { sonnet: [ALPHA] } } }));
    for (const name of everyName) {
      expect(served(await ask(port, name)), name).toBe("served by alpha");
      expect((await sent(port, { method: "GET", path: `/v1/models/${name}` })).status, name).toBe(200);
    }
  }, RUN_BOUND);

  it("leaves an answer that is running as it is", async () => {
    const { port, run } = await both({ sonnet: [ALPHA] }, "hang");
    const running = sent(port, { path: "/v1/messages", body: JSON.stringify({ ...JSON.parse(asking("sonnet")), stream: true }) });
    while (run.host.service<CallProbe>("alpha", "alpha:probe")!.handledTokens.length === 0) await waited(5);
    storeByHand(run.home, { sonnet: [BETA] });
    expect(served(await ask(port))).toBe("served by beta");
    expect((await running).body).toContain("first");
  }, RUN_BOUND);

  it("stays as it was while its file cannot be read or holds no map, which the log says once", async () => {
    const { port, run } = await both({ sonnet: [BETA] });
    const file = run.home.installs.find(({ id }) => id === "claude-code-proxy")!.settings_file;
    storeByHand(run.home, { sonnet: [BETA] });
    const whole = readFileSync(file, "utf8");
    expect(served(await ask(port))).toBe("served by beta");
    for (const content of [whole.slice(0, 30), ""]) {
      writeFileSync(file, content);
      expect([served(await ask(port)), served(await ask(port))]).toEqual(["served by beta", "served by beta"]);
    }
    rmSync(file);
    expect(served(await ask(port))).toBe("served by beta");
    storeByHand(run.home, { sonnet: "beta" });
    expect([served(await ask(port)), served(await ask(port))]).toEqual(["served by beta", "served by beta"]);
    storeByHand(run.home, { sonnet: [ALPHA] });
    expect(served(await ask(port))).toBe("served by alpha");
    await run.host.stop();
    expect(loggedIn(run.home).match(/until then the models stay chosen as they were/g)).toHaveLength(2);
    expect(loggedIn(run.home).match(/the changed model map could not be derived/g)).toHaveLength(1);
  }, RUN_BOUND);

  it("sends the own login nothing once it is taken out, and only what may go there once it is chosen", async () => {
    const { port, run } = await both({ opus: [OWN_LOGIN], sonnet: [ALPHA] });
    expect(served(await ask(port, OPUS, LOGIN))).toBe("the upstream");
    storeByHand(run.home, { opus: [ALPHA], sonnet: [OWN_LOGIN] });
    expect(served(await ask(port, OPUS, LOGIN))).toBe("served by alpha");
    expect(served(await ask(port, "claude-sonnet-5-5", LOGIN))).toBe("the upstream");
    const named = await ask(port, "sonnet", LOGIN);
    expect(named.status).toBe(503);
    expect(named.body).toContain("this window was opened without it: open a new window, or map the model to another target");
    expect(upstream.received).toHaveLength(2);
  }, RUN_BOUND);

  it("takes the next target from a prompt that runs, the own login above all, and gives it the one put there", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, chained({ opus: [ALPHA, OWN_LOGIN] })), providerInstall("alpha", "hang-handle"), providerInstall("beta", "plain", { model: BETA_MODEL })]);
    const running = sent(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY });
    while (run.host.service<CallProbe>("alpha", "alpha:probe")!.handledTokens.length === 0) await waited(5);
    storeByHand(run.home, { opus: [BETA] });
    expect(served(await running)).toBe("served by beta");
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("asks no provider the user takes out while the own login is asked, whose answer is handed on", async () => {
    const { port, run } = await both({ opus: [OWN_LOGIN, ALPHA] });
    upstream.answersWith((response) => {
      storeByHand(run.home, { opus: [OWN_LOGIN] });
      response.writeHead(529).end('{"busy":true}');
    });
    expect(await sent(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY })).toMatchObject({ status: 529, body: '{"busy":true}' });
    expect(run.host.service<CallProbe>("alpha", "alpha:probe")!.handledTokens).toEqual([]);
  }, RUN_BOUND);

  it("has the very next prompt use a model that was added together with it", async () => {
    const { port, run } = await both({ sonnet: [ALPHA] });
    const alpha = run.host.service<CallProbe>("alpha", "alpha:probe")!;
    expect(served(await ask(port))).toBe("served by alpha");
    run.host.service<CallProbe>("beta", "beta:probe")!.offer([BETA_MODEL, "beta-added"]);
    storeByHand(run.home, { sonnet: [ALPHA, { provider: "beta", model: "beta-added" }] });
    alpha.turn("rate-limited");
    expect(JSON.parse((await ask(port)).body)).toMatchObject({ model: "beta-added" });
    storeByHand(run.home, { sonnet: [ALPHA, { provider: "beta", model: "never-there" }] });
    expect((await ask(port)).status).toBe(429);
  }, RUN_BOUND);

  it("tells a window that was opened without the login once that it needs a new one, and who answers until then", async () => {
    const line = `forebay: This window was opened without your Claude login. Open a new one to use it; until then ${MODEL} answers.`;
    const { port, run } = await both({ opus: [ALPHA] }, "stream");
    storeByHand(run.home, { opus: [OWN_LOGIN, ALPHA] });
    const told = async (window: string, headers: Record<string, string> = {}): Promise<boolean> => {
      const { status, body } = await sent(port, { path: "/v1/messages", headers: { ...WINDOW, "x-claude-code-session-id": window, ...headers }, body: JSON.stringify({ ...JSON.parse(TALK), model: "opus" }) });
      expect([status, body.includes("streamed by alpha")]).toEqual([200, true]);
      return body.includes(line);
    };
    const placeholder = { authorization: "Bearer sk-ant-loader-proxy" };
    expect([await told("one", placeholder), await told("one", placeholder), await told("two"), await told("two")]).toEqual([true, false, true, false]);
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);

  it("may name a provider the session does not have, which is refused saying so", async () => {
    const { port, run } = await both({ sonnet: [ALPHA] });
    storeByHand(run.home, { sonnet: [{ provider: "gamma", model: "g" }] });
    const refused = await ask(port);
    expect(refused.status).toBe(503);
    expect(refused.body).toContain("the provider gamma is not running");
    expect(refused.body).toContain("then send the prompt again, or enable it, then close every window and start again");
    storeByHand(run.home, { sonnet: [{ provider: "gamma", model: "g" }, BETA] });
    expect(served(await ask(port))).toBe("served by beta");
  }, RUN_BOUND);
});

describe("a provider that cannot serve its model", () => {
  const KEY_LINE = `forebay: The key for ${MODEL} was refused, so another one answers until you change it.`;
  /** A model of the same provider whose id holds the slot's name, as another vendor's behind one plugin does. */
  const OTHER_VENDORS = "home/my-sonnet";
  /** The least time after which a prompt whose model nobody offers has the providers asked anew. */
  const BETWEEN_ASKS = 3_100;
  const GONE = `${MODEL} is chosen, but alpha does not offer it: choose another model in the interface, which claude-code-loader opens`;
  const probe = (run: Running): CallProbe => run.host.service<CallProbe>("alpha", "alpha:probe")!;

  async function ordered(mode: string, beta = "plain"): Promise<{ port: number; run: Running }> {
    const port = await freePort();
    return { port, run: await started([proxyInstall(port, chainOfBoth()), providerInstall("alpha", mode), providerInstall("beta", beta)]) };
  }

  it.each(["401", "402", "403", "410", "502", "503", "504", "529"])("leaves the prompt to the next target at a %s", async (status) => {
    const { port } = await ordered(status);
    expect(served(await sent(port, { path: "/v1/messages", body: MESSAGES }))).toBe("served by beta");
  }, RUN_BOUND);

  it.each(["400", "404", "500"])("has its own answer handed on at a %s", async (status) => {
    const { port } = await ordered(status);
    expect(await sent(port, { path: "/v1/messages", body: MESSAGES })).toMatchObject({ status: Number(status), body: '{"failed":"alpha"}' });
  }, RUN_BOUND);

  it("never has Claude Code take the user's own login for refused at a 401 with no target left", async () => {
    const port = await freePort();
    await started([proxyInstall(port, mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "401")]);
    const refused = await sent(port, { path: "/v1/messages", headers: LOGIN, body: MESSAGES });
    expectRefused(refused, `alpha answered 401 for ${MODEL}, so its key is refused`);
    expect(refused.body).toContain("set a new key in the interface, which claude-code-loader opens");
  }, RUN_BOUND);

  it("says at a 403 with no target left that the request was refused, and why in the vendor's words", async () => {
    const port = await freePort();
    await started([proxyInstall(port, mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "refuses-the-region")]);
    const refused = await sent(port, { path: "/v1/messages", headers: LOGIN, body: MESSAGES });
    expectRefused(refused, `alpha refused the request for ${MODEL} with 403`);
    expect(refused.body).toContain("It said: not in your region");
    expect(refused.body).not.toContain("key");
  }, RUN_BOUND);

  it("tells every window once that its key is refused, and again after it was taken meanwhile", async () => {
    const { port, run } = await ordered("401", "stream");
    const ask = async (window: string, agent = WINDOW["user-agent"]): Promise<string> => {
      const { body } = await sent(port, { path: "/v1/messages", headers: { ...WINDOW, "user-agent": agent, "x-claude-code-session-id": window }, body: JSON.stringify({ ...JSON.parse(TALK), model: MODEL }) });
      return `${/(?:streamed|served) by (\w+)/.exec(body)?.[1]}${body.includes(KEY_LINE) ? ", told" : ""}`;
    };
    expect(await ask("one", "claude-cli/2.1.355 (external, sdk-cli)")).toBe("beta");
    expect([await ask("one"), await ask("one"), await ask("two"), await ask("two")]).toEqual(["beta, told", "beta", "beta, told", "beta"]);
    probe(run).turn("stream");
    expect(await ask("one")).toBe("alpha");
    probe(run).turn("401");
    expect([await ask("one"), await ask("one")]).toEqual(["beta, told", "beta"]);
    probe(run).turn("403");
    expect(await ask("three")).toBe("beta");
  }, RUN_BOUND);

  it("is asked once for a prompt, whatever comes after it", async () => {
    const { port, run } = await ordered("504", "410");
    const answer = await sent(port, { path: "/v1/messages", body: MESSAGES });
    expect(answer).toMatchObject({ status: 410, body: '{"failed":"beta"}' });
    for (const id of ["alpha", "beta"]) expect(run.host.service<CallProbe>(id, `${id}:probe`)!.handledTokens, id).toHaveLength(1);
  }, RUN_BOUND);

  it("is asked once beside the own login too, which is asked once itself", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, chained({ opus: [OWN_LOGIN, ALPHA] })), providerInstall("alpha", "410")]);
    upstream.answersWith((response) => void response.writeHead(504).end("{}"));
    expect((await sent(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY })).status).toBe(410);
    expect([upstream.received.length, probe(run).handledTokens.length]).toEqual([1, 1]);
  }, RUN_BOUND);

  it("is asked for its models anew once it says one went, and the next prompt goes to what is offered then", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "plain")]);
    expect(served(await sent(port, { path: "/v1/messages", body: MESSAGES }))).toBe("served by alpha");
    probe(run).offer([OTHER_VENDORS]);
    expectRefused(await sent(port, { path: "/v1/messages", body: MESSAGES }), GONE);
    expect(listedIds((await sent(port, { method: "GET", path: "/v1/models" })).body)).toEqual([OTHER_VENDORS]);
    probe(run).offer([OTHER_VENDORS, MODEL]);
    await waited(BETWEEN_ASKS);
    expect(JSON.parse((await sent(port, { path: "/v1/messages", body: MESSAGES })).body)).toMatchObject({ model: MODEL });
  }, RUN_BOUND);

  it("gets nothing of a prompt for a chosen model that went or is mistyped, not even a count, whatever else it offers", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "plain")]);
    probe(run).offer([OTHER_VENDORS]);
    for (let count = 0; count < 2; count++) {
      for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) expectRefused(await sent(port, { path, body: MESSAGES }), GONE);
      expectRefused(await sent(port, { path: "/v1/messages", body: STREAMED_MESSAGES }), GONE);
    }
    probe(run).offer([OTHER_VENDORS, MODEL]);
    storeByHand(run.home, { sonnet: [{ provider: "alpha", model: `${MODEL}x` }] });
    expectRefused(await sent(port, { path: "/v1/messages", body: MESSAGES }), `${MODEL}x is chosen for ${MODEL}, but alpha does not offer it`);
    expect((await sent(port, { method: "GET", path: `/v1/models/${MODEL}` })).status).toBe(404);
    expect(probe(run).handledModels.filter((model) => model !== MODEL)).toEqual([]);
  }, RUN_BOUND);

  it("answers for a model picked by its id alone, whatever is chosen for a name it holds, and is replaced by none once it went", async () => {
    const port = await freePort();
    const chosen = chained({ sonnet: [{ provider: "alpha", model: MODEL }, { provider: "beta", model: "small" }], default: [ALPHA] });
    const run = await started([proxyInstall(port, chosen), providerInstall("alpha", "plain"), providerInstall("beta", "plain", { model: "small" })]);
    const ask = async (model: string): Promise<Answer> => sent(port, { path: "/v1/messages", body: asking(model) });
    probe(run).offer([MODEL, OTHER_VENDORS]);
    await sent(port, { path: "/v1/messages", body: asking(OTHER_VENDORS) });
    await waited(BETWEEN_ASKS);
    expect(JSON.parse((await ask(OTHER_VENDORS)).body)).toMatchObject({ model: OTHER_VENDORS });
    expect(served(await ask("small"))).toBe("served by beta");
    probe(run).offer([MODEL]);
    expectRefused(await ask(OTHER_VENDORS), `${OTHER_VENDORS} is chosen, but alpha does not offer it: pick another model with /model, then send the prompt again`);
    expectRefused(await ask(OTHER_VENDORS), `no running provider offers ${OTHER_VENDORS}: pick another model with /model, or sign in to a provider that offers it`);
    expect(probe(run).handledModels.filter((model) => model === MODEL)).toEqual([]);
  }, RUN_BOUND);

  it("leaves a prompt to the next one the user chose while its own model is gone", async () => {
    const { port, run } = await ordered("plain");
    probe(run).offer([OTHER_VENDORS]);
    expect(served(await sent(port, { path: "/v1/messages", body: MESSAGES }))).toBe("served by beta");
    expect(JSON.parse((await sent(port, { method: "GET", path: `/v1/models/${MODEL}` })).body)).toMatchObject({ id: MODEL });
    expect(probe(run).handledModels.filter((model) => model !== MODEL)).toEqual([]);
  }, RUN_BOUND);
});

describe("a provider with several accounts", () => {
  const accountsOf = (run: Running, id = "alpha"): CallProbe => run.host.service<CallProbe>(id, `${id}:probe`)!;

  async function withAccounts(accounts: string, mode = "plain"): Promise<{ port: number; run: Running }> {
    const port = await freePort();
    return { port, run: await started([proxyInstall(port, chainOfBoth()), providerInstall("alpha", mode, { accounts }), providerInstall("beta", "plain")]) };
  }

  it.each(["rate-limited", "402", "403"])("has the next one answer the same request when one answers %s, and the client hears nothing of it", async (mode) => {
    const { port, run } = await withAccounts(`one=${mode},two=${mode},three=stream`);

    const answer = await sent(port, { path: "/v1/messages", headers: WINDOW, body: STREAMED_MESSAGES });

    expect(answer.status, answer.body).toBe(200);
    expect(answer.body.match(/streamed by [^"]*/g)).toEqual(["streamed by alpha on three"]);
    expect(answer.body).not.toContain("forebay:");
    expect(accountsOf(run).handledAccounts).toEqual([null, "two", "three"]);
    expect(accountsOf(run).listedFor).toEqual([MODEL]);
    expect(accountsOf(run, "beta").handledTokens).toEqual([]);
    await run.host.stop();
    expect(loggedIn(run.home)).toContain(`alpha served ${MODEL} on its account three`);
  }, RUN_BOUND);

  it("tells every window once whose key is refused although another account answers, and the log which one answers each request", async () => {
    const { port, run } = await withAccounts("one=401,two=stream");
    const ask = async (window: string): Promise<string> => (await sent(port, { path: "/v1/messages", headers: { ...WINDOW, "x-claude-code-session-id": window }, body: JSON.stringify({ ...JSON.parse(TALK), model: MODEL }) })).body;
    const line = `forebay: The key for ${MODEL} (account one) was refused, so another one answers until you change it.`;
    const answers = [await ask("one"), await ask("one"), await ask("two"), await ask("two")];
    expect(answers.map((body) => [body.includes(line), body.includes("streamed by alpha on two")])).toEqual([[true, true], [false, true], [true, true], [false, true]]);
    await run.host.stop();
    expect(loggedIn(run.home).split(`alpha served ${MODEL} on its account two`)).toHaveLength(5);
  }, RUN_BOUND);

  it("waits out a limit of a second on the same account before another one is asked", async () => {
    const { port, run } = await withAccounts("one=briefly-limited,two=plain");
    const began = performance.now();
    const answer = await sent(port, { path: "/v1/messages", body: STREAMED_MESSAGES });
    expect(answer.body).toContain("streamed by alpha on one");
    expect(performance.now() - began).toBeGreaterThan(990);
    expect(accountsOf(run).handledAccounts).toEqual([null, "one"]);
  }, RUN_BOUND);

  it("asks no provider the user takes out while its limit is waited out", async () => {
    const port = await freePort();
    const beta = { provider: "beta", model: "beta-large" };
    const run = await started([proxyInstall(port, chained({ sonnet: [ALPHA] })), providerInstall("alpha", "plain", { accounts: "one=briefly-limited,two=plain" }), providerInstall("beta", "plain", { model: beta.model })]);
    const running = sent(port, { path: "/v1/messages", body: asking("sonnet") });
    await expect.poll(() => accountsOf(run).handledAccounts, { timeout: 10_000 }).toEqual([null]);
    storeByHand(run.home, { sonnet: [beta] });
    expect(served(await running)).toBe("served by beta");
    expect(accountsOf(run).handledAccounts).toEqual([null]);
  }, RUN_BOUND);

  it("sends nothing more once the client went away while a limit was waited out", async () => {
    const { port, run } = await withAccounts("one=briefly-limited,two=plain");
    const request = pending(port, { path: "/v1/messages", body: STREAMED_MESSAGES });
    await expect.poll(() => accountsOf(run).handledAccounts, { timeout: 10_000 }).toEqual([null]);
    await request.abandon();
    await waited(1_500);
    expect(accountsOf(run).handledAccounts).toEqual([null]);
  }, RUN_BOUND);

  it("leaves the request to the next provider only once each of them was asked", async () => {
    const { port, run } = await withAccounts("one=rate-limited,two=401");
    expect(served(await sent(port, { path: "/v1/messages", body: MESSAGES }))).toBe("served by beta");
    expect(accountsOf(run).handledAccounts).toEqual([null, "two"]);
  }, RUN_BOUND);

  it("answers the limit when they all have one and nobody else is left", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "plain", { accounts: "one=rate-limited,two=rate-limited" })]);
    expect((await sent(port, { path: "/v1/messages", body: MESSAGES })).status).toBe(429);
    expect(accountsOf(run).handledAccounts).toEqual([null, "two"]);
  }, RUN_BOUND);

  it("hands on what the last one said when its accounts have no other", async () => {
    const port = await freePort();
    await started([proxyInstall(port, mapped({ sonnet: `alpha/${MODEL}` })), providerInstall("alpha", "plain", { accounts: "one=402" })]);
    expect(await sent(port, { path: "/v1/messages", body: MESSAGES })).toMatchObject({ status: 402, body: '{"failed":"alpha on one"}' });
  }, RUN_BOUND);

  it("sends nothing again once one began to answer", async () => {
    const { port, run } = await withAccounts("one=stream-fails,two=stream");
    const answer = await sent(port, { path: "/v1/messages", body: STREAMED_MESSAGES });
    expect(answer.body).toContain("partial");
    expect(answer.body).toContain("event: error");
    expect(answer.body).not.toContain("streamed by");
    expect(accountsOf(run).handledAccounts).toEqual([null]);
  }, RUN_BOUND);

  it("goes on to the next provider when it cannot tell its accounts", async () => {
    const { port, run } = await withAccounts("one=rate-limited,two=plain", "accounts-unreadable");
    expect(served(await sent(port, { path: "/v1/messages", body: MESSAGES }))).toBe("served by beta");
    expect(accountsOf(run).handledAccounts).toEqual([null]);
  }, RUN_BOUND);

  it("has another account answer all that waited for one that is limited again, though the provider names it to the first alone", async () => {
    const { port, run } = await withAccounts("one=limited-again,two=plain");
    const answers = await Promise.all(Array.from({ length: 5 }, () => sent(port, { path: "/v1/messages", body: MESSAGES })));
    expect(answers.map(served)).toEqual(Array.from({ length: 5 }, () => "served by alpha on two"));
    expect(accountsOf(run).handledAccounts.filter((account) => account === "one")).toHaveLength(5);
    expect(accountsOf(run, "beta").handledTokens).toEqual([]);
  }, RUN_BOUND);

  it("moves two windows on alike when both meet the limit at once", async () => {
    const { port, run } = await withAccounts("one=rate-limited,two=plain");
    const answers = await Promise.all([1, 2, 3, 4].map(() => sent(port, { path: "/v1/messages", body: MESSAGES })));
    expect(answers.map(served)).toEqual(Array.from({ length: 4 }, () => "served by alpha on two"));
    expect(accountsOf(run).handledAccounts.filter((account) => account === "two")).toHaveLength(4);
  }, RUN_BOUND);
});

describe("a model that two providers offer", () => {
  it("is listed for each with that one's own sizes, and answered by the one whose id is asked for", async () => {
    const port = await freePort();
    const sizes = [{ context: "1000000", output: "64000" }, { context: "200000", output: "8000" }];
    await started([proxyInstall(port), providerInstall("alpha", "plain", sizes[0]), providerInstall("beta", "plain", sizes[1])]);
    const lookedUp = async (id: string): Promise<unknown> => JSON.parse((await sent(port, { method: "GET", path: `/v1/models/${encodeURIComponent(id)}` })).body);

    const listed = await sent(port, { method: "GET", path: "/v1/models" });

    const alpha = expect.objectContaining({ id: `alpha:${MODEL}`, max_input_tokens: 1_000_000, max_tokens: 64_000, provider: "alpha" });
    const beta = expect.objectContaining({ id: `beta:${MODEL}`, max_input_tokens: 200_000, max_tokens: 8_000, provider: "beta" });
    expect(JSON.parse(listed.body).data).toEqual([alpha, beta]);
    expect([await lookedUp(`alpha:${MODEL}`), await lookedUp(`beta:${MODEL}`)]).toEqual([alpha, beta]);
    for (const provider of ["beta", "alpha"]) expect(served(await sent(port, { path: "/v1/messages", body: asking(`${provider}:${MODEL}`) }))).toBe(`served by ${provider}`);
  }, RUN_BOUND);

  it("is refused by the id both give it, with the ids to pick from, and goes to neither", async () => {
    const port = await freePort();
    const model = "plain-large";
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain", { model }), providerInstall("beta", "plain", { model })]);

    const answer = await sent(port, { path: "/v1/messages", body: asking(model) });

    expectRefused(answer, `pick alpha:${model} or beta:${model} with /model`);
    expect(["alpha", "beta"].flatMap((id) => run.host.service<CallProbe>(id, `${id}:probe`)!.handledModels)).toEqual([]);
  }, RUN_BOUND);

  it("is refused by its own id while one of them may still answer, naming the id Claude Code takes, and its tokens are counted", async () => {
    const port = await freePort();
    const model = "plain-large";
    await started([proxyInstall(port), providerInstall("alpha", "plain", { model }), providerInstall("beta", "plain", { model, modelsHeld: "on" })]);

    expectRefused(await sent(port, { path: "/v1/messages", body: asking(model) }), `pick alpha:${model} with /model, or try again shortly`);
    expect((await sent(port, { path: "/v1/messages/count_tokens", body: asking(model) })).status).toBe(200);
    expect(served(await sent(port, { path: "/v1/messages", body: asking(`alpha:${model}`) }))).toBe("served by alpha");
  }, RUN_BOUND);
});

interface Waves {
  readonly statuses: Set<number>;
  readonly slowest: number;
}

/** The file of the proxy's own folder that keeps who served a model last. */
function servedFileOf(home: Home): string {
  const [file] = readdirSync(home.base, { recursive: true, encoding: "utf8" }).filter((each) => /-proxy[\\/]served\.json$/.test(each));
  return file === undefined ? "" : join(home.base, file);
}

/** Who served each model last, as that file says. */
function servedIn(home: Home): Record<string, string> {
  const file = servedFileOf(home);
  if (file === "") return {};
  const { served: providers } = JSON.parse(readFileSync(file, "utf8")) as { served: Record<string, { provider: string }> };
  return Object.fromEntries(Object.entries(providers).map(([id, { provider }]) => [id, provider]));
}

/** Sends `count` requests in waves of `size`, each asked for in turn, and answers how they went. */
async function inWaves(asks: readonly (() => Promise<Answer>)[], count: number, size: number, pause: number): Promise<Waves> {
  const asked: Promise<{ status: number; took: number }>[] = [];
  while (asked.length < count) {
    for (let each = 0; each < size; each++) {
      const begun = performance.now();
      asked.push(asks[each % asks.length]!().then(({ status }) => ({ status, took: performance.now() - begun })));
    }
    await waited(pause);
  }
  const answers = await Promise.all(asked);
  return { statuses: new Set(answers.map(({ status }) => status)), slowest: Math.max(...answers.map(({ took }) => took)) };
}

describe("a model asked for by its own id, which another provider comes to offer", () => {
  const model = "plain-large";
  const CHANGED = `forebay: The provider of a model changed: alpha answers ${model} now, which beta answered before.`;
  const UNSURE = `forebay: Another provider may offer this model too: alpha answers ${model}, and asking for alpha:${model} keeps it there. One provider has not said which models it serves.`;
  const ask = (port: number, window: string, agent = WINDOW["user-agent"], id = model): Promise<Answer> =>
    sent(port, { path: "/v1/messages", headers: { ...WINDOW, "user-agent": agent, "x-claude-code-session-id": window }, body: JSON.stringify({ ...JSON.parse(TALK), model: id }) });
  const told = ({ status, body }: Answer): string =>
    [/streamed by (\w+)/.exec(body)?.[1] ?? `${status} ${body}`, ...(body.includes(CHANGED) ? ["changed"] : []), ...(body.includes(UNSURE) ? ["unsure"] : [])].join(", ");

  /** Beta alone offered it and answered, then the front door starts again, by when alpha offers it too. */
  const restarted = async (changeBeta: (home: Home) => void): Promise<{ port: number; run: Running }> => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "stream", { model: "plain-small" }), providerInstall("beta", "stream", { model })]);
    expect(told(await ask(port, "one"))).toBe("beta");
    setIn(run.home, "alpha", { model });
    changeBeta(run.home);
    await replaced(run);
    return { port, run: running.find(({ home }) => home === run.home)! };
  };

  it("is sent to nobody after a restart while the one that served it has not answered", async () => {
    const { port, run } = await restarted((home) => setIn(home, "beta", { modelsHeld: "on" }));

    const held = await ask(port, "one");

    expect(held.status).toBe(503);
    expect(JSON.parse(held.body).error.message).toBe(`the provider beta has not answered yet which models it serves, and it served ${model} last, so nothing was sent to alpha, which offers it too: pick alpha:${model} with /model, or try again shortly, or switch beta off in the interface, which claude-code-loader opens`);
    expect(told(await ask(port, "one", undefined, `alpha:${model}`))).toBe("alpha");
    expect(run.host.service<CallProbe>("alpha", "alpha:probe")!.handledModels).toEqual([model]);
  }, RUN_BOUND);

  it("stays with the one that served it while both run, though it is listed for each by its full id", async () => {
    const { port, run } = await restarted(() => undefined);

    expect([told(await ask(port, "one")), told(await ask(port, "two"))]).toEqual(["beta", "beta"]);
    expect(run.host.service<CallProbe>("alpha", "alpha:probe")!.handledModels).toEqual([]);
  }, RUN_BOUND);

  it.runIf(CAN_HOLD_A_FILE)("is answered as fast as before while another program holds served.json, and so is one with a slot", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, mapped({ sonnet: "alpha/other-model" })), providerInstall("alpha", "plain", { model: "other-model" }), providerInstall("beta", "plain", { model })]);
    const asks = [asking(model), MESSAGES].map((body) => () => sent(port, { path: "/v1/messages", body }));
    expect([served(await asks[0]!()), served(await asks[1]!())]).toEqual(["served by beta", "served by alpha"]);
    await vi.waitFor(() => expect(servedIn(run.home)).toEqual({ [model]: "beta" }), { timeout: 5000 });
    const before = await inWaves(asks, 40, 2, 100);
    const release = heldAlone(servedFileOf(run.home));
    const meanwhile = await inWaves(asks, 40, 2, 100).finally(release);
    expect([...before.statuses, ...meanwhile.statuses]).toEqual([200, 200]);
    expect(meanwhile.slowest, `${before.slowest} ms before`).toBeLessThan(before.slowest + 250);
  }, RUN_BOUND);

  it.runIf(CAN_HOLD_A_FILE)("is answered as by an empty record while served.json was never read, and the log says so once", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("beta", "plain", { model })]);
    const asks = [() => sent(port, { path: "/v1/messages", body: asking(model) })];
    expect(served(await asks[0]!())).toBe("served by beta");
    await vi.waitFor(() => expect(servedIn(run.home)).toEqual({ [model]: "beta" }), { timeout: 5000 });
    const release = heldAlone(servedFileOf(run.home));
    await replaced(run);
    const answers = await inWaves(asks, 20, 2, 100).then(async (all) => (await waited(1500), all)).finally(release);
    await running.at(-1)!.host.stop();
    expect([...answers.statuses]).toEqual([200]);
    expect(answers.slowest).toBeLessThan(1000);
    expect(loggedIn(run.home).match(/so it is not known which provider served a model before/g)).toHaveLength(1);
    expect(servedIn(run.home)).toEqual({ [model]: "beta" });
  }, RUN_BOUND);

  /** The proxy started again while another program holds served.json, where beta stands, by when alpha offers the model too and beta went. */
  const startedOverAHeldFile = async (): Promise<{ port: number; run: Running; release: () => void }> => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "stream", { model: "plain-small" }), providerInstall("beta", "stream", { model })]);
    expect(told(await ask(port, "one"))).toBe("beta");
    await vi.waitFor(() => expect(servedIn(run.home)).toEqual({ [model]: "beta" }), { timeout: 5000 });
    setIn(run.home, "alpha", { model });
    const release = heldAlone(servedFileOf(run.home));
    await replaced(run);
    const again = running.find(({ home }) => home === run.home)!;
    end(again, "beta");
    return { port, run: again, release };
  };

  it.runIf(CAN_HOLD_A_FILE)("is sent to nobody else once served.json can be read, though it could not when the proxy started", async () => {
    const { port, run, release } = await startedOverAHeldFile();
    await waited(2500);
    release();
    await waited(1500);

    const held = await ask(port, "one");

    expect(held.status, held.body).toBe(503);
    expect(JSON.parse(held.body).error.message).toContain(`it served ${model} last, so nothing was sent to alpha, which offers it too: `);
    expect(servedIn(run.home)).toEqual({ [model]: "beta" });
  }, RUN_BOUND);

  it.runIf(CAN_HOLD_A_FILE)("waits two seconds for a served.json that stays held, and what it chose meanwhile takes nothing from what the file says", async () => {
    const { port, run, release } = await startedOverAHeldFile();
    await waited(3100);
    const begun = performance.now();
    expect(told(await ask(port, "one")).split(",")[0]).toBe("alpha");
    expect(performance.now() - begun).toBeLessThan(2800);
    release();
    await waited(1500);

    const after = await ask(port, "one");

    expect(after.status, after.body).toBe(503);
    expect(servedIn(run.home)).toEqual({ [model]: "beta" });
    await run.host.stop();
    expect(loggedIn(run.home).match(/so it is not known which provider served a model before/g)).toHaveLength(1);
  }, RUN_BOUND);

  it.runIf(CAN_HOLD_A_FILE)("waits for no served.json that was never read where a slot names the provider", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, mapped({ sonnet: "alpha/other-model" })), providerInstall("alpha", "plain", { model: "other-model" }), providerInstall("beta", "plain", { model })]);
    expect(served(await sent(port, { path: "/v1/messages", body: asking(model) }))).toBe("served by beta");
    await vi.waitFor(() => expect(servedIn(run.home)).toEqual({ [model]: "beta" }), { timeout: 5000 });
    const release = heldAlone(servedFileOf(run.home));
    try {
      await replaced(run);
      await sent(port, { path: "/v1/messages/count_tokens", body: MESSAGES });
      for (let prompt = 0; prompt < 3; prompt++) {
        const begun = performance.now();
        expect(served(await sent(port, { path: "/v1/messages", body: MESSAGES }))).toBe("served by alpha");
        expect(performance.now() - begun).toBeLessThan(600);
      }
    } finally {
      release();
    }
  }, RUN_BOUND);

  it.runIf(CAN_HOLD_A_FILE)("waits for a served.json that cannot be read three times and no more, and still takes nothing from what it says", async () => {
    const { port, run, release } = await startedOverAHeldFile();
    for (let prompt = 0; prompt < 3; prompt++) expect(told(await ask(port, "one")).split(",")[0]).toBe("alpha");
    for (let prompt = 0; prompt < 3; prompt++) {
      const begun = performance.now();
      expect(told(await ask(port, "one")).split(",")[0]).toBe("alpha");
      expect(performance.now() - begun).toBeLessThan(600);
    }
    release();
    await waited(2500);
    expect((await ask(port, "one")).status).toBe(503);
    expect(servedIn(run.home)).toEqual({ [model]: "beta" });
  }, RUN_BOUND);

  it.runIf(CAN_HOLD_A_FILE)("is known after a stop too when served.json was let go only by then", async () => {
    const { port, run } = await restarted((home) => disable(home, "beta"));
    await vi.waitFor(() => expect(servedIn(run.home)).toEqual({ [model]: "beta" }), { timeout: 5000 });
    expect((await sent(port, { path: "/v1/messages/count_tokens", body: asking(model) })).status).toBe(200);
    const release = heldAlone(servedFileOf(run.home));
    expect(told(await ask(port, "one")).split(",")[0]).toBe("alpha");
    await waited(2500);
    release();
    await run.host.stop();
    expect(servedIn(run.home)).toEqual({ [model]: "alpha" });
  }, RUN_BOUND);

  it("goes where another proxy's answer went with the prompt after the next at the latest, and keeps what that one wrote of others", async () => {
    const { port, run } = await restarted(() => undefined);
    const file = servedFileOf(run.home);
    await vi.waitFor(() => expect(servedIn(run.home)).toEqual({ [model]: "beta" }), { timeout: 5000 });
    writeFileSync(file, JSON.stringify({ format: 1, served: { [model]: { provider: "alpha", at: Date.now() }, "another-model": { provider: "gamma", at: 0 } } }));
    await sent(port, { path: "/v1/messages/count_tokens", body: asking(model) });
    await waited(300);
    expect(told(await ask(port, "one"))).toBe("alpha");
    expect(servedIn(run.home)).toEqual({ [model]: "alpha", "another-model": "gamma" });
  }, RUN_BOUND);

  it("goes to the other one after a restart once the user switched the first off, which every window is told once before the answer", async () => {
    const { port } = await restarted((home) => disable(home, "beta"));

    expect(told(await ask(port, "one", "claude-cli/2.1.355 (external, sdk-cli)"))).toBe("alpha");
    expect([told(await ask(port, "one")), told(await ask(port, "one")), told(await ask(port, "two"))]).toEqual(["alpha, changed", "alpha", "alpha, changed"]);
  }, RUN_BOUND);

  it("is told once in every window to have an answer of one provider while another failed to say what it offers", async () => {
    const port = await freePort();
    await started([proxyInstall(port), providerInstall("alpha", "stream", { model }), providerInstall("beta", "models-refused")]);

    expect([told(await ask(port, "one")), told(await ask(port, "one")), told(await ask(port, "two"))]).toEqual(["alpha, unsure", "alpha", "alpha, unsure"]);
    expect(told(await ask(port, "three", undefined, `alpha:${model}`))).toBe("alpha");
  }, RUN_BOUND);
});

describe("two plugins that go by one provider name", () => {
  const twins = async (zeta: Record<string, unknown>, slots: Record<string, unknown[]> = { sonnet: [ALPHA] }): Promise<{ port: number; run: Running; calls: () => number[] }> => {
    const port = await freePort();
    const run = await started([proxyInstall(port, chained(slots)), providerInstall("alpha", "plain"), providerInstall("zeta", "plain", { name: "alpha", ...zeta })]);
    return { port, run, calls: () => ["alpha", "zeta"].map((id) => run.host.service<CallProbe>(id, `${id}:probe`)!.handledTokens.length) };
  };
  const ask = async (port: number, model = MODEL): Promise<Answer> => sent(port, { path: "/v1/messages", body: asking(model) });

  it("are each asked for the model they alone offer, and neither gets the other's prompts once that one is switched off", async () => {
    const { port, run, calls } = await twins({ model: "zeta-large" }, { sonnet: [ALPHA], opus: [{ provider: "alpha", model: "zeta-large" }] });
    expect([(await ask(port, "sonnet")).status, calls()]).toEqual([200, [1, 0]]);
    expect([(await ask(port, "opus")).status, calls()]).toEqual([200, [1, 1]]);
    disable(run.home, "alpha");
    const refused = await ask(port, "sonnet");
    expect([refused.status, refused.body]).toEqual([503, expect.stringContaining("the provider alpha is switched off, so nothing serves sonnet: switch it on again")]);
    expect([(await ask(port, "opus")).status, calls()]).toEqual([200, [1, 2]]);
  }, RUN_BOUND);

  it("are neither asked for a model of the one that has not answered, which it is asked for once it did", async () => {
    const { port, calls } = await twins({ model: "zeta-large", modelsDelay: "6000" }, { sonnet: [ALPHA], opus: [{ provider: "alpha", model: "zeta-large" }] });
    expectRefused(await ask(port, "opus"), "a provider has not answered yet which models it serves");
    expect([(await ask(port, "sonnet")).status, calls()]).toEqual([200, [1, 0]]);
    await waited(6_500);
    expect([(await ask(port, "opus")).status, calls()]).toEqual([200, [1, 1]]);
  }, RUN_BOUND);

  it("are neither asked for a model both offer, which names them, whichever is switched off", async () => {
    const { port, run, calls } = await twins({});
    const both = `the plugins alpha and zeta both offer ${MODEL} as alpha, so nothing serves ${MODEL}: choose another model in the interface, which claude-code-loader opens`;
    expectRefused(await ask(port), both);
    disable(run.home, "alpha");
    expectRefused(await ask(port), both);
    expect(calls()).toEqual([0, 0]);
    disable(run.home, "zeta");
    expect((await ask(port)).body).toContain("the provider alpha is switched off, so nothing serves");
  }, RUN_BOUND);
});

describe("a window that was started for another address than the proxy sends to", () => {
  const KEPT_BACK = "claude-code-proxy kept your request back: this window was not started for the address the proxy sends it to. Close every window of Claude Code and start again.";
  const ELSEWHERE = "https://models.example/v1";
  const PLACEHOLDER = { authorization: "Bearer sk-ant-loader-proxy" };
  const OWN_KEY = { "x-api-key": "sk-ant-own-key" };
  const PROFILE = { method: "GET", path: "/api/oauth/profile" };
  const PROMPT = { path: "/v1/messages", body: OWN_BODY };

  function expectKeptBack(answer: Answer): void {
    expect(answer).toMatchObject({ status: 503, headers: { "x-should-retry": "false" } });
    expect(JSON.parse(answer.body)).toEqual({ type: "error", error: { type: "api_error", message: KEPT_BACK } });
  }

  it.each([
    ["with nothing chosen", {}],
    ["for a model set to the own login, before a provider", chained({ opus: [OWN_LOGIN, ALPHA] })],
  ])("has no request sent on, %s, and none that carries a login and names no address", async (_when, chosen) => {
    const port = await freePort();
    const run = await started([proxyInstall(port, { ...NOTHING_CHOSEN, ...chosen }), providerInstall("alpha", "plain")]);
    for (const what of [PROMPT, PROFILE]) {
      for (const headers of [LOGIN, OWN_KEY]) {
        for (const address of [ELSEWHERE, `${upstream.url}/`, "", null]) expectKeptBack(await sent(port, { ...what, headers, address }));
      }
    }
    expectKeptBack(await sent(port, { ...PROFILE, headers: PLACEHOLDER, address: ELSEWHERE }));
    expect(upstream.received).toEqual([]);
    expect(run.host.service<CallProbe>("alpha", "alpha:probe")!.handledTokens).toEqual([]);
    await run.host.stop();
    expect(loggedIn(run.home)).not.toContain(ELSEWHERE);
  }, RUN_BOUND);

  it.each([
    ["alone", {}],
    ["beside the placeholder", PLACEHOLDER],
  ])("has no cookie sent on where it names no address, %s", async (_how, beside) => {
    const port = await freePort();
    await started([proxyInstall(port, NOTHING_CHOSEN)]);
    const cookie = { ...beside, cookie: "session=the-users-own" };
    for (const what of [PROMPT, PROFILE, { path: "/v1/anything/new", body: "{}" }]) expectKeptBack(await sent(port, { ...what, headers: cookie, address: null }));
    expect(upstream.received).toEqual([]);
    expect((await sent(port, { ...PROFILE, headers: cookie })).headers["x-upstream"]).toBe("fake");
    expect(upstream.received[0]!.headers.cookie).toBe("session=the-users-own");
  }, RUN_BOUND);

  it("needs no address without a login of its own, and is served by a provider, whom nothing of it reaches", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "as-asked")]);
    expect((await sent(port, { ...PROFILE, headers: PLACEHOLDER, address: null })).headers["x-upstream"]).toBe("fake");
    expect((await sent(port, { path: "/v1/messages", headers: LOGIN, body: MESSAGES, address: ELSEWHERE })).status).toBe(200);
    expect(JSON.stringify(run.host.service<CallProbe>("alpha", "alpha:probe")!.handledHeaders)).not.toContain("upstream");
  }, RUN_BOUND);

  it("is told apart by the address as a header carries it, which goes no further", async () => {
    const port = await freePort();
    await started([proxyInstall(port, { ...NOTHING_CHOSEN, upstream: `${upstream.url}/a b/\u00e9` })]);
    expect((await sent(port, { ...PROMPT, headers: LOGIN, address: `${upstream.url}/a%20b/%C3%A9` })).headers["x-upstream"]).toBe("fake");
    expect(upstream.received[0]!.url).toBe(`/a%20b/%C3%A9${PROMPT.path}`);
    expect(Object.keys(upstream.received[0]!.headers).filter((name) => name.includes("upstream"))).toEqual([]);
  }, RUN_BOUND);

  it("has the address it names go nowhere, however often and in whatever case it is sent", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, chained({ opus: [OWN_LOGIN], sonnet: [ALPHA] })), providerInstall("alpha", "as-asked")]);
    const name = "x-claude-code-proxy-upstream";
    const right = upstream.url;
    const ways: Record<string, string | string[]>[] = [
      { [name]: right }, { [name.toUpperCase()]: right }, { "X-Claude-Code-Proxy-Upstream": right },
      { [name]: "" }, { [name]: [right, right] }, { [name]: [right, ELSEWHERE] }, { "X-Claude-Code-Proxy-Upstream": ["", right] },
    ];
    const statuses: number[] = [];
    for (const way of ways) {
      for (const what of [PROMPT, PROFILE]) statuses.push((await sent(port, { ...what, headers: { ...LOGIN, ...way }, address: null })).status);
      expect((await sent(port, { path: "/v1/messages", headers: { ...LOGIN, ...way }, body: MESSAGES, address: null })).status).toBe(200);
      const { status } = await sent(port, { ...PROMPT, path: `/${"0".repeat(64)}${PROMPT.path}`, headers: { ...LOGIN, ...way }, isStranger: true });
      expect(status).toBe(403);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 503, 503, 503, 503, 503, 503, 503, 503]);
    expect(upstream.received).toHaveLength(6);
    const handled = run.host.service<CallProbe>("alpha", "alpha:probe")!.handledHeaders;
    expect(handled).toHaveLength(ways.length);
    expect(JSON.stringify([upstream.received.map(({ headers }) => headers), handled]).toLowerCase()).not.toContain(name);
  }, RUN_BOUND);
});

describe("a window left over from a session that ended", () => {
  it("is told to close, never with an answer that reads as a refused login, and no other window hears of it", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "stream")]);
    const old = entryOf(run.home);
    writeFileSync(entryFileOf(run.home).replace(/\.entry$/, ".entries-before"), `${"b".repeat(64)}${old}`);
    writeFileSync(entryFileOf(run.home), "a".repeat(64));
    const answer = await sent(port, { path: `/${old}/v1/messages`, headers: WINDOW, body: TALK, isStranger: true });
    expect(answer).toMatchObject({ status: 503, headers: { "x-should-retry": "false" } });
    expect(JSON.parse(answer.body).error.message).toBe("this window belongs to a session that has ended: close it and start again");
    const other = await sent(port, { path: "/v1/messages", headers: { ...WINDOW, "x-claude-code-session-id": "two" }, body: JSON.stringify({ ...JSON.parse(TALK), model: MODEL }) });
    expect(other.body).toContain("streamed by alpha");
    expect(other.body).not.toContain("Another program");
  }, RUN_BOUND);
});

describe("a program that does not know the session's address", () => {
  const STRANGER_LINE = "forebay: Another program asked this window's proxy for something without its address and was refused.";
  const window = (id: string): Record<string, string> => ({ ...WINDOW, "x-claude-code-session-id": id });
  const talk = JSON.stringify({ ...JSON.parse(TALK), model: MODEL });

  it("gets nothing on any route, whatever it asks and however close its guess, and its request goes nowhere", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain")]);
    const secret = entryOf(run.home);
    const wrong = `${secret.slice(0, -1)}${secret.endsWith("0") ? "1" : "0"}`;
    const asked = [...EVERY_ASKING, { path: "/v1/messages", body: MESSAGES }, { method: "GET", path: "/v1/models" }, { method: "HEAD", path: "/api/hello" }, { path: "/v1/anything/new", body: "{}" }];
    for (const what of asked) {
      for (const path of [what.path, `/${wrong}${what.path}`, `/${secret}0${what.path}`, `/%2f${secret}${what.path}`, `//${secret}${what.path}`]) {
        const answer = await sent(port, { ...what, path, isStranger: true });
        expect(answer.status, path).toBe(403);
        expect(answer.body + JSON.stringify(answer.headers), path).not.toMatch(new RegExp(`${secret}|${wrong}`));
      }
    }
    expect(run.host.service<CallProbe>("alpha", "alpha:probe")!.handledTokens).toEqual([]);
    expect(upstream.received).toEqual([]);
    expect(await sent(port, { method: "GET", path: "/health", isStranger: true })).toMatchObject({ status: 200, body: "ok" });
    expect((await sent(port, { path: "/v1/messages", body: MESSAGES })).status).toBe(200);
    await run.host.stop();
    expect(loggedIn(run.home).match(/without this session's address/g)).toHaveLength(2);
  }, RUN_BOUND);

  it("is told of once in every window, with no word of what it asked", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "stream")]);
    const ask = async (id: string): Promise<boolean> => (await sent(port, { path: "/v1/messages", headers: window(id), body: talk })).body.includes(STRANGER_LINE);
    expect(await ask("one")).toBe(false);
    for (let count = 0; count < 3; count++) await sent(port, { path: "/v1/messages?who=intruder", body: "secret plans", isStranger: true });
    expect([await ask("one"), await ask("one"), await ask("two"), await ask("two")]).toEqual([true, false, true, false]);
    await run.host.stop();
    expect(loggedIn(run.home)).not.toMatch(/intruder|secret plans/);
  }, RUN_BOUND);

  it("learns the address from no log, answer or request that is sent on", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, chained({ opus: [OWN_LOGIN, ALPHA] })), providerInstall("alpha", "500")]);
    const secret = entryOf(run.home);
    const answers = [
      await sent(port, { path: "/v1/messages?beta=true", headers: LOGIN, body: OWN_BODY }),
      await sent(port, { path: "/v1/messages", body: "{" }),
      await sent(port, { method: "GET", path: "/v1/models/unknown%" }),
      await sent(port, { method: "GET", path: "/api/oauth/profile", headers: LOGIN }),
      await sent(port, { path: "/v1/messages", body: MESSAGES }),
    ];
    expect(upstream.received.length).toBeGreaterThan(1);
    expect(JSON.stringify([answers, upstream.received])).not.toContain(secret);
    const record = readFileSync(join(run.home.processes, `${HOST_ID}.ready.json`), "utf8");
    await run.host.stop();
    expect(record + loggedIn(run.home) + JSON.stringify(run.logged)).not.toMatch(new RegExp(`${secret}|the-users-own`));
    expect(JSON.parse(record)).toEqual({
      format: 1,
      pid: process.pid,
      started: expect.any(Number),
      publishedAt: expect.any(Number),
      publishedAwake: expect.any(Number),
      asksEntry: true,
      frontDoor: { address: `http://127.0.0.1:${port}`, authorization: "Bearer sk-ant-loader-proxy", authorizationSetting: "proxy.placeholderAuthorization" },
    });
  }, RUN_BOUND);

  it("does not get in when the front door is started again, which the session's windows do", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain")]);
    const secret = entryOf(run.home);
    await replaced(run);
    await listening(port);
    expect(entryOf(run.home)).toBe(secret);
    expect((await sent(port, { path: "/v1/messages", body: MESSAGES })).status).toBe(200);
    expect((await sent(port, { path: "/v1/messages", body: MESSAGES, isStranger: true })).status).toBe(403);
  }, RUN_BOUND);

  it("finds no open proxy when the session has no secret to give", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port), providerInstall("alpha", "plain")], (home) => mkdirSync(join(entryFileOf(home), "in the way"), { recursive: true }));
    expect(readyRecord(run.home).refused).toContain("claude-code-proxy is enabled but did not start");
    await expect(sent(port, { method: "GET", path: "/health", isStranger: true })).rejects.toThrow();
  }, RUN_BOUND);
});

describe("a model set to the user's own login", () => {
  async function ownFirst(settings = chained({ opus: [OWN_LOGIN, ALPHA] }), mode = "plain"): Promise<{ port: number; run: Running }> {
    const port = await freePort();
    return { port, run: await started([proxyInstall(port, settings), providerInstall("alpha", mode)]) };
  }

  it("goes out as Claude Code sent it, and its answer comes back as the service gave it", async () => {
    const { port, run } = await ownFirst();
    const packed = gzipSync("event: ping\ndata: {}\n\n");
    upstream.answersWith((response) => {
      response.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip", "request-id": "r1" });
      response.end(packed);
    });

    const answer = await sent(port, { path: "/v1/messages?beta=true", headers: LOGIN, body: OWN_BODY });

    expect(answer).toMatchObject({ status: 200, headers: { "content-encoding": "gzip", "request-id": "r1" }, body: packed.toString("utf8") });
    expect(upstream.received).toHaveLength(1);
    expect(upstream.received[0]).toMatchObject({ url: "/v1/messages?beta=true", headers: LOGIN, body: OWN_BODY });
    await run.host.stop();
    expect(loggedIn(run.home) + JSON.stringify(run.logged)).not.toContain("the-users-own");
  }, RUN_BOUND);

  it("is reached by no model the user set elsewhere, and by an unset one only when it comes first", async () => {
    const { port } = await ownFirst(chained({ opus: [ALPHA, OWN_LOGIN], sonnet: [OWN_LOGIN] }));
    for (const model of [OPUS, MODEL.replace("sonnet", "haiku")]) {
      expect(served(await sent(port, { path: "/v1/messages", headers: LOGIN, body: asking(model) })), model).toBe("served by alpha");
    }
    expectRefused(await sent(port, { path: "/v1/messages", headers: LOGIN, body: asking(PICKED) }), `no running provider offers ${PICKED}`);
    expect(upstream.received).toEqual([]);
    expect(served(await sent(port, { path: "/v1/messages", headers: LOGIN, body: asking("claude-sonnet-5-5") }))).toBe("the upstream");
  }, RUN_BOUND);

  it("falls to the next target while it is limited, and is asked again after its reset", async () => {
    const { port } = await ownFirst();
    const reset = Math.ceil(Date.now() / 1000 + 3) * 1000;
    const ask = async (): Promise<string> => served(await sent(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY }));
    upstream.answersWith(limitedUntil(reset));

    expect(await ask()).toBe("served by alpha");
    upstream.answersWith(undefined);
    expect(await ask()).toBe("served by alpha");
    expect(upstream.received).toHaveLength(1);
    await waited(reset - Date.now() + 50);
    expect(await ask()).toBe("the upstream");
  }, RUN_BOUND);

  it("hands Claude Code the first refusal of a login to renew it, then falls over and tells the user once", async () => {
    const { port } = await ownFirst(undefined, "stream");
    const ask = (authorization: string, body = TALK, headers: Record<string, string> = {}): Promise<Answer> => sent(port, { path: "/v1/messages", headers: { ...WINDOW, ...headers, authorization }, body });
    upstream.answersWith((response) => void response.writeHead(401, { "x-own": "yes" }).end("{}"));

    expect((await ask("Bearer ended", JSON.stringify({ model: OPUS, max_tokens: 1, messages: [{ role: "user", content: "quota" }] }))).status).toBe(401);
    expect(await ask("Bearer ended")).toMatchObject({ status: 401, headers: { "x-own": "yes" } });
    const unread = [
      await ask("Bearer ended", JSON.stringify({ ...JSON.parse(TALK), tools: [] })),
      await ask("Bearer ended", JSON.stringify({ ...JSON.parse(TALK), output_config: { format: { type: "json_schema", schema: {} } } })),
      await ask("Bearer ended", TALK, { "user-agent": "claude-cli/2.1.355 (external, sdk-cli)" }),
      await ask("Bearer ended", TALK, { "user-agent": "claude-cli/2.1.355 (external, sdk-ts, agent-sdk/0.2.1)" }),
      await ask("Bearer ended", TALK, { "x-claude-code-agent-id": "a1" }),
      await ask("Bearer ended", TALK, { "x-claude-code-compaction": "auto" }),
    ];
    for (const answer of unread) {
      expect(answer.status).toBe(200);
      expect(answer.body).toContain("streamed by alpha");
      expect(answer.body).not.toContain(REFUSED_LINE);
    }
    const first = await ask("Bearer ended");
    expect(first.body).toContain(REFUSED_LINE);
    expect(first.body).toContain("streamed by alpha");
    expect(first.body.match(/"type":"content_block_start","index":\d/g)).toEqual(['"type":"content_block_start","index":0', '"type":"content_block_start","index":1']);
    expect((await ask("Bearer ended")).body).not.toContain(REFUSED_LINE);
    expect((await ask("Bearer renewed and refused")).body).toContain(REFUSED_LINE);

    upstream.answersWith(undefined);
    expect((await ask("Bearer renewed")).headers["x-upstream"]).toBe("fake");
    upstream.answersWith((response) => void response.writeHead(401).end("{}"));
    expect((await ask("Bearer renewed")).status).toBe(401);
  }, RUN_BOUND);

  it("knows the refused login of each window apart from every other", async () => {
    const { port } = await ownFirst(undefined, "stream");
    const ask = async (window: string, login: string): Promise<string> =>
      answeredBy(await sent(port, { path: "/v1/messages", headers: { ...WINDOW, "x-claude-code-session-id": window, authorization: login }, body: TALK }));
    upstream.answersWith(refusing("Bearer ended", "Bearer ended too", "Bearer renewed and refused"));

    expect([await ask("one", "Bearer ended"), await ask("one", "Bearer ended")]).toEqual(["own 401", "alpha, told"]);
    expect([await ask("two", "Bearer ended too"), await ask("two", "Bearer ended too")]).toEqual(["own 401", "alpha, told"]);
    expect([await ask("one", "Bearer ended"), await ask("two", "Bearer ended too")]).toEqual(["alpha", "alpha"]);
    expect(await ask("three", "Bearer good")).toBe("own 200");
    expect([await ask("one", "Bearer ended"), await ask("two", "Bearer ended too")]).toEqual(["alpha", "alpha"]);
    expect(await ask("one", "Bearer renewed and refused")).toBe("alpha, told");
  }, RUN_BOUND);

  it("tells every window that the same login is refused, each once", async () => {
    const { port } = await ownFirst(undefined, "stream");
    const ask = async (window: string): Promise<string> => answeredBy(await sent(port, { path: "/v1/messages", headers: { ...WINDOW, "x-claude-code-session-id": window }, body: TALK }));
    upstream.answersWith(refusing(LOGIN.authorization));

    expect([await ask("one"), await ask("one"), await ask("two"), await ask("two"), await ask("one")]).toEqual(["own 401", "alpha, told", "alpha, told", "alpha", "alpha"]);
  }, RUN_BOUND);

  it("tells of a refused login with the first answer that comes, not with one a provider refused", async () => {
    const { port } = await ownFirst(undefined, "limited-once");
    const ask = async (): Promise<string> => answeredBy(await sent(port, { path: "/v1/messages", headers: WINDOW, body: TALK }));
    upstream.answersWith(refusing(LOGIN.authorization));

    expect(await ask()).toBe("own 401");
    expect((await sent(port, { path: "/v1/messages", headers: WINDOW, body: TALK })).status).toBe(429);
    expect([await ask(), await ask()]).toEqual(["alpha, told", "alpha"]);
  }, RUN_BOUND);

  it("holds nothing but its own messages for limited, and no other login", async () => {
    const { port } = await ownFirst();
    const ask = async (authorization = LOGIN.authorization): Promise<string> => served(await sent(port, { path: "/v1/messages", headers: { ...LOGIN, authorization }, body: OWN_BODY }));
    upstream.answersWith(limitedUntil(Math.ceil(Date.now() / 1000) * 1000 + 60_000));
    expect((await sent(port, { path: "/v1/messages/count_tokens", headers: LOGIN, body: OWN_BODY })).status).toBe(200);
    upstream.answersWith(undefined);
    expect(await ask()).toBe("the upstream");
    upstream.answersWith(limitedUntil(Math.ceil(Date.now() / 1000) * 1000 + 60_000));
    expect(await ask()).toBe("served by alpha");
    upstream.answersWith(undefined);
    expect(await ask()).toBe("served by alpha");
    expect(await ask("Bearer another account")).toBe("the upstream");
  }, RUN_BOUND);

  it("tells when the first of two limited targets answers again", async () => {
    const { port } = await ownFirst(undefined, "rate-limited");
    upstream.answersWith(limitedUntil(Math.ceil(Date.now() / 1000) * 1000 + 5_000));
    const answer = await sent(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY });
    expect(answer.status).toBe(429);
    expect(Number(answer.headers["retry-after"])).toBeLessThan(10);
  }, RUN_BOUND);

  it("ends the connection with an answer in place of a provider that is not there, which can then join", async () => {
    const port = await freePort();
    await started([proxyInstall(port, chained({ opus: [{ provider: "late", model: MODEL }, OWN_LOGIN], sonnet: [OWN_LOGIN] })), providerInstall("alpha", "plain")]);
    const ask = (model: string): Promise<Answer> => sent(port, { path: "/v1/messages", headers: { ...LOGIN, connection: "keep-alive" }, body: asking(model) });
    expect((await ask(OPUS)).headers.connection).toBe("close");
    expect((await ask(MODEL)).headers.connection).toBe("keep-alive");
  }, RUN_BOUND);

  it("hands on the service's own words when nobody comes after it", async () => {
    const { port } = await ownFirst(chained({ opus: [OWN_LOGIN] }));
    upstream.answersWith(limitedUntil(Math.ceil(Date.now() / 1000) * 1000 + 60_000));
    for (let round = 0; round < 2; round++) {
      const answer = await sent(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY });
      expect(answer).toMatchObject({ status: 429, headers: { "x-own": "yes" }, body: '{"type":"error", "error":{"type":"rate_limit_error","message":"limited"}}' });
    }
    expect(upstream.received).toHaveLength(2);
  }, RUN_BOUND);

  it("asks no provider for a longer reply than its model can write, as Claude Code names its maximum for its own", async () => {
    const port = await freePort();
    const run = await started([proxyInstall(port, chained({ opus: [OWN_LOGIN, ALPHA], sonnet: [ALPHA] })), providerInstall("alpha", "plain", { output: "8192" })]);
    upstream.answersWith(limitedUntil(Math.ceil(Date.now() / 1000) * 1000 + 60_000));
    const asking = (model: string, thinking: unknown): string => JSON.stringify({ model, max_tokens: 128_000, thinking, messages: [{ role: "user", content: "hi" }] });

    await sent(port, { path: "/v1/messages", headers: LOGIN, body: asking(OPUS, { type: "enabled", budget_tokens: 127_999 }) });
    await sent(port, { path: "/v1/messages", headers: LOGIN, body: asking(MODEL, { type: "adaptive" }) });

    expect(run.host.service<CallProbe>("alpha", "alpha:probe")?.handledMaxTokens.map(Number)).toEqual([8192, 8192]);
  }, RUN_BOUND);

  it("answers after a provider that is limited", async () => {
    const { port } = await ownFirst(chained({ opus: [ALPHA, OWN_LOGIN] }), "rate-limited");
    expect(served(await sent(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY }))).toBe("the upstream");
    expect(upstream.received[0]!.body).toBe(OWN_BODY);
  }, RUN_BOUND);

  it("falls over at an overloaded and an unreachable service, and hands on a fault of the request", async () => {
    const { port } = await ownFirst();
    const ask = async (): Promise<string> => served(await sent(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY }));
    const answering = (status: number) => (response: ServerResponse) => void response.writeHead(status).end("{}");
    upstream.answersWith(answering(503));
    expect(await ask()).toBe("served by alpha");
    upstream.answersWith(answering(400));
    expect(await ask()).toBe("400");
    upstream.answersWith((response) => response.destroy());
    expect(await ask()).toBe("served by alpha");
  }, RUN_BOUND);

  it("waits for no more of a failed answer than its headers, and lets go of it", async () => {
    const { port } = await ownFirst();
    let isClosed = false;
    upstream.answersWith((response) => {
      response.on("close", () => (isClosed = true));
      response.writeHead(529);
      response.write("{");
    });
    expect(served(await sent(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY }))).toBe("served by alpha");
    await expect.poll(() => isClosed, { timeout: 5_000 }).toBe(true);
  }, RUN_BOUND);

  it("hands on the first byte before there is a second", async () => {
    const { port } = await ownFirst();
    let isClosed = false;
    upstream.answersWith((response) => {
      response.on("close", () => (isClosed = true));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("event: ping\n");
    });
    await abandonedAfterFirstBytes(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY });
    await expect.poll(() => isClosed, { timeout: 5_000 }).toBe(true);
  }, RUN_BOUND);

  it("ends its request when Claude Code goes away before it answered", async () => {
    const { port } = await ownFirst();
    let isClosed = false;
    upstream.answersWith((response) => response.on("close", () => (isClosed = true)));
    const asked = pending(port, { path: "/v1/messages", headers: LOGIN, body: OWN_BODY });
    await expect.poll(() => upstream.received.length, { timeout: 5_000 }).toBe(1);
    await asked.abandon();
    await expect.poll(() => isClosed, { timeout: 5_000 }).toBe(true);
  }, RUN_BOUND);

  it("is sent the conversation without the thinking a provider left in it", async () => {
    const { port } = await ownFirst();
    const said = '{"type":"text","text":"so"}';
    const body = (blocks: string): string => `{"model":"${OPUS}", "messages":[{"role":"assistant","content":[${blocks}]},{"role":"user","content":"hi"}]}`;
    await sent(port, { path: "/v1/messages", headers: LOGIN, body: body(`{"type":"thinking","thinking":"x","signature":"forebay:s"},${said}`) });
    expect(upstream.received[0]).toMatchObject({ body: body(said), headers: { "content-length": String(body(said).length) } });
  }, RUN_BOUND);

  it("goes the same way with its counts, its batches and its lookups", async () => {
    const { port } = await ownFirst();
    const batch = (...models: string[]): string => JSON.stringify({ requests: models.map((model) => ({ custom_id: model, params: { model } })) });
    const ways = [
      { path: "/v1/messages/count_tokens", body: OWN_BODY },
      { path: "/v1/messages/batches", body: batch(OPUS, "claude-opus-4-1") },
      { method: "GET", path: "/v1/messages/batches/b1" },
      { path: "/v1/messages/batches/b1/cancel" },
      { method: "GET", path: `/v1/models/${OPUS}` },
    ];
    for (const way of ways) expect((await sent(port, { ...way, headers: LOGIN })).headers["x-upstream"], way.path).toBe("fake");
    expect(upstream.received.map(({ url }) => url)).toEqual(ways.map(({ path }) => path));
    const mixed = await sent(port, { path: "/v1/messages/batches", headers: LOGIN, body: batch(OPUS, "gpt-5") });
    expect(mixed.status).toBe(400);
    expect(mixed.body).toContain("gpt-5 is not mapped to it");
    expect(upstream.received).toHaveLength(ways.length);
  }, RUN_BOUND);

  it("is refused in one sentence without a login, and nothing goes out", async () => {
    const { port } = await ownFirst(chained({ opus: [OWN_LOGIN] }));
    const placeholder = { authorization: "Bearer sk-ant-loader-proxy" };
    for (const headers of [{}, placeholder]) {
      expectRefused(await sent(port, { path: "/v1/messages", headers, body: OWN_BODY }), "this window was opened without it: open a new window, or map the model");
      expect((await sent(port, { method: "GET", path: `/v1/models/${OPUS}`, headers })).status).toBe(404);
    }
    expect(upstream.received).toEqual([]);
  }, RUN_BOUND);
});
