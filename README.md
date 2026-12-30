# claude-code-proxy

Stands between Claude Code and the AI providers, and sends each request to the provider that serves the model.

It listens on this computer only, at `127.0.0.1`. When a provider fails or reaches its limit, it answers Claude Code
with the reason or goes on with the next provider the user chose.

## Part of

- **spisor** installs and runs plugins for AI tools; its program `spisor-host` is in
  [spisor/library](https://github.com/spisor/library).
- **forebay** is the AI proxy built on it: a loader for each tool, a proxy for each tool, and connectors, which reach the providers.
  [claude-code-loader](https://github.com/forebay/claude-code-loader) starts Claude Code with this proxy in front, and
  [forebay-library](https://github.com/forebay/forebay-library) makes the decisions.

## State

Not released, and nobody has it installed yet. The versions up to 2.2.0 on GitHub are an older, different program, and
the npm package `claude-code-proxy` belongs to someone else.

## Build and test

You need Node.js 22 or newer, CMake, a C compiler and [naula](https://github.com/naula/naula), which checks out the
other repositories at the commits `repo.json` names.

```
naula siblings
npm ci --prefix siblings/typescript
npm run build --prefix siblings/typescript
npm ci
npm test
```

## Reference

The rest is for people who work on this repository or build on it.

It is a weivel plugin that listens on `127.0.0.1` and asks forebay-library's C for
every decision: whether a request is admitted, what it is, how its body reads, which provider serves it, what to do
when one fails and how each reply is written. The plugin holds only the I/O and the order of the calls.

It reaches C only through its host: it consumes the `forebay.flow.0` and `anthropic` services and the `forebay.connector`
capability by id through its context, sends what goes upstream through `spisor.http.2`, and reads its settings and writes its
log through `weivel.config` and `weivel.log`. It never loads a library itself.

## Structure

- `src/plugin.ts`: activation; listens where `routing.port` answers for the `proxy.port` setting, and on a failed
  listen is refused with `routing.port`'s own refusal, which the run publishes as the plugin's refusal.
- `src/serve.ts`: one request: `routing.arrival`, then `anthropic.route_request` with whether a body came; what the
  proxy answers itself, unless C sends it upstream, is a listing or lookup of models, from the catalog's entries through
  `anthropic.model_listing` or `model_lookup`, a lookup answering the model `routing.resolve` gives a message of that id,
  so `/v1/models/sonnet` tells what answers `sonnet` here, and a body C cannot read, with the reply of its decode; a
  messages body and a count of tokens are decoded by `anthropic.decode_request`, and every other request is walked by
  the operation of its route: another prompt, such as a batch, or a pass-through, with the key headers the route names.
- `src/walk.ts`: the loop, `routing.step` until it answers done, performing each step and reporting how it went.
  Each provider call carries a random token, and the provider's `cancel` is called with it when the client goes away
  before `handle` answered or before the stream it answered was released, so the vendor's request ends at once: before
  the first byte, while `next` waits and between two events.
  A provider's answer is reported with the account it came from, a failure too. When the step then asks for the provider's accounts, they
  are handed over as the provider lists them, and the next step says which one the same request goes to. A provider that cannot
  list them counts as having none, and the log says so.
- `src/relay.ts`: a provider's stream through `anthropic.stream_encode`, one encoder per provider, and the error event
  C names when it fails after bytes went out; the stream is freed through the provider's `release_stream` when it
  offers one, a client going away included.
- `src/meant-for.ts`: the header that names the address a window was started for, and whether a request may go to `upstream`.
- `src/pass-through.ts`: the bytes `anthropic.own_service_body` answers, `routing.pass_through` and `reply_headers`, and `routing.failure` for an unreachable upstream.
- `src/upstream-answer.ts`: one request over runtime's `spisor.http.2` and its answer, read chunk after chunk and released.
- `src/own-service.ts`: a model set to the user's own login. It hands a good
  answer on as it comes, and holds a failed one back, its body unread, until C says who answers instead.
- `src/catalog.ts`: the providers' models, kept by forebay-library's catalog object, which holds the rounds and the
  models; it reports each event through `routing.catalog_event`, performs the asks and sets the timers C names, parks
  each request that waits on the round C names, and reads the entries through `routing.catalog_read`. A listing waits for
  an open round; any other request reads the catalog as it stands and waits only when a step answers refresh models.
  An answer refused on its way into C, or by it, counts as failed, so the provider is asked again after the usual pause.
  It reports a provider that joins or leaves at once, so one that comes and goes between two requests counts too.
- `src/one-at-a-time.ts`: has C keep something in a file by one call at a time, since each takes one of the few workers that every
  request needs too, for seconds while another program holds the file; it tells the log once what went wrong,
  and a stop waits for it no longer than it is told to.
- `src/served-record.ts`: C's record of who served each model last, handed to every step and kept by `routing.keep_servers`. Both files
  are those of opencode-proxy.
- `src/settings.ts`: each setting whole through `weivel.config`'s `get_tree`.
- `src/zone.ts`: the machine's zone offset and short name at an instant, from `Intl`, which C names a reset in.

## What reaches the upstream

**While the user has chosen no model, their own Claude login answers**, whichever providers are installed and whether or not
they have models, and no provider gets a prompt. A window that is open follows with its next prompt once a model is chosen,
and back once the last one is taken out, unless it was opened while models were chosen: it then asks by the tiers' names,
which are none of the login's models, and is told to open a new window. A prompt that is on its way to a provider when the
last choice goes never goes on to the login, and Claude Code is told not to repeat it; one
it repeats after a failure from before that looks like a new prompt, which nobody can tell from one. What is refused meanwhile, each saying that no model is chosen and how to choose one: a window that was opened
without the login, and one that asks for a provider's model, which is told to pick one of the login's with `/model`, since Claude
Code keeps the pick for new windows.

**Once anything is chosen**, a request that carries a prompt reaches the upstream only for a model the user set to their own
login, below. The decision is `routing.step`'s, over the slots `catalog_read` answers and, before anything is refused, over
what runtime's `spisor.session` tells of every enabled `forebay.connector`.

| the provider that would serve the model | the model, or any other, chosen |
| --- | --- |
| runs | served by the slot's, or by the default; a model picked by its id with `/model` answers itself, and a refusal of one names that command, since Claude Code keeps the pick for new windows |
| runs, but no longer offers the chosen model, or never did | 503 "does not offer it", naming the chosen model, or the next target |
| has not answered which models it serves, or its answer was refused | waits for the round, 2 s at most, then 503 "has not answered yet", and 10 s after it was first asked "has not answered", naming it |
| ran in this session and left | 503 "is not running", naming it |
| was to run and is starting, late, paused or not reached yet | 503 "is not there yet", naming it and the reason the window was told |
| was to run and was given up, could not start or was left out | 503 "is not running", naming it and the reason |
| runs, but the user switched it off | 503 "is switched off", naming it and how to go on, or the next target |
| was enabled after the session began | 503 naming it and what to do |
| was never to run in this session | 503 "is not running", naming it |
| cannot be told, as the session's records cannot be read | 503 "is not running", naming it |

**A choice that cannot be read is no missing one.** Settings that are damaged, or gone after they were there, leave the models
as they were chosen last. When none was, every prompt is a 503 saying what to repair, since the user may just have chosen a
provider, and so it is in a session that starts after the chosen models went missing, which the note
runtime keeps of the remembered setting `routing.modelMap` tells: the user chooses them again, or picks "Start with your
Claude login" in the interface. Only in a session without any provider does the login go on answering, as nobody else can be meant.

A count of tokens is answered as its message would be, but for a model that is served with an estimate made here, which
the log says; a batch and any other prompt is a 400, and so is every other request that came with a body and every other
write, unless every model it names goes to the login; a map that cannot be read makes all of them a 503 saying why. While
nothing is chosen `/v1/models`, a lookup and a body C cannot read go upstream too, as without the proxy, but for a body
that names no model of the login's. `/v1/messages/`, a
doubled slash and an escaped path are the same request as `/v1/messages`.

Claude Code repeats a 503 for over a minute without showing it, so each carries `x-should-retry: false` but "has not
answered yet" and "is not there yet", which another try may end. Those two close the connection, since a provider that
is late joins only while nobody is connected to the proxy.

A session keeps the providers it began with until its last window closes. **One switched off meanwhile gets no
prompt from that moment**, from any window. A model only it serves is a 503 that names it, so no prompt and no earlier turn
goes to Anthropic for it. Before each request, and again after each target that failed, the proxy asks runtime's
`spisor.session` which are off, which reads the loader's settings files and nothing else. An answer that is running ends as it is,
and one switched on again serves the next request. Settings that cannot be read, as while an editor writes them, leave every
provider as it was, and the log says so once. A provider is switched off with the plugin that provides it, which
the plugin host says, whatever name it answers; the map and every message know it by that name. Of two plugins that answer
one name each is asked for what it alone offers, also while one of them is off or has not answered, and neither for a model both
offer. **A chosen model that is gone or mistyped, one picked with `/model` too, is replaced by nothing but the next one the user put
behind it**, else the
prompt is a 503 that names it, whatever else its provider offers. One enabled
since takes no conversation away from Anthropic in the
middle of it, and joins the next session. The reason a provider is missing can hold paths and a plugin's own words, so it goes
to Claude Code's screen and the log alone, never upstream.

**A model that two providers offer is listed for each, as `<provider>:<model>`**, and one that a single provider offers by
its own id, unless that id begins with a provider's name and a colon. The full id always means that provider: once that one
is gone it is refused, or goes on to what the user put behind that very model in a slot, which may be another provider's. A
prompt for the plain id of a model two offer goes by the user's slot that holds it; with none, to the running one of them that
served it last. With no such record, or with two slots that hold it at different providers, it is refused, naming the ids to pick from. While a provider may still answer that it offers the
model too, a plain id no slot holds waits for one round and is then refused, naming the full id that is sure, unless the one that offers it
served it last; past a provider
that failed or is silent it is served, which the log and a line before the answer say.

**A plain id stays with the provider that served it**, also after a restart: which one that was stands in `served.json` in the
plugin's own folder. While that provider is down or silent the prompt is refused, naming it and the one that offers the model
too, rather than sent to somebody the user did not choose. Once the user switched it off or removed it, or it offers the model
no more, the other one serves, which the log says once (`alpha serves ..., which beta served before`) and a line before the answer.
C holds who served each model last in memory: read once at the start and again after each request, by one call at a time that no request
waits for. So what another running session's proxy wrote counts here from the prompt after the next one at the latest, or later while another
program holds the file; what this one learned itself counts at once. Of two choices the newer one stays in the file, whoever writes last;
a time more than ten minutes ahead counts as unknown. **Until the file was read once, a prompt whose
provider depends on it has it read again and waits for that, two seconds at most**, which C asks for by a step of its own: more than one
provider offers the model, or one does and the session has another that the user did not switch off. It then goes on as with an empty record, which the log
says once. After three such waits in vain a prompt waits a tenth of a second at most, enough for a file that can be opened again. What such a prompt chose never replaces a choice the
file turns out to hold. A stop tries a write that failed last once more and waits three seconds at most for the file; what is not written
by then is lost.

**The line stands before the first answer of each window**, once for each model and provider, in answers a user reads in a
window alone. It is taken off what this proxy sends later, to a provider, to the user's own login and upstream, so no model behind it
reads it. A conversation that goes on past the proxy keeps the line, and Claude reads it there: one that a plain `claude`, started
without the loader, resumes. The conversations inside a batch are sent as they came too. A block of the assistant that is exactly such a line is taken off too, whoever wrote it.

## Who may use the proxy

**Only the windows of its session.** The proxy holds the user's keys and sends requests on their login, and any program of the
computer can reach a port. So the address a launch hands Claude Code begins with a secret of the session, `/<secret>/v1/...`,
which the manifest asks for with `frontDoor.entry`. The proxy asks runtime's `spisor.session` for it at its start, and does not open
without it, and again before each request. `forebay.flow.0`'s `arrival` compares it before anything else is looked at and answers
the path without it, so nothing after that can log it, answer it or send it on. A request without it is a 403; `/health` alone
stays open, and says nothing. The log says the first one that is refused and at the end how many there were, never
what they asked for, and each window is told once, before the next answer of a provider. A window left over from a session
that ended is no such program: `spisor.session` tells the last eight secrets too, and one of them gets a 503 that says to close it
and start again. A 403 would have Claude Code take the user's own login for refused.

**A request goes upstream only where its window was started to send it.** `upstream` is read when the proxy starts, and the
launch that let the user's own login through may have read another one since. So a launch has Claude Code send the address it
went by in `x-claude-code-proxy-upstream`. The proxy takes the header off as the request comes, so no log and no service sees
it, and compares it with its own `upstream` right before it would send the request there. When they differ, or a request carries a login of the user's own, whichever headers `routing.pass_through` calls secret,
and no such header, nothing is sent: it is a 503 with `x-should-retry: false` that says to close every window and start again. A request with the
placeholder needs no header, and one a provider serves is not asked for it.

**The request goes out over `spisor.http.2`**, so it takes the proxy the environment names (`HTTPS_PROXY`, `ALL_PROXY`, not for
a host in `NO_PROXY`), else the system's, and reaches no address but `upstream`. Its answer comes back as it was sent: every
repeat of a header, the body still compressed, and a redirect as it is, which nobody follows. It may be silent for an hour, as
while a model thinks. When Claude Code goes away the request ends with it, before the answer began too, and a stop of the proxy
waits up to three seconds for the requests it ended.

What this does not keep out: a program with the user's own rights, which can read the secret and the keys as well, and one
that Claude Code starts, which inherits its variables. Claude Code shows the address in `/status`, and writes it to its debug
file and, with its model discovery on, to its cache.

## What changes while windows are open

**A model the user chooses answers from the next prompt on**, in every open window; an answer that is running ends as it is.
Before each request the proxy asks runtime's `spisor.session` for `routing.modelMap` as it stands and hands it to the catalog. A file
that is cut short or gone, or that holds no map, leaves the models as they were, and the log says so once. The rest of the
settings are read at the start. A window asks by a tier's name (`opus`), so it follows; its own login newly chosen for a tier
is the exception, since that login answers only Claude Code's own names, and a window opened without it sends none. The next
target answers there, and the window is told so once, before an answer; with nobody behind it the 503 says to open a new one.
A model that was added a moment ago is not listed yet, so the first prompt after such a change waits for its provider's list.

**A prompt that runs follows the map too.** Both are read again after each target that failed, which may take minutes: one the
user took out by then gets nothing, their own login above all, and one they put in may be asked. No target is asked twice
for one prompt, as a vendor may have done the work of a call that ended in a 504. A limit that ends within five seconds is the
exception: it is waited out once and the same account asked again, since any other has the whole conversation to read anew. The
map counts again after the wait, and up to half a second is added by chance, so that many who wait do not ask at once.

**A provider that cannot serve leaves the prompt to the next target** as one that is limited does: at a 401, 402, 403, 410, 502,
503, 504 or 529, which a paused endpoint and a refused key are too. A 400 or 500 stays Claude Code's. A refused key is told in the
answer of the next target or account, naming its account, once in every window until it is taken, by the rules for the line of a refused login below. With no
target left it is a 503 that says so: at a provider's 401 Claude Code would renew the user's own login and stop at `/login`.
After a 410, which says that a model went, the providers are asked anew for theirs; a model that is then not listed any more is a 503
that names it, and no other model of its provider answers in its place.

## The user's own login

`{"ownLogin": true}` in a slot of `routing.modelMap` sends its model to `upstream` on the login Claude Code sent, alone or in an order
with providers: `"opus": [{"ownLogin": true}, {"provider": "groq", "model": "llama-3.1-70b"}]`. The request goes out as it
came and the answer comes back as it came, compressed ones and streams included; the login is in no log and no file.

- The next target answers when the service answers 402, 403, 429, 502, 503, 504 or 529 or cannot be reached, always before a byte went
  to Claude Code. With none left Claude Code gets the service's own answer. An error inside a stream that began with a 200
  goes through as it came, since seeing it would need the body read.
- **A 401 is Claude Code's first**, which renews its login and asks again. It does so for what it streams, so only that counts,
  and not the probe of its limits a window begins with. Refused again, or within a minute of another login's refusal in
  the same window, as a renewed one that is refused too, the next target answers, and the first answer that comes in a window
  then begins with a line that says to sign in again. Refusals are kept per login, so windows with different logins do not
  mix, the line comes once in every window the refused login is used in, and a window is told by the session Claude Code names in `x-claude-code-session-id`. Only a window gets the
  line, which Claude Code tells by its user agent (`src/user-window.ts`); `claude -p`, the SDK, a subagent, a summary and a
  structured answer have the log alone. The line is cut out of the conversation before any model reads it. The login is
  asked at every request all the same, so a new one takes over by itself.
- After a 429 to a message the login is passed over for that model until the reset the answer named, while another target
  runs. `src/own-memory.ts` keeps the time in memory, for the login too: it is told from another by a digest under a key
  drawn at each start, so nothing of the login is kept. A limit on counting tokens holds no message back.
- When every target is limited, Claude Code is told the first reset, at which one of them answers again.
- **A provider before the login that is late** joins only while nobody is connected, so an answer in its place ends the connection.
  One request right after another still leaves it no gap, and the login answers meanwhile; the launch says so.
- A model the user set to nothing goes there only when the login comes first in the first filled slot.
- Counting tokens and a lookup go the way of the model; a batch when every model in it is set to the login.
- Without a login, that is with the placeholder or none, such a model is a 503 that says to sign in, unless another target runs.
- **One change is made to a request**: thinking another provider wrote is cut out, since Anthropic answers a thinking block it did
  not sign with a 400 (read on 2026-12-23 under `https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting`).
  A provider's thinking therefore reaches Claude Code with a marked signature (`forebay:`, alone where the provider signed
  nothing), and Anthropic's own never reaches a provider. A provider gets the thinking back without the mark, and what it did not
  sign with an empty signature. The same is cut from what goes upstream in a session without a provider. Thinking without the mark
  goes as it came, as an `upstream` may be a service whose models sign nothing; a block of a provider's that broke off before it
  ended, unsigned, is such a one too.
  A batch is not looked into, so marked thinking in one reaches the service, which refuses it. Claude Code sends no batches.
- Of an answer with several `set-cookie` headers one is handed on, and a header of the request with letters outside ASCII
  arrives encoded twice. Claude Code sends and reads neither.

## What goes past the proxy

With a base URL set Claude Code asks it for `HEAD /api/hello`, `/v1/messages` and `/v1/messages/count_tokens` alone
(observed with 2.1.355). All else it sends straight out, whatever provider serves the models, and no proxy can stop it;
Claude Code's own settings can:

| what | carries | switched off by |
| --- | --- | --- |
| `/feedback`, `/bug`, `/share`, once the user confirms | **the conversation, code included**; to a local archive instead when the session has the proxy's placeholder and no login | `DISABLE_FEEDBACK_COMMAND=1` [1][2][3] |
| the survey's question whether Anthropic may look at the transcript, on "Yes" | **the whole transcript** | `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1` [1] |
| usage telemetry, to Anthropic and Datadog | no code, prompt or path, says the documentation; none seen in the batches | `DISABLE_TELEMETRY=1`, which also stops the survey and the feature flags [1][2][4] |
| feature flags | not documented | `CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1` [2] |
| the check before a WebFetch | the host name of each page fetched | `skipWebFetchPreflight: true` in `settings.json`, and nothing else [1] |
| connectors of claude.ai, for a login | what a connector is called with | `ENABLE_CLAUDEAI_MCP_SERVERS=false` [2][4] |
| updates, release notes, the state of a pull request, whether fast mode is available | not documented | `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` [2][3] |
| signing in and renewing a login | the login | needed [4] |

`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` set to any value, `0` too, switches off the first four rows and the updates
together, and not the WebFetch check [1][2]. Without the feature flags some features are missing; `env-vars`
lists them. Error reports are sent only when Claude Code talks to the Claude API directly, so not beside this proxy [1].

Read on 2026-12-22 under `https://code.claude.com/docs/en/`: [1] `data-usage`, [2] `env-vars`, [3]
`llm-gateway-connect`, [4] `network-config`. The installed 2.1.354 holds each of these names.

## Configuration

`plugin.json`'s `config.defaults` hold `upstream`, `proxy.port` (34567) and the placeholder credential
`proxy.placeholderAuthorization`, and the routing profile under `routing`: the tier source provider, tier order and
fallback, the tier pattern, the native model pattern, the default limits and the command the no-model reply
names. A stored model map goes under `routing.modelMap`, each slot a list of `{provider, model}` or `{ownLogin: true}`. `settings` declares
each of those defaults by its dotted key, with its type, its layer (portable) and its label, which is what
spisor-interface lists as the proxy's settings, those marked `advanced` below the port, the one its users may need.

The proxy owns its placeholder. `frontDoor.placeholderAuthorization` names that setting. The run that
serves the proxy as Claude Code's front door publishes its value in its ready record, as `frontDoor.authorization` beside the
`address`, which is there without the session's secret, and the launch hands Claude Code the token after the loader standard's
`authorizationPrefix` as `ANTHROPIC_AUTH_TOKEN`; so the value the proxy drops on a pass-through and the value Claude
Code sends are one setting. `frontDoor.modelMap` names `routing.modelMap` the same way: the runtime hands Claude Code
each stored slot's name to ask by, and its first model's to show, under the model variables the loader standard declares, so the
models Claude Code offers are the ones the user mapped, and a user who stored no map is handed none. A slot that holds the own login is handed
none either, so Claude Code asks for its own model, the only one that login answers.

**A size no provider stated is left out of the listing**, `max_input_tokens` and `max_tokens` alike, never filled in with
one that looks like the model's own: what to assume is the loader's to decide, and spisor-host's launch, which reads
the listing, takes a missing window as unknown. `routing.defaultContext` is 0 for that reason; a user who sets it has it
listed for every such model. `routing.defaultOutput` is only what a provider is sent for a request naming no maximum.
Claude Code itself reads no size from a listing: it asks for one only with
`CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`, and keeps the ids and names alone (observed with 2.1.355). Told nothing
of the window by a launch, it assumes 1,000,000 tokens for a model it does not know.

## Testing

`npm test` builds forebay-library's `forebay_library` and spisor/library's `runtime` and test-only `runtime_testing`
with CMake into `native/` (`scripts/native.ts`), builds and type-checks, and runs vitest. `test/proxy.test.ts` has
`runtime_testing` lay out a temporary home through runtime's own writers, the four `SPISOR_*` places under it, and
install the proxy and the test provider of `test/fixtures/provider/` into it, so the layout has one owner in C; it
runs `runtime` under weivel/typescript's `startHost` in process, and sends each case as a real HTTP request to the
listening proxy; `test/fixtures/proxy/` is the proxy under a context whose providers a case can end while it runs, and
`test/fixtures/upstream.ts` is the local upstream a pass-through reaches.

The siblings are pinned in `repo.json` under `siblings/`, each nested one at the path its parent's build reads:
`typescript` with its `core`, `standard` and `conformance`, `forebay-library` with its `library`, `core`, `standard`
and `c`, and `library` with its `core`, `standard` and `c`. `siblings/typescript` is installed and built first
(`npm ci` and `npm run build` there), which needs CMake and a C compiler as the two native builds here do.

## License

[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
