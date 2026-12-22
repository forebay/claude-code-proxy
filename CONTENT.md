The proxy Claude Code talks to. It is a weivel plugin that listens on `127.0.0.1` and asks forebay-library's C for
every decision: whether a request is admitted, what it is, how its body reads, which provider serves it, what to do
when one fails and how each reply is written. The plugin holds only the I/O and the order of the calls.

It reaches C only through its host: it consumes the `routing` and `anthropic` services and the `forebay.provider`
capability by id through its context, and reads its settings and writes its log through `weivel.config` and
`weivel.log`. It never loads a library itself.

## Structure

- `src/plugin.ts`: activation; listens where `routing.port` answers for the `proxy.port` setting, and on a failed
  listen is refused with `routing.port`'s own refusal, which the run publishes as the plugin's refusal.
- `src/serve.ts`: one request: `routing.arrival`, then `anthropic.route_request` with whether a body came; what the
  proxy answers itself, unless C sends it upstream, is a listing or lookup of models, from the catalog's entries through
  `anthropic.model_listing` or `model_lookup`, and a body C cannot read, with the reply of its decode; a
  messages body and a count of tokens are decoded by `anthropic.decode_request`, and every other request is walked by
  the operation of its route: another prompt, such as a batch, or a pass-through, with the key headers the route names.
- `src/walk.ts`: the loop, `routing.step` until it answers done, performing each step and reporting how it went.
  Each provider call carries a random token, and the provider's `cancel` is called with it when the client goes away
  before `handle` answered or before the stream it answered was released, so the vendor's request ends at once: before
  the first byte, while `next` waits and between two events.
- `src/relay.ts`: a provider's stream through `anthropic.stream_encode`, one encoder per provider, and the error event
  C names when it fails after bytes went out; the stream is freed through the provider's `release_stream` when it
  offers one, a client going away included.
- `src/pass-through.ts`: `routing.pass_through` and `reply_headers`, and `routing.failure` for an unreachable upstream.
- `src/catalog.ts`: the providers' models, kept by forebay-library's catalog object, which holds the rounds and the
  models; it reports each event through `routing.catalog_event`, performs the asks and sets the timers C names, parks
  each request that waits on the round C names, and reads the entries through `routing.catalog_read`. A listing waits for
  an open round; any other request reads the catalog as it stands and waits only when a step answers refresh models.
  It reports a provider that joins or leaves at once, so one that comes and goes between two requests counts too.
- `src/settings.ts`: each setting whole through `weivel.config`'s `get_tree`, and the settings file C names to the
  user from its `settings_file`.
- `src/zone.ts`: the machine's zone offset and short name at an instant, from `Intl`, which C names a reset in.

## What reaches the upstream

A request that carries a prompt reaches it only while the user mapped no model and this session had no provider. The
decision is `routing.step`'s, over the slots `catalog_read` answers; whoever wants Anthropic's own models beside others
uses the provider for them.

| the provider that would serve the model | nothing mapped | the model, or any other, mapped |
| --- | --- | --- |
| runs | served by it | served by the slot's, or by the default |
| has not answered which models it serves, or its answer was refused | waits for the round, 2 s at most, then 503 "has not answered yet", and 10 s after it was first asked "has not answered" | the same, naming it |
| ran in this session and left | 503 "is not running", naming it | the same |
| was never offered in this session | the upstream | 503 "is not running", naming it |

A count of tokens is answered as its message would be, but for a model that is served with an estimate made here, which
the log says; a batch and any other prompt is a 400 but in that one case, and so is every other request that came with a
body but the few writes `route_request` lets pass; a map that cannot be read makes all of them a 503 saying why. In that
one case `/v1/models`, a lookup and a body C cannot read go upstream too, as without the proxy. `/v1/messages/`, a
doubled slash and an escaped path are the same request as `/v1/messages`.

Claude Code repeats a 503 for over a minute without showing it, so each carries `x-should-retry: false` but "has not
answered yet", which another try may end.

The host tells a plugin nothing of the plugins it was to run beside it, so one that is enabled and did not start, or is
still to start, looks like one never offered. Through `spisor-host` no request meets that: it starts Claude Code only
once every enabled plugin runs, and refuses otherwise.

## Configuration

`plugin.json`'s `config.defaults` hold `upstream`, `proxy.port` (34567) and the placeholder credential
`proxy.placeholderAuthorization`, and the routing profile under `routing`: the tier source provider, tier order and
fallback, the tier pattern, the native model pattern, the default limits and the login command the no-model reply
names. A stored model map goes under `routing.modelMap`, each slot a list of `{provider, model}`. `settings` declares
each of those defaults by its dotted key, with its type, its layer (portable) and its label, which is what
spisor-interface lists as the proxy's settings.

The proxy owns its placeholder. `frontDoor.placeholderAuthorization` names that setting, and spisor-host's runtime
reads it when the proxy serves as Claude Code's front door, handing Claude Code the token after the loader standard's
`authorizationPrefix` as `ANTHROPIC_AUTH_TOKEN`; so the value the proxy drops on a pass-through and the value Claude
Code sends are one setting. `frontDoor.modelMap` names `routing.modelMap` the same way: the runtime hands Claude Code
each stored slot's first model under the model variables the loader standard declares, so the models Claude Code
offers are the ones the user mapped, and a user who stored no map is handed none.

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
