import { afterEach, expect, it, vi } from "vitest";
import { queryAllowance, renderAllowance } from "pi-tether-core/allowance";
import {
  READ_SPACING_MS,
  capLimited,
  createRefuselessAllowance,
  creditsQuota,
  creditsText,
  creditsView,
  footerText,
  preflightText,
  readCredits,
  usd,
} from "../src/allowance.ts";
import { createHash } from "node:crypto";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const UPDATED = 1_797_292_800; // 2026-12-15T00:00:00Z, 10-digit Unix seconds as observed live
const body = (over: Record<string, unknown> = {}) => ({
  object: "credits", balance: 3, reserved: 1, available: 2, key_limit: null, key_spent: 0.5,
  key_spent_since: null, unit: "usd", updated_at: UPDATED, ...over,
});
const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
const err = (status: number, code: string) =>
  new Response(JSON.stringify({ error: { code, message: "sensitive server text" } }), { status });

function bus() {
  const listeners = new Map<string, Set<(d: unknown) => void>>();
  return {
    events: {
      emit(c: string, d: unknown) { for (const h of [...(listeners.get(c) ?? [])]) h(d); },
      on(c: string, h: (d: unknown) => void) {
        const set = listeners.get(c) ?? new Set();
        set.add(h); listeners.set(c, set);
        return () => set.delete(h);
      },
    },
  };
}

it("marks a reading whose vendor time is ahead of this clock as unconfirmed, not current", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok(body({ updated_at: Math.floor(Date.now() / 1000) + 3600 }))));
  const { reader } = createRefuselessAllowance(bus(), () => "test-value");
  const view = creditsView(await reader.read({ provider: "refuseless" }, true))!;
  expect(view.current).toBe(false);
  expect(footerText(view)).toBe("Refuseless $2.00 (unconfirmed)");
});

it("maps one credits read to separate account and key rows, keeping vendor time and unknowns", () => {
  const lane = { selector: null, scopeRef: null, binding: "verified", bindingBasis: "request-auth" } as const;
  const q = creditsQuota(readCredits(body({ key_limit: 0.07, available: 0.07, balance: 200, reserved: 0, key_spent_since: UPDATED - 60 }))!, lane, 5);
  expect(q.clock).toEqual({ observedAt: UPDATED * 1000, basis: "vendor", precision: "s" });
  expect(q.credits?.complete).toBe(false); // plan allowance and promo credits are not reported
  const [account, key] = q.credits!.rows;
  expect(account).toMatchObject({ key: "account", balance: 200, reserved: 0, available: null, remainingCap: null });
  expect(key).toMatchObject({
    key: "key", available: 0.07, remainingCap: 0.07, uncapped: false, spent: 0.5,
    spendScope: "since", spentSince: (UPDATED - 60) * 1000, balance: null, cap: null,
  });
  const noClock = creditsQuota(readCredits({ ...body(), updated_at: undefined })!, lane, 5);
  expect(noClock.clock.basis).toBe("first-receipt");
  expect(noClock.uncertainty).toContain("clock_first_receipt");
});

it("says a key cap, not the account, limits available", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok(body({ balance: 200, reserved: 0, available: 0.07, key_limit: 0.07 }))));
  const { reader } = createRefuselessAllowance(bus(), () => "test-value");
  const view = creditsView(await reader.read({ provider: "refuseless" }, true))!;
  expect(view.current).toBe(true);
  expect(capLimited(view)).toBe(true);
  expect(footerText(view)).toBe("Refuseless $0.07 (key cap; account $200.00)");
  const text = creditsText(view);
  expect(text).toContain("Account (shared by all its keys): balance $200.00, reserved $0.00");
  expect(text).toContain("This key: available $0.07, spent $0.50 (all time), spending cap (key or workspace) $0.07 left");
  expect(text).toContain("limited by this key's (or its workspace's) spending cap, not by the account's $200.00");
  expect(text).toContain("Plan allowances and promo credits aren't reported");
  expect(preflightText(view, 1)).toContain("raise this key's (or its workspace's) spending cap");
  expect(preflightText(view, 0.01)).toBeUndefined();
  const uncapped = creditsView(await reader.read({ provider: "refuseless" }, false))!;
  expect(footerText({ ...uncapped, key: { ...uncapped.key!, remainingCap: null, uncapped: true } })).toBe("Refuseless $0.07");
});

it("coalesces reads, spaces them one second apart and classifies failures without server prose", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(ok(body()));
  vi.stubGlobal("fetch", fetch);
  const a = createRefuselessAllowance(bus(), () => "test-value");
  const target = { provider: "refuseless" };
  await Promise.all([a.reader.read(target, true), a.reader.read(target, true)]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(a.due()).toBe(false);
  fetch.mockResolvedValueOnce(err(429, "rate_limit_exceeded"));
  const throttled = a.reader.read(target, true);
  await vi.advanceTimersByTimeAsync(READ_SPACING_MS - 1);
  expect(fetch).toHaveBeenCalledTimes(1); // still waiting for the spacing
  await vi.advanceTimersByTimeAsync(1);
  const result = await throttled;
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(result.lastAttempt).toMatchObject({ outcome: "failed", reason: "read_throttled" });
  expect(JSON.stringify(result)).not.toContain("sensitive server text");
  // the earlier observation stays, and the failed refresh is a finding
  expect(creditsView(result)?.key?.available).toBe(2);
  expect(result.findings.map((f) => f.code)).toContain("refresh-failed");
  expect(footerText(creditsView(result))).toBe("Refuseless $2.00 (last read failed)");
  expect(preflightText(creditsView(result), 5)).toMatch(/top up\. This uses the last reading \(2026-12-15T00:00:00\.000Z\), which may be out of date/);
  for (const [status, code, reason] of [[401, "invalid_api_key", "permission_denied"], [401, "key_expired", "expired"], [503, "gateway_down", "source_unavailable"]] as const) {
    await vi.advanceTimersByTimeAsync(READ_SPACING_MS);
    fetch.mockResolvedValueOnce(err(status, code));
    const r = a.reader.read(target, true);
    await vi.advanceTimersByTimeAsync(READ_SPACING_MS);
    expect((await r).lastAttempt?.reason).toBe(reason);
  }
  await vi.advanceTimersByTimeAsync(READ_SPACING_MS);
  fetch.mockResolvedValueOnce(new Response("<html>challenge</html>", { status: 200 }));
  const html = a.reader.read(target, true);
  await vi.advanceTimersByTimeAsync(READ_SPACING_MS);
  expect((await html).lastAttempt?.reason).toBe("invalid_field");
});

it("never shows another key's amounts: a key change abandons the old read and starts empty", async () => {
  vi.useFakeTimers();
  let resolveOld!: (r: Response) => void;
  const fetch = vi.fn()
    .mockReturnValueOnce(new Promise<Response>((r) => (resolveOld = r)))
    .mockResolvedValueOnce(ok(body({ available: 7 })));
  vi.stubGlobal("fetch", fetch);
  let key = "old-test-value";
  const { reader } = createRefuselessAllowance(bus(), () => key);
  const target = { provider: "refuseless" };
  const stale = reader.read(target, true);
  await vi.advanceTimersByTimeAsync(0);
  key = "new-test-value";
  expect(creditsView(await reader.read(target, false))).toBeUndefined();
  const fresh = reader.read(target, true);
  await vi.advanceTimersByTimeAsync(READ_SPACING_MS);
  resolveOld(ok(body({ available: 99 })));
  expect(creditsView(await stale)).toBeUndefined();
  expect(creditsView(await fresh)?.key?.available).toBe(7);
  expect(fetch.mock.calls[1][1].headers.authorization).toBe("Bearer new-test-value");
  key = "";
  const none = await reader.read(target, true);
  expect(creditsView(none)).toBeUndefined();
  expect(none.lastAttempt?.reason).toBe("logged_out");
});

it("keeps every readable field when one is missing, and flags it", () => {
  const { key_spent: _s, updated_at: _u, ...partial } = body({ balance: 200 });
  const r = readCredits(partial)!;
  expect(r).toMatchObject({ balance: 200, reserved: 1, available: 2, key_spent: null });
  expect(r.uncertainty).toEqual(expect.arrayContaining(["missing_field", "clock_first_receipt"]));
  expect(readCredits({ ...body(), key_limit: "x" })!.key_limit).toBeUndefined();
  expect(readCredits({ ...body(), key_limit: "x" })!.uncertainty).toContain("invalid_field");
  expect(readCredits(undefined)).toBeUndefined(); // an HTML page parses to nothing
  expect(readCredits({ error: "x" })).toBeUndefined();
});

it("says when Refuseless sent no read time or a field is missing, instead of claiming its clock", async () => {
  const { key_spent: _s, updated_at: _u, ...partial } = body();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok(partial)));
  const { reader } = createRefuselessAllowance(bus(), () => "test-value");
  const view = creditsView(await reader.read({ provider: "refuseless" }, true))!;
  expect(view.clock).toBe("first-receipt");
  expect(footerText(view)).toBe("Refuseless $2.00 (unconfirmed)");
  const text = creditsText(view);
  expect(text).toContain("this machine's clock; Refuseless sent no read time");
  expect(text).not.toContain("Refuseless clock");
  expect(text).toContain("uncertain: missing field, clock first receipt");
  expect(text).toContain("spent unknown (period unknown)");
});

it("compares amounts in micro-dollars and shows sub-cent amounts", () => {
  const view = (balance: number, reserved: number, cap: number, available: number) => ({
    account: { key: "account", balance, reserved } as any,
    key: { key: "key", available, remainingCap: cap, uncapped: false } as any,
    current: true, refreshFailed: false, observedAt: null, clock: "vendor" as const, currency: "USD", uncertainty: [],
  });
  expect(capLimited(view(0.8, 0.1, 0.7, 0.7))).toBe(false); // 0.8 - 0.1 is 0.7000000000000001 in floats
  expect(capLimited(view(0.8, 0, 0.7, 0.7))).toBe(true);
  expect(usd(0.000123)).toBe("$0.000123");
  expect(usd(0.004)).toBe("$0.004");
  expect(usd(0.006)).toBe("$0.006");
  expect(usd(0.07)).toBe("$0.07");
  expect(usd(0.5)).toBe("$0.50");
  expect(preflightText(view(5, 0, 5, 1.001), 1.002)).toContain("available $1.001000 is below the estimated worst-case hold $1.002000");
  expect(preflightText(view(1, 0, 1, 0.006), 0.009)).toContain("available $0.006 is below the estimated worst-case hold $0.009");
  expect(usd(0)).toBe("$0.00");
  expect(usd(194.811743)).toBe("$194.81");
});

it("refuses selectors without a vendor read and keeps the cached reading", async () => {
  const fetch = vi.fn(async () => ok(body()));
  vi.stubGlobal("fetch", fetch);
  const { reader } = createRefuselessAllowance(bus(), () => "test-value");
  const results = await Promise.all([undefined, "key", "account"].map((selector) =>
    reader.read(selector ? { provider: "refuseless", selector } : { provider: "refuseless" }, true)));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(results[1].lastAttempt).toMatchObject({ outcome: "unavailable" });
  expect(results[1].sources).toEqual([]);
  expect(creditsView(await reader.read({ provider: "refuseless" }, false))?.key?.available).toBe(2);
});

it("spaces vendor reads from the previous read's actual start, even after the event loop stalls", async () => {
  vi.useFakeTimers();
  const starts: number[] = [];
  vi.stubGlobal("fetch", vi.fn(async () => { starts.push(Date.now()); return ok(body()); }));
  const { reader, due } = createRefuselessAllowance(bus(), () => "test-value");
  const target = { provider: "refuseless" };
  const t0 = Date.now();
  const first = reader.read(target, true);
  await vi.advanceTimersByTimeAsync(0);
  const second = reader.read(target, true).then(() => reader.read(target, true));
  await vi.advanceTimersByTimeAsync(0);
  expect(due()).toBe(false);
  vi.setSystemTime(t0 + 2000); // a stall: timers overdue
  await vi.advanceTimersByTimeAsync(5 * READ_SPACING_MS);
  await Promise.all([first, second]);
  const gaps = starts.slice(1).map((t, i) => t - starts[i]);
  expect(starts.length).toBe(3);
  for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(READ_SPACING_MS);
});

it("a slow lookup for the old key can't replace a newer key's reading", async () => {
  const fetch = vi.fn(async (_u: string, init: any) =>
    ok(body({ available: init.headers.authorization === "Bearer new-test-value" ? 12 : 99 })));
  vi.stubGlobal("fetch", fetch);
  let key = "old-test-value";
  let hold: (() => void) | undefined;
  const keyOf = () => {
    const k = key;
    if (hold) return k;
    return new Promise<string>((r) => (hold = () => r(k))); // the first lookup is slow
  };
  const { reader } = createRefuselessAllowance(bus(), keyOf);
  const target = { provider: "refuseless" };
  const old = reader.read(target, false);
  await vi.waitFor(() => expect(hold).toBeTypeOf("function")); // the old key's lookup has really started
  key = "new-test-value";
  const fresh = await reader.read(target, true);
  expect(creditsView(fresh)?.key?.available).toBe(12);
  hold!();
  // The old lookup is older news: answered for the newest key, never with the old key's amounts.
  expect(creditsView(await old)?.key?.available ?? 12).toBe(12);
  expect(creditsView(await reader.read(target, false))?.key?.available).toBe(12);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("A -> B -> A starts A afresh; a refused selector read sees no key at all", async () => {
  let n = 0;
  vi.stubGlobal("fetch", vi.fn(async () => ok(body({ available: ++n }))));
  let key = "a-test-value";
  const changes: boolean[] = [];
  const { reader } = createRefuselessAllowance(bus(), () => key, (k, change) => { if (change) changes.push(!!k); });
  const target = { provider: "refuseless" };
  expect(creditsView(await reader.read(target, true))?.key?.available).toBe(1);
  key = "b-test-value";
  // Refused before resolve (single unnamed lane): it observes nothing.
  await reader.read({ provider: "refuseless", selector: "x" }, false);
  expect(changes).toEqual([]);
  await reader.read(target, false); // B is seen
  key = "a-test-value";
  expect(creditsView(await reader.read(target, false))).toBeUndefined();
  expect(changes).toEqual([true, true]);
});

it("the watcher reports every change and fences a lookup overtaken by a new reading", async () => {
  let key = "a-test-value";
  const changed = vi.fn();
  let hold: (() => void) | undefined;
  const keyOf = vi.fn<() => string | Promise<string>>(() => key);
  const a = createRefuselessAllowance(bus(), keyOf, (k, reason) => { if (reason) changed(!!k, reason); });
  const target = { provider: "refuseless" };
  vi.stubGlobal("fetch", vi.fn(async () => ok(body({ available: 12 }))));
  expect(creditsView(await a.reader.read(target, true))?.key?.available).toBe(12);
  const before = a.version();
  keyOf.mockImplementationOnce(() => new Promise(resolve => { hold = () => resolve("a-test-value"); }));
  const old = a.reader.read(target, false);
  await vi.waitFor(() => expect(hold).toBeTypeOf("function"));
  key = "b-test-value";
  expect(creditsView(await a.reader.read(target, false))).toBeUndefined();
  expect(a.version()).not.toBe(before);
  hold!();
  expect(creditsView(await old)).toBeUndefined();
  expect(a.keyed()).toBe(true);
  expect(changed).toHaveBeenCalledExactlyOnceWith(true, "switch");
  key = "c-test-value";
  await a.reader.read(target, false);
  expect(changed.mock.calls).toEqual([[true, "switch"], [true, "switch"]]);
});

it("a read waiting for the spacing doesn't go out once another key is seen", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => ok(body()));
  vi.stubGlobal("fetch", fetch);
  let key = "a-test-value";
  const { reader } = createRefuselessAllowance(bus(), () => key);
  const target = { provider: "refuseless" };
  await reader.read(target, true);
  expect(fetch).toHaveBeenCalledTimes(1);
  const queued = reader.read(target, true); // waits for the spacing
  await vi.advanceTimersByTimeAsync(0);
  key = "b-test-value";
  await reader.read({ provider: "refuseless", selector: "x" }, false); // B is seen
  await vi.advanceTimersByTimeAsync(READ_SPACING_MS);
  expect((await queued).lastAttempt?.reason).toBe("superseded");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("a slow lookup that saw an older key can't evict the newer key's reading", async () => {
  let n = 0;
  vi.stubGlobal("fetch", vi.fn(async () => ok(body({ available: ++n }))));
  let key = "a-test-value";
  let hold: (() => void) | undefined;
  let holdNext = false;
  const keyOf = () => {
    const k = key;
    if (!holdNext) return k;
    holdNext = false;
    return new Promise<string>((r) => (hold = () => r(k)));
  };
  const { reader } = createRefuselessAllowance(bus(), keyOf);
  const target = { provider: "refuseless" };
  expect(creditsView(await reader.read(target, true))?.key?.available).toBe(1);
  key = "b-test-value";
  holdNext = true;
  const slow = reader.read(target, false); // B's lookup, held
  await vi.waitFor(() => expect(hold).toBeTypeOf("function"));
  key = "a-test-value";
  await new Promise((r) => setTimeout(r, READ_SPACING_MS)); // past the spacing
  expect(creditsView(await reader.read(target, true))?.key?.available).toBe(2);
  hold!();
  await slow;
  expect(creditsView(await reader.read(target, false))?.key?.available).toBe(2);
});

it("an overtaken lookup looks again, so a logout after it started is never answered with an older key", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ok(body({ available: 12 }))));
  let key: string | undefined = "a-test-value";
  let hold: (() => void) | undefined;
  let holdNext = false;
  const keyOf = () => {
    const k = key;
    if (!holdNext) return k;
    holdNext = false;
    return new Promise<string | undefined>((r) => (hold = () => r(k)));
  };
  const changes: boolean[] = [];
  const a = createRefuselessAllowance(bus(), keyOf, (k, change) => { if (change) changes.push(!!k); });
  const target = { provider: "refuseless" };
  holdNext = true;
  const held = a.reader.read(target, false); // its lookup saw A and is held
  await vi.waitFor(() => expect(hold).toBeTypeOf("function"));
  key = "b-test-value";
  expect(creditsView(await a.reader.read(target, true))?.key?.available).toBe(12);
  key = undefined; // logout, with no reader call in between
  hold!();
  expect(creditsView(await held)).toBeUndefined();
  expect(a.keyed()).toBe(false);
  expect(changes.at(-1)).toBe(false);
});

it("a read waiting for its slot asks Pi for the key again and never sends a logged-out key", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => ok(body()));
  vi.stubGlobal("fetch", fetch);
  let key: string | undefined = "a-test-value";
  const { reader } = createRefuselessAllowance(bus(), () => key);
  const target = { provider: "refuseless" };
  await reader.read(target, true);
  const queued = reader.read(target, true);
  await vi.advanceTimersByTimeAsync(0);
  key = undefined; // logout during the spacing wait, no other reader call
  await vi.advanceTimersByTimeAsync(READ_SPACING_MS);
  expect((await queued).lastAttempt?.reason).toBe("superseded");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("rejects unrepresentable times and never shows another unit as dollars", () => {
  const r = readCredits(body({ updated_at: 8_650_000_000_000, key_spent_since: 8_650_000_000_000 }))!;
  expect(r.updated_at).toBeNull();
  expect(r.key_spent_since).toBeUndefined();
  expect(r.uncertainty).toEqual(expect.arrayContaining(["invalid_field", "clock_first_receipt"]));
  const lane = { selector: null, scopeRef: null, binding: "verified", bindingBasis: "request-auth" } as const;
  const q = creditsQuota(readCredits(body({ unit: "eur" }))!, lane, Date.now());
  expect(q.credits!.rows[0].currency).toBe("EUR");
  expect(q.uncertainty).toContain("unknown_unit");
  const view = {
    account: q.credits!.rows[0], key: q.credits!.rows[1], current: true, refreshFailed: false,
    observedAt: q.clock.observedAt, clock: "vendor" as const, currency: "EUR", uncertainty: q.uncertainty,
  };
  expect(footerText(view)).toBe("Refuseless 2 EUR (unconfirmed)");
  expect(creditsText(view)).not.toContain("$2");
  expect(preflightText(view, 100)).toBeUndefined();
});

it("offers the reading on the shared bus and records it in the journal without the key", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok(body({ balance: 200, reserved: 0, available: 0.07, key_limit: 0.07 }))));
  const entries: { type: string; data: unknown }[] = [];
  const lifecycle = new Map<string, ((e: unknown, ctx: unknown) => void)[]>();
  const branch = [{ id: "m1", type: "message", message: { role: "user" } }];
  const manager = {
    getSessionId: () => "s1", getLeafId: () => branch.at(-1)!.id, getSessionFile: () => undefined,
    getBranch: () => [...branch], getEntries: () => [...branch],
  };
  const pi = {
    ...bus(),
    on(event: string, h: (e: unknown, ctx: unknown) => void) { lifecycle.set(event, [...(lifecycle.get(event) ?? []), h]); },
    appendEntry(type: string, data: unknown) { entries.push({ type, data }); },
  };
  createRefuselessAllowance(pi, () => "test-value");
  for (const h of lifecycle.get("session_start") ?? []) h({ type: "session_start" }, { sessionManager: manager });
  const { results, missing, conflicts } = await queryAllowance(pi as any, { targets: [{ provider: "refuseless" }], refresh: true });
  expect(missing).toEqual([]);
  expect(conflicts).toEqual([]);
  const text = renderAllowance(results[0]);
  expect(text).toContain("credit account:");
  expect(text).toContain("balance 200");
  expect(text).toContain("credit key:");
  expect(text).toContain("remaining cap 0.07");
  const facts = entries.filter((e) => (e.data as any)?.event === "pi.provider.quota");
  expect(facts).toHaveLength(1);
  expect((facts[0].data as any).data.credits.rows.map((r: any) => r.key)).toEqual(["account", "key"]);
  const wire = JSON.stringify(results) + JSON.stringify(entries);
  expect(wire).not.toContain("test-value");
  expect(wire).not.toContain(createHash("sha256").update("https://api.refuseless.com/v1\ntest-value").digest("hex"));
});

it("an invented selector is refused before any key lookup, and a cold broad refresh still reads the sole lane", async () => {
  // Models have invented "current" and "default" for this single-lane reader (core #33).
  const fetch = vi.fn(async () => ok(body()));
  vi.stubGlobal("fetch", fetch);
  const keyOf = vi.fn(() => "test-value");
  const pi = bus();
  createRefuselessAllowance(pi, keyOf);
  for (const selector of ["current", "default"]) {
    const { results } = await queryAllowance(pi as any, { targets: [{ provider: "refuseless", selector }], refresh: true });
    expect(results[0].targeting).toMatchObject({ code: "unsupported_selector", suggestedTarget: { provider: "refuseless" } });
  }
  expect(keyOf).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  const { results } = await queryAllowance(pi as any, { refresh: true });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(renderAllowance(results[0])).toContain("credit key:");
});

it("notices logout and login away from any send, at status and allowance reads", async () => {
  // Pi 1.10 has no auth hook. Lost-secret recovery: logout, status, login, refresh. The watcher
  // compares an in-process fingerprint; it reports each change once and rotates the scope.
  vi.stubGlobal("fetch", vi.fn(async () => ok(body())));
  let key: string | undefined = "a-test-value";
  const seen: string[] = [];
  const a = createRefuselessAllowance(bus(), () => key, (_k, reason) => { if (reason) seen.push(reason); });
  const target = { provider: "refuseless" };
  expect(creditsView(await a.reader.read(target, true))?.key?.available).toBe(2);
  key = undefined;
  await a.reader.read(target, false);
  expect(a.keyed()).toBe(false);
  key = "a-test-value";
  expect(creditsView(await a.reader.read(target, false))).toBeUndefined(); // the old scope is gone
  expect(a.keyed()).toBe(true);
  key = "b-test-value";
  await a.reader.read(target, false);
  await a.reader.read(target, false);
  expect(seen).toEqual(["logout", "login", "switch"]);
  expect(a.version()).toBe(4);
});
