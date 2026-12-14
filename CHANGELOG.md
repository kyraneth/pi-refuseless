# Changelog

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
