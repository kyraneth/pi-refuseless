import type { Category } from "pi-tether-core/allowance";

/**
 * Refuseless error codes and what each asks of the user
 * (https://docs.refuseless.com/guides/errors.md, retrieved 2026-12-16).
 * `quota` marks a refusal caused by a spending limit rather than by load or a fault.
 */
type Meaning = { category: Category; quota: boolean | null; help: string };

const CODES: Record<string, Meaning> = {
  insufficient_credits: { category: "credit", quota: true, help: "Out of credits: top up at https://refuseless.com, then check /refuseless." },
  insufficient_credits_for_hold: { category: "credit", quota: true, help: "Credit is above zero but below this request's worst-case hold: top up or lower the requested output." },
  key_budget_exceeded: { category: "credit", quota: true, help: "This key's spending budget is used up: raise it in the Refuseless console. Topping up the account won't help." },
  key_daily_budget_exceeded: { category: "credit", quota: true, help: "This key's daily budget is used up; it resets at the time Refuseless gave (retry-after)." },
  rate_limit_exceeded: { category: "throttle", quota: false, help: "Too many requests per minute; wait for the server's retry-after interval." },
  model_busy: { category: "capacity", quota: false, help: "The model is busy; retry shortly." },
  model_warming: { category: "capacity", quota: false, help: "The model is starting; retry shortly." },
  model_unavailable: { category: "capacity", quota: false, help: "No capacity right now; retry later." },
  worker_unavailable: { category: "capacity", quota: false, help: "No capacity right now; retry later." },
  upstream_error: { category: "server", quota: false, help: "Refuseless's inference backend failed; retry later." },
  gateway_down: { category: "server", quota: false, help: "Refuseless's billing gateway is unreachable; retry later." },
  gateway_error: { category: "server", quota: false, help: "Refuseless's billing gateway failed; retry later." },
  model_not_found: { category: "protocol", quota: false, help: "Unknown model ID; run /refuseless refresh." },
  bad_request: { category: "protocol", quota: false, help: "Refuseless rejected the request shape." },
  missing_api_key: { category: "auth", quota: false, help: "No key was sent; add one with /login → Refuseless API key." },
  invalid_key_format: { category: "auth", quota: false, help: "The key is malformed; check it with /login → Refuseless API key." },
  invalid_key: { category: "auth", quota: false, help: "Unknown key; check it with /login → Refuseless API key." },
  key_revoked: { category: "auth", quota: false, help: "This key was revoked; use another with /login → Refuseless API key." },
  key_expired: { category: "auth", quota: false, help: "This key expired; use another with /login → Refuseless API key." },
  email_unverified: { category: "permission", quota: false, help: "The key is valid but its account can't be used: verify the account's email." },
  account_deleted: { category: "permission", quota: false, help: "The key is valid but its account was deleted." },
  member_inactive: { category: "permission", quota: false, help: "The key is valid but its workspace membership is inactive." },
};

/** The documented codes, for recognizing a code inside Pi's error text. */
export const KNOWN_CODES = Object.keys(CODES);

/**
 * A server-sent code, only if Refuseless documents it. Anything else (an arbitrary
 * string, an inherited name such as `constructor`, or a gateway echoing a credential)
 * is treated as no code: never shown, journalled or trusted.
 */
export function knownCode(raw: unknown): string | null {
  return typeof raw === "string" && Object.hasOwn(CODES, raw) ? raw : null;
}

/** The HTTP status Refuseless documents for each code (same guide). */
const STATUS: Record<string, number> = {
  bad_request: 400, missing_api_key: 401, invalid_key_format: 401, invalid_key: 401, key_revoked: 401, key_expired: 401,
  email_unverified: 403, account_deleted: 403, member_inactive: 403, insufficient_credits: 402,
  insufficient_credits_for_hold: 402, key_budget_exceeded: 402, key_daily_budget_exceeded: 402, rate_limit_exceeded: 429,
  model_not_found: 404, model_busy: 429, model_warming: 429, upstream_error: 502, gateway_down: 503, gateway_error: 503,
  model_unavailable: 503, worker_unavailable: 503,
};

/** A documented code that arrived on its documented status: the only evidence that confirms a category. */
export function confirms(status: number | null, code: string | null): boolean {
  return code !== null && knownCode(code) !== null && STATUS[code] === status;
}

/** Meaning of a status and sanitized code; falls back to the status class when the code is unknown. */
export function meaningOf(status: number | null, code: string | null): Meaning {
  const known = knownCode(code) ? CODES[code!] : undefined;
  if (known) return known;
  if (status === 401) return { category: "auth", quota: false, help: "Check your key with /login → Refuseless API key." };
  if (status === 403) return { category: "permission", quota: false, help: "Access denied; check the account, or a gateway/WAF block." };
  if (status === 402) return { category: "credit", quota: null, help: "Refuseless refused for credit; check /refuseless." };
  if (status === 429) return { category: "throttle", quota: null, help: "Rate-limited; allow the server's retry-after interval." };
  if (status !== null && status >= 500) return { category: "server", quota: false, help: "Refuseless is temporarily unavailable; retry later." };
  return { category: "unknown", quota: null, help: "" };
}

/**
 * A code Pi's error text names as a whole token. Only for replies whose HTTP error wasn't seen
 * (a mid-stream error event, or a reply another extension replaced); it is never confirmed.
 */
export function codeIn(text: string | undefined): string | null {
  if (!text) return null;
  return KNOWN_CODES.find((code) => new RegExp(`(?<![\\w-])${code}(?![\\w-])`).test(text)) ?? null;
}
