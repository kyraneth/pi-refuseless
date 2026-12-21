# pi-refuseless-tether — provider details

The reference behind the [README](README.md): exact login, catalog, effort, pricing, credit and retry semantics, and what was and wasn't verified.

A native [Refuseless](https://refuseless.com) provider for [Pi](https://pi.dev): validated API-key login, an authenticated live model catalog, reasoning controls, token pricing and credit visibility.

## Install

```sh
pi install npm:pi-refuseless-tether
```

Requires the native provider API in Pi 1.10.0 (the tested version) or a compatible newer version, and Node.js 22.12+ on the 22 line or 24+ (pi-tether-core's range). Its one runtime dependency, its first, is [pi-tether-core](https://github.com/kyraneth/pi-tether-core), pinned to an exact version, for catalogs, usage and the shared allowance reader. Pi's host packages remain peer dependencies.

To try a local checkout without installing it:

```sh
pi -e /absolute/path/to/pi-refuseless
```

## Get a key

Sign up at [refuseless.com](https://refuseless.com), then create an API key in your account.

## Login and select a model

Run `/login`, select **Refuseless API key**, and paste your key into the secret prompt. Leading/trailing whitespace is removed. Empty keys are refused; a free `GET /v1/credits` must succeed before Pi saves the credential. A 401 gives an invalid/expired/revoked-key error. A gateway/WAF can instead return 403; that also refuses login.

Pi owns credential storage in its selected agent directory and implements `/logout`. The package never writes keys itself. Alternatively, supply `REFUSELESS_API_KEY` through your existing secret manager/environment. A stored key takes precedence. Logging out removes the stored key, not an environment variable; unset that variable to stop using its fallback.

Start an online Pi session, run `/refuseless refresh`, then use `/model`. Run `/refuseless` to see credits, the catalog count, whether its binding is verified, and whether Pi's effective provider matches the registered one.

### Discovery and storage

The route is fixed: `https://api.refuseless.com/v1`. The adapter reads the authenticated `GET /models` with the exact key core bound for this refresh. It translates the vendor fields without looking up the key again. It registers one native provider through `pi-tether-core/catalog`. Core owns restoration, visibility, merge and retirement decisions, and publication through Pi's model store. The extension does not read Pi files, prefetch in the factory, or maintain a second model cache. It binds the actual registry at session start and asks Pi for a background refresh there.

Refuseless attests no account ID. Core binds a snapshot to the exact key with an install-local HMAC-SHA256 tag in Pi's store, never a raw key or a public digest. Two keys for one account are distinct. Legacy entries are not reused. The install secret is private to core; a missing or changed secret cannot prove ownership. Unsafe storage is refused, not repaired. On each allowance lookup, the adapter checks the live key against core’s binding. A confirmed mismatch triggers a checked clear and refresh through Pi, even if the allowance reader missed an intervening switch. A key change resets the credits display without clearing a catalog Pi already verified for that key.

Background reads update listed models but never retire missing models for the same key. **Only a successful `/refuseless refresh` follows a complete live list exactly**, even an empty one. The command names additions and removals and reports whether Pi saved the result. A bare forced Pi refresh does not authorize retirement. An interrupted or unacknowledged write is not replayed. A partial core receipt can ask once about retained omissions; confirmation is a separate offline check. Complete answers need no confirmation.

A missing ID, duplicate, malformed row, invalid page or incomplete response rejects the entire list. An identified row without `vision` signals the [billing-outage fallback](https://docs.refuseless.com/api/models.md). Core's normal partial merge can replace known details, so the adapter treats that list as unavailable: no additions, updates or retirements. A cold installation must wait for live data. Network failures and bare 401s are not sign-outs; only a documented authentication refusal on 401 is positive evidence.

### Admission and Pi/core limits

The private `refuseless` API has no alternate dispatcher. A cached selection alone never authorizes inference. Every attempt checks the request key, ID, effort, modalities and published limits against the current row. A verified model normally needs no network preflight. A model retained after a background omission needs a live check before every send until a refresh lists it again. After a confirmed missing-model response, only a live check at send time that lists the ID again clears that refusal. A catalog refresh alone cannot clear it. If discovery is unavailable or the live evidence is incompatible, inference is refused without substitution. After any server-directed wait and other preparation, the transport rechecks the effective provider immediately before sending. The separate low-credit warning can request a free prompt count before transport, as described below.

Between refreshes, Refuseless may change a price. The service charges the new rate while Pi still shows the previous rate and estimates until the next refresh.

- **Key changes.** Core checks the exact request credential against the verified binding. If a different key reaches the stream guard, it refuses the request and invalidates the old list. The adapter clears the credits display and checks whether core still needs a refresh. Pi’s own refresh can complete a pending key change. The adapter runs its startup, key changes, forced refreshes and confirmations one at a time. If the key changes again during discovery, the adapter rechecks the latest key before the next queued operation. Send again once it finishes; there is no automatic replay. An absent or empty send key is refused without invalidating the catalog.
- **Offline and early selection.** Pi may look up `--model` or `--list-models` before registry readback or even before restoring the store. A cold CLI lookup can miss models. A matching key supplied by Pi or the environment verifies the restored binding without a network read. A mismatch hides the old list. Without a witness, provisional rows may still appear; the command labels this state and withholds unverified prices. A provisional row cannot authorize a keyed request until a refresh verifies the binding. Pi may keep old picker, scoped or selected model objects, including when it applies a runtime `--api-key` after selection. Use an online refresh and reselect.
- **Overrides.** Remove the `refuseless` entry from `models.json`. Core compares the provider URL and effective rows, and rejects detectable overrides or unexpected headers before transport. Missing registry readback is not admission. On an empty native list, Pi can hide header, compatibility and auth-only overrides from readback; foreign-API rows may bypass this provider entirely. The adapter never uses a configured alternate endpoint.
- **Storage.** Pi can reject malformed data before the provider runs. Failures are reported without quoting raw causes. Core checks the prior image before destructive changes, but Pi does not offer a conditional write. Concurrent writers sharing an agent directory can still lose updates. A memory-only change does not survive restart.

### Names, images and output limits

Names are deterministic readable versions of IDs. **“(refusal-removed weights)” comes only from `abliterated: true`**, never from an ID suffix. Image input is enabled only when `vision: true`. Context windows come from `context_length`; a missing usable ID/context, malformed rates or non-USD pricing invalidates the answer.

**Names don't identify checkpoints.** The catalog has no name, checkpoint or version field. Refuseless documents its lineup as "named ids, not base checkpoints", and "the response always echoes your public id" ([Models](https://docs.refuseless.com/models.md)). So neither the catalog nor the documented reply metadata identifies the exact weights behind an ID. An ID is not a checkpoint pin: Refuseless can change the weights behind it without renaming it, and two IDs can look alike in Pi while serving different checkpoints. The vendor's model page, [refuseless.com/models](https://refuseless.com/models), shows checkpoint labels for some models (for example the DeepSeek V4.1 Flash entries). That page isn't an API, so this package doesn't read it.

Each model's output limit is the catalog's `max_output_tokens`, the limit the gateway enforces (reasoning tokens included). Only when a live row omits it does the package use **131,072 tokens**, capped by context length, from [Refuseless's official Pi example](https://docs.refuseless.com/sdks.md), labelled as a documented fallback. A present but malformed value (not a positive safe integer within the context window) rejects the reply. Requests may end sooner because the prompt leaves less room in the context window, because of available credits, or because of model behavior.

### Reasoning effort

Effort levels are read per model from the authenticated catalog. To generate a table from a saved catalog response, run `node scripts/effort-table.mjs <catalog.json>` from a source checkout. Shift+Tab cycles only offered levels: every level the model offers that Pi can express is mapped, and unsupported levels map to `null`, so there are no duplicate-behaving entries. An explicit effort list, even an empty one, replaces the previous supported levels. An absent field preserves them. Unknown levels are ignored without dropping the model. Pi may clamp a selection in its own UI, but the transport refuses a requested effort the verified or live row does not offer rather than substituting another. Supported `off` sends **`reasoning_effort: "off"`**, rather than omitting the field and accidentally invoking the server default.

With no explicit selection, the extension uses `reasoning_default` when a verified live picker hint is available. Core does not persist that vendor-specific field. CLI `--thinking` / model suffixes, scoped levels, per-model/global settings, and existing conversations win. Reloads/restores do not reset effort. Switching from a non-reasoning model uses the new model's default only when no setting chose a level; reasoning-model switches retain Pi's usual carried level. Embedded SDK callers should set an explicit level after startup if their selection's provenance is not visible to extensions; Pi does not expose that provenance in `session_start`.

## Pricing and usage

Prices are USD per million tokens, directly from the authenticated catalog:

```text
cost = uncached_prompt_tokens × input_per_m / 1e6
     + cached_prompt_tokens   × cached_input_per_m / 1e6
     + completion_tokens      × output_per_m / 1e6
```

Completion tokens include reasoning tokens. Cache write cost is zero. Missing pricing gives four null rates and a **(pricing unknown)** picker marker. No hold is estimated. The tether keeps observed counters, marks the cost unavailable and records null amounts, not Pi's calculated zero. Pi's own footer or session display can still show zero or omit unknown spend. For priced rows the transport explicitly declares that cache writes are not charged. Discounts are already included in returned rates. Above a `long_context.threshold`, the tier applies to the **whole request, including output**; Pi's `calculateCost` uses the same strict-greater-than threshold and includes cached input when choosing the tier. Zero/missing-price entries and long-context behavior are tested.

## Credits

Credits come from the free [`GET /v1/credits`](https://docs.refuseless.com/api/credits.md) read, kept as two separate rows because they mean different things:

- **Account** (shared by every key on it): `balance` and `reserved`.
- **This key**: `available` (what a new request can reserve: balance minus reserved, capped by the key's budget), `key_spent` (with its `since`, or all time), and the spending cap still left, `key_limit`, which is the key's budget or its workspace's limit, or none.

So a capped key on a large account says so: in interactive Pi or RPC, `/refuseless` shows both rows, names the cap as the limit when it is lower than the account's free balance, and adds the active model's pricing. The footer shows **Refuseless $X.XX** using this key's _available_ credit, adding `(key cap; account $Y)` when the cap is the limit, while a Refuseless model is selected. It updates at session start, model selection, agent start and after each turn. The time shown is Refuseless's own `updated_at` (seconds). A failed read keeps the last good reading and marks it `(last read failed)`; a reading whose time is missing or ahead of this machine's clock is marked `(unconfirmed)`. Pi 1.10.0 has no auth-change event: an idle footer catches up on the next turn or `/refuseless` after login/logout. A different key, or none, never shows the previous key's amounts.

Refuseless doesn't report plan allowances or promo credits, so they are **unknown, not zero**: a request can still run on them while available is $0. The reading is marked incomplete for that reason.

The same reading is offered through [pi-tether-core](https://github.com/kyraneth/pi-tether-core)'s shared allowance bus: `/tether-usage refuseless [refresh]` and the model-callable `provider_allowance` tool show it beside other providers' readings, and each reading is recorded once in the session journal as a `pi.provider.quota` fact. The reader compares keys only in memory and exposes an opaque generation, not a credential. Failures are classified (expired key, permission, throttled, billing unreachable, invalid response) without repeating the server's text.

Vendor reads are coalesced and spaced at least one second apart to respect the API's 60 credits reads/minute/key limit within this extension instance. An explicit `/refuseless` or refresh waits for the spacing; footer updates never hold a turn and use the last reading instead. Other Pi processes or clients sharing the key also consume that server limit; there is no cross-process limiter. A 429 never triggers a package polling loop. UI notifications/footer are unavailable in `-p` and JSON modes; RPC UI notifications were tested.

Before a request, known available credit is compared using only the verified catalog row, never a retained selection’s rates. If the key or binding changes during the check, the warning and any outstanding count result are discarded. The worst-case hold Refuseless reserves is the prompt's input tokens plus the requested output ceiling, at current uncached rates. A low balance produces a **warning, never a block**, at most once per agent run.

The prompt is first estimated from its UTF-8 bytes (including tool definitions, excluding image data), which needs no network. When input tokens are priced and either that estimate would warn or the prompt has images, the package asks Refuseless's free [token count](https://docs.refuseless.com/api-reference/completions/count-message-tokens.md) for the prompt (translated to the Messages shape that endpoint takes) and uses it instead; the warning then says so. Measured on 2026-12-16 with real Pi requests, the hold Refuseless reserved equalled that count exactly on `kimi-k3.1-pro-abliterated` and `ergo-1.0`, images included, and was 17 tokens higher on `glm-5.3-abliterated`; the byte estimate ran about 3.5 times higher for text. The count is the same for every model and key, and the turn's cancel stops it. If the count can't be had (an unknown message part, a remote image URL, a failed call), the byte estimate is used. Plan/promotional allowances can allow calls even with zero paid credit. Top up or reduce the requested output if a reply is cut short.

## Errors and compatibility

Refuseless HTTP statuses and error codes are surfaced by Pi's OpenAI Chat Completions adapter; mid-stream credit errors remain errors, not successful partial answers. After a failed reply the package adds advice for Refuseless's actual [error code](https://docs.refuseless.com/guides/errors.md), because the four 402s ask for different things: `insufficient_credits` and `insufficient_credits_for_hold` need a top-up (or, for the hold, less requested output), `key_budget_exceeded` needs the key's budget raised (a top-up won't help), and `key_daily_budget_exceeded` resets at the time Refuseless gives. Login and credits use sanitized status/code errors. Catalog notices use local reasons, never server prose.

A documented `404 model_not_found` ends the request without retry or substitution. The reply names the ID and recommends `/refuseless refresh`. A chat request for a nonexistent model left balance, reserved, available and key spend unchanged while the credits timestamp advanced (observed 2026-12-20). This is an observation, not a billing guarantee for chat.

Each request is also recorded in the session journal through [pi-tether-core](https://github.com/kyraneth/pi-tether-core)'s request recorder: a `pi.provider.retry` notice for a 429 with `retry-after`, and for a failed reply a terminal `pi.provider.error` with its category (credit, throttle, capacity, auth, permission, server, protocol), whether a spending limit caused it, the HTTP status and, for a daily budget, when it resets. The reply carries the public request reference and the error's observation ID, so the two join. Only the HTTP status and Refuseless's documented code are used, never the server's message; a code Refuseless doesn't document counts as no code, so it is never shown or recorded. A category counts as confirmed only when Refuseless's own code says so; a bare status or a code recognized in Pi's error text is recorded as uncertain. When Pi's SDK retries inside one request, the record describes the last attempt. Pi's own journal entry for the reply still keeps Pi's error text and the model name the server reported; this package can't change that. For example, Refuseless's gateway answered a rejected key with an HTML 403 challenge page in a live test (2026-12-16), not the documented 401. Each turn's token usage is recorded the same way.

`429 model_busy` / `model_warming` and 5xx errors use Pi's ordinary retry policy. Pi 1.10.0 defaults SDK/provider retries to zero; its outer agent retry does not itself read `retry-after`. A small transport wrapper therefore remembers the server's not-before time after a 429 and waits before the **next host-authorized request** for that model and key (a throttle on one key never delays another; the key is compared in memory only), with cancellation support. When several 429s arrive together, the latest not-before time wins. A daily-budget 402 records its reset time but never makes the next request wait. It adds no attempts, retry loop, retry count or invented delay; the delay comes only from the actual header. If Pi's SDK retries are enabled, they already wait and the wrapper adds no second wait. Both default-path gating and native SDK retry-after are tested with synthetic 429s; real saturation and credit depletion were not induced.

Requests use the system role for instructions, OpenAI-style reasoning effort, `max_tokens`, and stream usage. The provider disables OpenAI `store` and uses Pi's existing adapter to preserve reasoning content.

## Migrate from models.json

A `refuseless` provider/model entry in `models.json` overrides package models with the same IDs, including stale prices, input capabilities and effort maps. Back up your configuration, remove the old `refuseless` entry (leave unrelated providers alone), install this package, then `/login` or use the environment fallback and reload Pi. Do not copy a literal key into package files or diagnostics.

## Development

```sh
npm install
npm test
npm run typecheck
npm run scan:public
```

Development dependencies are pinned for the unit suite; Pi host packages are peer dependencies requiring 1.10.0 or newer. To test selection after session start against a local catalog with 19 concurrent Pi processes sharing an isolated agent directory, run `node tests/concurrent-startup.mjs "$(command -v pi)" src/index.ts`. Tests cover catalog conversion/persistence, native cost tiers, reasoning clamping/wire payloads, validated login/logout, key-change races, credits, UI hooks, streamed errors, server-directed cancellation and retry-after under both host retry paths.
