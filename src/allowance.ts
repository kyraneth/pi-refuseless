import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Model } from "@earendil-works/pi-ai";
import {
  createAllowanceReader,
  type AllowancePull,
  type AllowanceReader,
  type AllowanceReaderHost,
  type Credit,
  type Lane,
  type Quota,
  type ReasonCode,
  type Result,
} from "pi-tether-core/allowance";
import { ApiError, getJson } from "./api.ts";
import { pricingText } from "./credits.ts";

export const PROVIDER = "refuseless";
// docs.refuseless.com/api/credits.md: "More than 60 balance reads per minute for this key" is a 429.
export const READ_SPACING_MS = 60_000 / 60;
/** The key Pi authenticates requests with proves the account; Refuseless exposes no account ID. */
const KEY_LANE: Lane = { selector: null, scopeRef: null, binding: "verified", bindingBasis: "request-auth" };
const NO_KEY_LANE: Lane = { selector: null, scopeRef: null, binding: "unverified", bindingBasis: "none" };
const NO_KEY = "no-key";
// The key watcher compares credentials by an HMAC under a random key made for this process
// only. The fingerprint means nothing outside this process and is never stored or shown.
const WATCH_KEY = randomBytes(32);
const fingerprint = (key: string) => createHmac("sha256", WATCH_KEY).update(key).digest("base64");

/** One `GET /v1/credits` answer, field by field: `null` where the field was missing or malformed. */
export type CreditsReading = {
  balance: number | null;
  reserved: number | null;
  available: number | null;
  /** What the key's (or its workspace's) budget still allows; `null` is no budget, `undefined` unreadable. */
  key_limit: number | null | undefined;
  key_spent: number | null;
  key_spent_since: number | null | undefined;
  updated_at: number | null;
  /** "USD" as documented; another unit is kept as reported and flagged, never shown as dollars. */
  currency: string | null;
  uncertainty: ReasonCode[];
};

const amount = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** Unix seconds that JavaScript can represent as a date. */
const seconds = (v: unknown) => Number.isInteger(v) && Number.isFinite(new Date((v as number) * 1000).getTime());

/**
 * Keeps every readable field and flags the rest, so one missing field never hides the others.
 * Returns undefined when no amount is readable at all (a gateway page, not a credits answer).
 */
export function readCredits(value: unknown): CreditsReading | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const flags = new Set<ReasonCode>();
  const field = (name: string) => {
    if (!(name in v)) flags.add("missing_field");
    else if (amount(v[name]) === null) flags.add("invalid_field");
    return amount(v[name]);
  };
  const nullable = (name: string) => {
    if (v[name] === null) return null;
    const n = field(name);
    return n === null ? undefined : n;
  };
  const r: CreditsReading = {
    balance: field("balance"),
    reserved: field("reserved"),
    available: field("available"),
    key_limit: nullable("key_limit"),
    key_spent: field("key_spent"),
    key_spent_since: v.key_spent_since === undefined || v.key_spent_since === null ? null : seconds(v.key_spent_since) ? (v.key_spent_since as number) : undefined,
    updated_at: seconds(v.updated_at) && (v.updated_at as number) > 0 ? (v.updated_at as number) : null,
    currency: v.unit === undefined || v.unit === "usd" ? "USD" : typeof v.unit === "string" && /^[a-z]{1,16}$/i.test(v.unit) ? v.unit.toUpperCase() : null,
    uncertainty: [],
  };
  if (r.key_spent_since === undefined) flags.add("invalid_field");
  if (r.currency !== "USD") flags.add("unknown_unit");
  if (v.updated_at !== undefined && r.updated_at === null) flags.add("invalid_field");
  if (r.updated_at === null) flags.add("clock_first_receipt");
  if ([r.balance, r.reserved, r.available, r.key_spent].every((n) => n === null) && typeof r.key_limit !== "number") return undefined;
  r.uncertainty = [...flags];
  return r;
}

const blank = {
  currency: "USD",
  scale: "major",
  balance: null,
  reserved: null,
  available: null,
  spent: null,
  spentSince: null,
  spendScope: "unknown",
  cap: null,
  remainingCap: null,
  uncapped: null,
  enabled: null,
  resetsAt: null,
} as const;

/**
 * One credits read as a portable observation. The account and the key are separate rows:
 * the balance is shared by every key on the account, while `available` and spend belong to
 * the calling key and can be limited by its spending cap. The set is marked incomplete
 * because plan allowances and promo credits are not reported (unknown, not zero).
 */
export function creditsQuota(c: CreditsReading, lane: Lane, receivedAt: number): Quota {
  const account: Credit = { ...blank, currency: c.currency, key: "account", balance: c.balance, reserved: c.reserved };
  const since = typeof c.key_spent_since === "number" ? c.key_spent_since * 1000 : null;
  const key: Credit = {
    ...blank,
    currency: c.currency,
    key: "key",
    available: c.available,
    spent: c.key_spent,
    spentSince: since,
    spendScope: c.key_spent === null || c.key_spent_since === undefined ? "unknown" : since === null ? "all-time" : "since",
    // `key_limit` is what the budget "still allows", i.e. the remaining cap; the cap itself isn't reported.
    remainingCap: c.key_limit ?? null,
    uncapped: c.key_limit === undefined ? null : c.key_limit === null,
  };
  const vendorClock = c.updated_at !== null;
  return {
    schema: "pi-provider-quota/v1",
    observationId: randomUUID(),
    provider: PROVIDER,
    lane,
    receivedAt,
    uncertainty: c.uncertainty,
    method: "http-read",
    sourceKind: "refreshed",
    clock: vendorClock
      ? { observedAt: c.updated_at! * 1000, basis: "vendor", precision: "s" }
      : { observedAt: receivedAt, basis: "first-receipt", precision: "ms" },
    sourceScope: "paid-credits",
    sequence: null,
    windows: null,
    credits: { complete: false, rows: [account, key] },
    paygEnabled: null,
    refusalRef: null,
  };
}

function reasonOf(error: unknown): ReasonCode {
  if (!(error instanceof ApiError)) return "read_failed";
  if (error.status === 401) return error.code === "key_expired" ? "expired" : "permission_denied";
  if (error.status === 403) return "permission_denied";
  if (error.status === 429) return "read_throttled";
  if (error.status >= 500) return "source_unavailable";
  return "read_failed";
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** `promise`, or undefined as soon as `signal` aborts (the promise itself keeps running). */
export async function unlessAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {}); // abandoned: its failure is nobody's to handle
    return undefined;
  }
  let abort!: () => void;
  const aborted = new Promise<undefined>((resolve) => {
    abort = () => resolve(undefined);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export type RefuselessAllowance = {
  reader: AllowanceReader;
  /** A vendor read can start now; footer updates use the cache otherwise. */
  due(): boolean;
  /** A key is in use, as of the latest binding the reader resolved. */
  keyed(): boolean;
  /** Changes whenever a different key (or none) is observed; compare around a cache read. */
  version(): number;
  /**
   * Another free request with the key Pi uses now: `use` runs in the same synchronous step as
   * the live check, so a logout or key change seen first is never answered with the old key.
   * Undefined with no key, or once `signal` aborts (a pending lookup never holds the caller).
   */
  send<T>(use: (key: string) => T, signal?: AbortSignal): Promise<T | undefined>;
};

/**
 * Refuseless's credits reader for pi-tether-core's allowance bus. `keyOf` returns the key Pi
 * uses for requests; a different key starts a new generation, so another key's amounts are
 * never shown. The local observer checks the live key against the catalog synchronously
 * on every accepted lookup. Only opaque generations reach the bus, never the key.
 */
export function createRefuselessAllowance(
  pi: AllowanceReaderHost,
  keyOf: () => Promise<string | undefined> | string | undefined,
  observeKey: (key: string | undefined, change?: "login" | "logout" | "switch") => void = () => {},
  bindingFence?: () => () => boolean,
): RefuselessAllowance {
  // Bindings this adapter handed to core; core passes the same object back to pull.
  const ours = new WeakSet<object>();
  // The credential the newest finished lookup saw, as an in-process fingerprint, never the key.
  // Every observed change mints a fresh opaque generation, so A -> B -> A never revives A's
  // old reading, even when B was only seen by a lookup core refused (e.g. a selector).
  let current: { generation: string; tag: string; keyed: boolean } | undefined;
  let epoch = 0;
  /** Counts every observed credential change, including a logout. */
  let changes = 0;
  let started = 0;
  let applied = 0;
  /**
   * Pi's credential now. A lookup overtaken by a newer one is older news, so it looks again
   * until it finishes without being overtaken; its answer is then the key Pi uses.
   */
  async function liveKey(): Promise<{ state: NonNullable<typeof current>; key?: string }> {
    for (;;) {
      const mine = ++started;
      // Either another lookup or Pi publishing a binding can overtake us.
      // Discard the result before updating credits or checking admission.
      const stillCurrent = bindingFence?.();
      const key = (await keyOf())?.trim() || undefined;
      if (mine < applied || (stillCurrent && !stillCurrent())) continue;
      applied = mine;
      const tag = key ? fingerprint(key) : NO_KEY;
      const previous = current;
      if (current?.tag !== tag) {
        current = { generation: key ? `key-${++epoch}` : NO_KEY, tag, keyed: !!key };
        changes++;
      }
      const changed = previous && previous !== current;
      observeKey(key, !changed ? undefined : !key ? "logout" : previous.keyed ? "switch" : "login");
      return { state: current, key };
    }
  }
  // Vendor reads run one at a time, each starting at least READ_SPACING_MS after the previous
  // one actually started. After the wait, the credential is looked up live and the request is
  // sent in the same synchronous step as the check, so it always uses the key Pi uses now.
  let lastStart = -Infinity;
  let queue: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  type Turn = { request: Promise<unknown> } | "cancelled" | "superseded";
  function dispatch(signal: AbortSignal, generation: string): Promise<Turn> {
    waiting++;
    const turn = queue.then(async (): Promise<Turn> => {
      await pause(lastStart + READ_SPACING_MS - Date.now(), signal);
      if (signal.aborted) return "cancelled";
      const { state: live, key } = await liveKey();
      if (signal.aborted) return "cancelled";
      // Checked in the same synchronous step as the send: a lookup that finished after ours
      // and replaced the credential (a logout, another key) wins.
      if (live !== current || !key || live.generation !== generation) return "superseded";
      lastStart = Date.now();
      return { request: getJson("/credits", key, signal) };
    }).finally(() => { waiting--; });
    queue = turn.catch(() => {});
    return turn;
  }
  const reader = createAllowanceReader(pi, {
    provider: PROVIDER,
    // Refuseless has one unnamed lane (the key in use). Declaring it lets a cold broad refresh
    // read it, and core refuses any named selector (unsupported_selector) before resolve.
    selectors: () => [null],
    async resolve() {
      const { state: live } = await liveKey();
      // One unnamed lane per key. Core refuses a selector target whose lane doesn't match
      // before any pull, without touching this lane's reading.
      const binding = { lane: live.keyed ? KEY_LANE : NO_KEY_LANE, generation: live.generation };
      ours.add(binding);
      return binding;
    },
    async pull(binding, signal): Promise<AllowancePull> {
      if (binding.generation === NO_KEY) return { at: Date.now(), outcome: "unavailable", reason: "logged_out" };
      if (!ours.has(binding)) return { at: Date.now(), outcome: "unavailable", reason: "superseded" };
      try {
        const turn = await dispatch(signal, binding.generation);
        if (turn === "cancelled") return { at: Date.now(), outcome: "cancelled", reason: "cancelled" };
        if (turn === "superseded") return { at: Date.now(), outcome: "unavailable", reason: "superseded" };
        const reading = readCredits(await turn.request);
        if (!reading) return { at: Date.now(), outcome: "failed", reason: "invalid_field" };
        return creditsQuota(reading, binding.lane, Date.now());
      } catch (error) {
        if (signal.aborted) return { at: Date.now(), outcome: "cancelled", reason: "cancelled" };
        return { at: Date.now(), outcome: "failed", reason: reasonOf(error) };
      }
    },
    compare(previous, next) {
      const a = previous.clock?.observedAt, b = next.clock?.observedAt;
      if (typeof a !== "number" || typeof b !== "number") return "unknown";
      return b > a ? "newer" : b < a ? "older" : "equal";
    },
  });
  return {
    reader,
    due: () => waiting === 0 && Date.now() >= lastStart + READ_SPACING_MS,
    keyed: () => !!current?.keyed,
    version: () => changes,
    async send(use, signal) {
      // liveKey may re-read after Pi publishes a different binding. The
      // request belongs to the original binding, not to that newer key.
      const stillCurrent = bindingFence?.();
      const live = await unlessAborted(liveKey(), signal);
      if (!live?.key || signal?.aborted || live.state !== current || (stillCurrent && !stillCurrent())) return undefined;
      return unlessAborted(Promise.resolve(use(live.key)), signal);
    },
  };
}

export type CreditsView = {
  account: Credit | null;
  key: Credit | null;
  /** Core judges both rows current for the key Pi uses now. */
  current: boolean;
  /** The latest refresh failed, so the reading shown is older than the last attempt. */
  refreshFailed: boolean;
  observedAt: number | null;
  clock: "vendor" | "first-receipt" | "unknown";
  /** "USD" unless Refuseless reported another unit. */
  currency: string | null;
  /** Reasons this reading is uncertain (missing fields, no vendor time, ...). */
  uncertainty: ReasonCode[];
};

/** The latest credits observation in a reader result, with its freshness. */
export function creditsView(result: Result): CreditsView | undefined {
  let best: Result["sources"][number] | undefined;
  for (const source of result.sources) {
    if (!source.observation.credits?.rows.length) continue;
    const at = source.observation.clock?.observedAt ?? -Infinity;
    if (!best || at >= (best.observation.clock?.observedAt ?? -Infinity)) best = source;
  }
  if (!best) return undefined;
  const o = best.observation;
  const rows = o.credits!.rows;
  return {
    account: rows.find((r) => r.key === "account") ?? null,
    key: rows.find((r) => r.key === "key") ?? null,
    current: best.credits.length > 0 && best.credits.every((v) => v.state === "current"),
    refreshFailed: result.findings.some((f) => f.code === "refresh-failed"),
    observedAt: o.clock?.observedAt ?? null,
    clock: o.clock?.basis ?? "unknown",
    currency: rows.find((r) => r.key === "key")?.currency ?? rows[0]?.currency ?? null,
    uncertainty: [...(o.uncertainty ?? [])],
  };
}

/** USD with cents; amounts under a dollar keep the up-to-six decimals Refuseless reports. */
export function usd(n: number | null | undefined): string {
  if (typeof n !== "number") return "unknown";
  if (n === 0 || Math.abs(n) >= 1) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(6).replace(/(\.\d\d\d*?)0+$/, "$1")}`;
}

/** An amount in the reading's unit: dollars only when Refuseless said USD. */
function money(v: CreditsView, n: number | null | undefined): string {
  if (v.currency === "USD") return usd(n);
  return typeof n === "number" ? `${n} ${v.currency ?? "(unknown unit)"}` : "unknown";
}

/** Refuseless amounts have up to 6 decimals; compare them as whole micro-dollars. */
const micros = (n: number) => Math.round(n * 1e6);

/** True when the key's remaining spending cap, not the account's free balance, limits `available`. */
export function capLimited(v: CreditsView): boolean {
  const cap = v.key?.remainingCap, available = v.key?.available;
  const balance = v.account?.balance, reserved = v.account?.reserved;
  if (typeof cap !== "number" || typeof available !== "number" || typeof balance !== "number" || typeof reserved !== "number")
    return false;
  return micros(available) === micros(cap) && micros(cap) < micros(balance) - micros(reserved);
}

/** Whether the reading is current, complete in its own fields, and freshly read. */
const settled = (v: CreditsView) => v.current && !v.refreshFailed && v.uncertainty.length === 0;

export function footerText(v: CreditsView | undefined): string {
  if (!v?.key || typeof v.key.available !== "number") return "Refuseless credits unavailable";
  let text = `Refuseless ${money(v, v.key.available)}`;
  if (capLimited(v)) text += ` (key cap; account ${money(v, v.account?.balance)})`;
  if (!v.current || v.uncertainty.length) text += " (unconfirmed)";
  else if (v.refreshFailed) text += " (last read failed)";
  return text;
}

function readTime(v: CreditsView): string {
  if (v.observedAt === null) return "read time unknown";
  const at = new Date(v.observedAt).toISOString();
  return v.clock === "vendor" ? `read ${at} (Refuseless clock, 1 s)` : `received ${at} (this machine's clock; Refuseless sent no read time)`;
}

export function creditsText(v: CreditsView, model?: Model<any> | null): string {
  const key = v.key, account = v.account;
  const spend = key?.spendScope === "since" && key.spentSince !== null
    ? `since ${new Date(key.spentSince).toISOString()}`
    : key?.spendScope === "all-time" ? "all time" : "period unknown";
  const cap = key?.uncapped === true ? "none" : key?.uncapped === false ? `${money(v, key.remainingCap)} left` : "unknown";
  const notes: string[] = [];
  if (!v.current) notes.push("unconfirmed: the reading's time is unknown or ahead of this machine's clock");
  if (v.refreshFailed) notes.push("the latest read failed; this is the last good reading");
  if (v.uncertainty.length) notes.push(`uncertain: ${v.uncertainty.join(", ").replace(/_/g, " ")}`);
  const lines = [
    `Refuseless credits (${v.currency ?? "unknown unit"}), ${readTime(v)}`,
    ...notes.map((n) => `Note: ${n}.`),
    `Account (shared by all its keys): balance ${money(v, account?.balance)}, reserved ${money(v, account?.reserved)}`,
    `This key: available ${money(v, key?.available)}, spent ${money(v, key?.spent)} (${spend}), spending cap (key or workspace) ${cap}`,
  ];
  if (capLimited(v))
    lines.push(`Available is limited by this key's (or its workspace's) spending cap, not by the account's ${money(v, account?.balance)}. Raise that budget in the Refuseless console to use more.`);
  lines.push("Plan allowances and promo credits aren't reported by Refuseless and aren't included; a request can still run on them while available is $0.");
  const rates = model === null ? "Current model pricing unverified." : pricingText(model);
  return `${lines.join("\n")}\n\n${rates}`;
}

/** Whether a reading can be compared with a hold at all (the hold is priced in USD). */
export function comparable(v: CreditsView | undefined): boolean {
  return !!v && v.currency === "USD" && typeof v.key?.available === "number";
}

/**
 * `counted`: the prompt part of `hold` is Refuseless's own token count (which matches the hold
 * Refuseless reserves), not the byte estimate.
 */
export function preflightText(v: CreditsView | undefined, hold: number | undefined, counted = false): string | undefined {
  if (hold === undefined) return undefined;
  const available = v?.key?.available;
  if (!v || !comparable(v) || typeof available !== "number" || available >= hold) return undefined;
  const fix = capLimited(v)
    ? "raise this key's (or its workspace's) spending cap in the Refuseless console"
    : "top up";
  const basis = settled(v) ? "" : ` This uses the last reading (${v.observedAt === null ? "time unknown" : new Date(v.observedAt).toISOString()}), which may be out of date.`;
  // Two amounts that differ must never print the same; then show Refuseless's six decimals.
  let [a, h] = [money(v, available), usd(hold)];
  if (a === h) [a, h] = [`$${available.toFixed(6)}`, `$${hold.toFixed(6)}`];
  const how = counted
    ? " The hold is Refuseless's own count of the prompt's tokens plus the request's whole output limit."
    : " This is an estimate, not a tokenizer (image tokens are unknown).";
  return `Refuseless: available ${a} is below the ${counted ? "" : "estimated "}worst-case hold ${h}. Reply may be cut short; check /refuseless or ${fix}.${basis}${how}`;
}
