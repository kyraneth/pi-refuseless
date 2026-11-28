# Changelog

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
