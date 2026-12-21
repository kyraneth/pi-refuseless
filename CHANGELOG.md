# Changelog

## 0.2.0 - 2026-12-21

### Upgrading from 0.1.x

- Requires Pi 1.10.0 or newer and Node.js 22.12+ on the 22 line, or 24+ (0.1.x accepted any Pi and Node 22+). Update Pi before updating the connector.
- No sign-in change: the same `/login` Refuseless API key, or `REFUSELESS_API_KEY`, keeps working.
- If you have a saved 0.1.x model list, you may see "Pi's stored catalog was rejected". The first successful online refresh replaces it with a new key-bound list fetched with your key; it is never adopted. The notice can recur on later starts until that replacement succeeds, for example while offline.
- A model shown as unverified for your key can't be used until a refresh confirms it.
- pi-tether-core 0.1.6 is now installed with the connector.

### Changes

- The low-credit warning now uses Refuseless's free token count when the byte estimate would warn or the prompt has images, when input is priced. It falls back to the byte estimate if counting fails. In measurements the count equalled the hold on two models and was 17 tokens below it on a third, while the text byte estimate was about 3.5 times high.
- Requires Pi 1.10.0 or newer for the native catalogue and pricing fields. Development and tests now use Pi 1.10.0.
- Move key-scoped model storage, merging and retirement to pi-tether-core. Use Pi’s refresh key for discovery, offline verification and retirement confirmation. A key mismatch hides old rows; missing evidence leaves them provisional. A successful `/refuseless refresh` names removals, including for a live empty list. Reject whole malformed answers and billing fallbacks rather than changing known rows.
- Refuse detectable provider overrides and check each request against the current catalog. Refuse provisional sends. Recheck retained omissions and previously missing IDs before sending. A changed send key triggers one catalog refresh without replaying the request. Honor explicit reasoning capability removals and use only verified prices for hold estimates. A documented missing-model 404 is terminal. `/refuseless` shows catalog verification alongside credits.
- Mark unknown pricing in the picker, skip the hold estimate and retain usage counters without inventing a zero cost.
- Advice after a failed reply now follows Refuseless's actual error code: a key budget says to raise the budget, a daily budget shows its reset time when Refuseless supplies a usable Retry-After header, and only real credit shortfalls say to top up. Each 429 with a usable Retry-After header and each terminal error are recorded in the session journal as typed pi-tether-core facts, joined to the reply, with turn usage. The 429 wait is now per model and key, so a throttle on one key never delays another.
- Read credits through pi-tether-core's shared allowance reader. pi-tether-core is now the package's first runtime dependency, pinned to an exact version. The account balance and reserves form one row; this key's available credit, spend and remaining spending cap form another. When the spending cap limits available credit, the connector says so. Refuseless's own read time is kept; plan allowances and promo credits are unknown, not zero. Readings appear in `/tether-usage` and the `provider_allowance` tool and are recorded in the session journal; failed reads are classified without repeating server text.
- Identify the connector to Refuseless with its real version (the User-Agent still said 0.1.3).
- Document that model names come from catalog IDs, which don't identify checkpoints: Refuseless can change the weights behind an ID without renaming it. Its model page shows checkpoint labels for some models, which the API catalog doesn't expose as fields.

## 0.1.4

- Clarify that the connector uses a Refuseless API key and Pi keeps the prompt, tools and history. Add release description checks using pi-tether-core 0.1.4 as a development dependency only.

## 0.1.3 - 2026-12-14

- Tie the cached model catalog to the API key that fetched it, using a one-way digest. A different key, or none, is not offered or compared against another key's models, and a new key's catalog is accepted without a forced refresh. Limits owned by Pi (cached picker objects, `models.json` overrides, overlapping refreshes across processes) are documented. Snapshots from older versions are not reused; the next online start fetches the key's own list.
- `/refuseless refresh` follows Refuseless's live answer exactly, including an empty catalog, and names removed models on screen. Refuseless's fallback list (served while its billing is unreachable) and unreadable rows never remove models.
- Background refreshes add and update models but never remove them. A partial answer no longer blocks updates to the models it does list.
- Use each model's `max_output_tokens` from the catalog as its output limit, instead of a fixed 131,072. The fixed value remains only as a labelled fallback when the catalog omits the field.
- Keep a model that offers a new reasoning level: Pi-compatible levels are offered, and unknown ones are ignored instead of hiding the model. Since Refuseless began advertising `medium` and `xhigh`, 0.1.2 rejected every catalog refresh and kept its last snapshot; 0.1.3 picks up the current models, levels and prices.

## 0.1.2 - 2026-11-28

- Keep the last good model catalog selectable when startup or a background refresh fails or returns an incomplete list.
- Run `/refuseless refresh` online to accept a validated catalog that drops retired models or reflects changed account access.

## 0.1.1 - 2026-11-20

- Resolve models at startup in restricted Pi children even when the catalog store cannot be written.

## 0.1.0 - 2026-11-10

- Native Refuseless API-key login validated through the free credits endpoint, with environment fallback and native logout.
- Live authenticated catalog, Pi-owned offline snapshot, readable flag-based names, vision, current pricing and long-context cost tiers.
- Offered-only effort cycle, explicit wire off, and catalog defaults for unset CLI sessions.
- `/refuseless` credit/pricing command, available-credit footer and non-blocking preflight advice.
- Native streaming, tools, images, usage and retry handling; documented output-limit fallback and test coverage.
