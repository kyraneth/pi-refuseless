# pi-refuseless-tether — provider details

The reference behind the [README](README.md): exact login, catalog, effort, pricing, credit and retry semantics, and what was and wasn't verified.

A native [Refuseless](https://refuseless.com) provider for [Pi](https://pi.dev): validated API-key login, an authenticated live model catalog, reasoning controls, token pricing and credit visibility.

## Install

```sh
pi install npm:pi-refuseless-tether
```

Requires the native provider API in Pi 1.5.2 (the tested version) or a compatible newer version, and Node.js 22+. No runtime dependencies beyond Pi's host packages.

To try a local checkout without installing it:

```sh
pi -e /absolute/path/to/pi-refuseless
```

## Get a key

Sign up at [refuseless.com](https://refuseless.com), then create an API key in your account.

## Login and select a model

Run `/login`, select **Refuseless API key**, and paste your key into the secret prompt. Leading/trailing whitespace is removed. Empty keys are refused; a free `GET /v1/credits` must succeed before Pi saves the credential. A 401 gives an invalid/expired/revoked-key error. A gateway/WAF can instead return 403; that also refuses login.

Pi owns credential storage in its selected agent directory and implements `/logout`. The package never writes keys itself. Alternatively, supply `REFUSELESS_API_KEY` through your existing secret manager/environment. A stored key takes precedence. Logging out removes the stored key, not an environment variable; unset that variable to stop using its fallback.

Use `/model` to select Refuseless, or:

```sh
pi --model refuseless/deepseek-v4.1-flash-fast --thinking off
pi --list-models refuseless
```

The catalog is fetched with your key from `/v1/models`. It reflects account-specific access and current rates. Pi persists the snapshot in its own model store, so `--offline --list-models refuseless` and `--offline -p` can select cached models. Offline mode disables catalog network activity, **not inference**. A first-ever offline start without a snapshot has no Refuseless models.

**The snapshot belongs to the key that fetched it.** Refuseless exposes no account ID, so the stored snapshot is tagged with a one-way SHA-256 digest of the endpoint and key (never the key itself). The key in effect is Pi's credential for `refuseless`: the stored `/login` key, or a runtime `--api-key`, else `REFUSELESS_API_KEY`. A different key, a logged-out session, or a snapshot from an older version without the tag shows no Refuseless models until that key's own catalog is fetched, and a new key's answer is never compared against another key's list. When Pi asks which models are available with the credential in effect (for example `--list-models`, or the model picker loading its list), a catalog belonging to another key is hidden, even if Pi could not refresh after a credential change. Two keys on the same account are treated separately. After `/login` with a new key, Pi's usual post-login refresh fetches that key's catalog.

Limits that belong to Pi rather than this package:

- **Model objects Pi already holds.** Pi's model picker first shows its cached list, and keeps scoped model selections and the currently selected model as objects it already has. After a key change, those can still name the previous key's models until Pi reloads them. Requests always authenticate with the current key, so Refuseless rejects a model that key lacks.
- **`refuseless` entries in `models.json` are not supported.** This covers models, `apiKey` and `baseUrl`. At startup the package cannot see a key or endpoint configured there. With `REFUSELESS_API_KEY` set as well, it can show that key's catalog while Pi authenticates with the configured key, and it fetches startup discovery from the default endpoint. Later network refreshes use Pi's configured endpoint and key, but the availability check cannot see a `models.json` key, so that catalog stays hidden.
- **`--api-key` together with `--model`.** Pi chooses the startup model before it applies a runtime `--api-key`. The first request can therefore name a model from the stored key's catalog while authenticating with the runtime key; Refuseless rejects a model that key lacks. Later refreshes follow the runtime key.
- **Several Pi processes sharing one agent directory.** Pi writes each provider's stored catalog whole, with no check that it changed since it was read. Each process reads the store before refreshing and adopts a stored answer whose timestamp is newer than its own, so sequential refreshes stay consistent when their timestamps differ. Overlapping refreshes in different processes are not: a model added by one can be lost, and a process whose background refresh was already in flight can write a model back after another process's `/refuseless refresh` retired it. The next refresh that lists or retires it corrects the store. A full guarantee needs a conditional write in Pi's model store.

**Background updates never shrink a key's catalog.** Startup and background refreshes, including opening Pi's model picker, add new models and update rows the service lists, but keep models it leaves out. To accept removals, run `/refuseless refresh` in an online Pi session. That follows the live answer exactly, including an empty catalog (Refuseless documents that "a live empty catalog is the catalog"), and names removed models on screen. Forced refreshes in one Pi process run one at a time, each reporting its own result; if another refresh supersedes it before it is applied, it says so instead of reporting success.

Three things never remove a model, even on `/refuseless refresh`:

- **Refuseless's fallback list.** It is served only while Refuseless's billing service is unreachable and is recognized by identified rows omitting `vision`. Nothing is removed, known models keep their stored details, and new IDs are added.
- **A row without a usable model ID** (missing, blank or padded with whitespace). It might be a known model, so nothing is removed, and the count is shown.
- **A listed model whose row this version cannot read**, for example a missing context length, malformed rates or a non-boolean `vision`. That model keeps its last known details and is named on screen. Other unlisted models are still removed. An omitted price is valid and reads as unknown cost.

Request failures, missing data arrays and duplicate IDs are rejected outright, and the previous snapshot remains selectable.

The extension seeds model selection from Pi's existing snapshot for the current key before registration, so startup does not depend on Pi invoking the cache-only refresh callback before lookup. When online it stages a live catalog using the selected agent directory's stored credential or environment fallback; Pi only uses that staged catalog if it resolves the same key. Unchanged catalogs are not rewritten. If a concurrent write makes the initial read unreadable, Pi still attempts its normal locked restore. Pi's generation-checked model store owns persistence; there is no second cache or periodic timer. Prices can change after a snapshot; refresh the catalog for current rates.

### Names, images and output limits

Names are deterministic readable versions of IDs. **“(refusal-removed weights)” comes only from `abliterated: true`**, never from an ID suffix. Image input is enabled only when `vision: true`. Context windows come from `context_length`; entries missing a usable ID/context, with malformed rates, or with non-USD pricing are skipped individually instead of hiding valid models or inventing metadata.

Each model's output limit is the catalog's `max_output_tokens`, the limit the gateway enforces (reasoning tokens included); it is recorded as `maxTokensSource: "Catalog max_output_tokens"`. Only when a row omits it (for example Refuseless's fallback list) does the package use **131,072 tokens**, capped by context length, from [Refuseless's official Pi example](https://docs.refuseless.com/sdks.md), labelled as a documented fallback. A present but malformed value (not a positive integer) makes the row unreadable, so a known model keeps its last known limit. Requests may end sooner because the prompt leaves less room in the context window, because of available credits, or because of model behavior.

### Reasoning effort

Effort levels are read per model from the authenticated catalog. To generate a table from a saved catalog response, run `node scripts/effort-table.mjs <catalog.json>` from a source checkout. Shift+Tab cycles only offered levels: every level the model offers that Pi can express is mapped, and unsupported levels map to `null`, so there are no duplicate-behaving entries. A level outside Pi's vocabulary is ignored; the model stays available with its other levels. Pi's native upward-then-downward clamp resolves requests for unoffered levels to the next offered level (with today's `off/low/high/max` catalog: minimal→low, medium→high, xhigh→max). Unsupported `off` clamps to low. Supported `off` sends **`reasoning_effort: "off"`**, rather than omitting the field and accidentally invoking the server default.

A new CLI session with no explicit thinking selection starts at `reasoning_default`. CLI `--thinking` / model suffixes, scoped levels, per-model/global settings, and existing conversations win. Reloads/restores do not reset effort. Switching from a non-reasoning model uses the new model's default only when no setting chose a level; reasoning-model switches retain Pi's usual carried level. Embedded SDK callers should set an explicit level after startup if their selection's provenance is not visible to extensions; Pi does not expose that provenance in `session_start`.

## Pricing and usage

Prices are USD per million tokens, directly from the authenticated catalog:

```text
cost = uncached_prompt_tokens × input_per_m / 1e6
     + cached_prompt_tokens   × cached_input_per_m / 1e6
     + completion_tokens      × output_per_m / 1e6
```

Completion tokens include reasoning tokens. Cache write cost is zero. Missing pricing yields zeros (unknown cost, **not a promise of free inference**). Discounts are already included in returned rates. Above a `long_context.threshold`, the tier applies to the **whole request, including output**; Pi's `calculateCost` uses the same strict-greater-than threshold and includes cached input when choosing the tier. Zero/missing-price entries and long-context behavior are tested.

## Credits

In interactive Pi or RPC, `/refuseless` shows `available`, `balance`, `reserved`, `key_limit`, `key_spent`, and the active Refuseless model's pricing. The footer shows **Refuseless $X.XX** using _available_ credit, not total balance, while a Refuseless model is selected. It refreshes at session start, model selection, agent start and after each turn. Failed reads mark retained values stale. Pi 1.5.2 has no auth-change event: an idle footer catches up on the next turn or `/refuseless` after login/logout.

Reads are coalesced and spaced at least one second apart to respect the API's 60 credits reads/minute/key limit within this extension instance. Very fast turns reuse the last value. Other Pi processes or clients sharing the key also consume that server limit; there is no cross-process limiter. A 429 never triggers a package polling loop. UI notifications/footer are unavailable in `-p` and JSON modes; RPC UI notifications were tested.

Before a request, known available credit is compared with an estimated worst-case hold: conservative UTF-8-byte text prompt estimate (including tool definitions, excluding image data), plus the requested output ceiling at current uncached rates. A low balance produces a **warning, never a block**, at most once per agent run. This is not an exact tokenizer or an image-token estimator, and the server can estimate differently. Plan/promotional allowances can allow calls even with zero paid credit. Top up or reduce the requested output if a reply is cut short.

## Errors and compatibility

Refuseless HTTP statuses and error codes are surfaced by Pi's OpenAI Chat Completions adapter. `402 insufficient_credits` adds top-up and `/refuseless` guidance; mid-stream credit errors remain errors, not successful partial answers. Free metadata requests give sanitized status/code errors rather than reflecting arbitrary server bodies.

`429 model_busy` / `model_warming` and 5xx errors use Pi's ordinary retry policy. Pi 1.5.2 defaults SDK/provider retries to zero; its outer agent retry does not itself read `retry-after`. A small transport wrapper therefore remembers the server's not-before time after a 429 and waits before the **next host-authorized request** for that model, with cancellation support. It adds no attempts, retry loop, retry count or invented delay; the delay comes only from the actual header. If Pi's SDK retries are enabled, they already wait and the wrapper adds no second wait. Both default-path gating and native SDK retry-after are tested with synthetic 429s; real saturation and credit depletion were not induced.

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

Development dependencies are pinned for the unit suite; Pi host packages remain wildcard peer dependencies. To test a real Pi executable against a local catalog with 19 concurrent starts sharing an isolated agent directory, run `node tests/concurrent-startup.mjs "$(command -v pi)" src/index.ts`. Tests cover catalog conversion/persistence, native cost tiers, reasoning clamping/wire payloads, validated login/logout, key-change races, credits, UI hooks, streamed errors, server-directed cancellation and retry-after under both host retry paths.
