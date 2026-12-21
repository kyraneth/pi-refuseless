import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getSupportedThinkingLevels, normalizeContext } from "@earendil-works/pi-ai";
import { registryFixture, scratch, row, message, ok, target } from "./registry.ts";

const fixture: { key?: string } = {};
beforeEach(() => { fixture.key = "test-a"; });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });
async function start() {
  const h = await registryFixture(await scratch(), () => fixture.key);
  await h.start();
  // Exercise an ordinary Pi model-picker pass as well as startup. This also
  // gives the pre-core provider the same initial catalogue in regression runs.
  await h.registry.refresh({ ...target, allowNetwork: true });
  return h;
}

async function retainedOmission() {
  const h = await start();
  const answer = h.vendor.answer;
  h.vendor.answer = () => Response.json({ data: [] });
  await h.registry.refresh({ ...target, allowNetwork: true });
  h.vendor.answer = answer;
  return h;
}

it("uses a private API, maps known levels and accepts a compatible live request through Pi", async () => {
  const h = await start();
  const model = h.registry.find("refuseless", "old")!;
  expect(model?.api).toBe("refuseless");
  expect(getSupportedThinkingLevels(model)).toEqual(["off", "minimal", "medium", "xhigh"]);
  await h.emit("model_select", { model, source: "set" });
  expect(h.pi.setThinkingLevel).toHaveBeenCalledWith("medium");
  const send = vi.fn(async (_url: any, _init?: RequestInit) => ok());
  const result = await h.registry.streamSimple(model, { messages: [message] }, { fetch: send, reasoning: "medium" }).result();
  expect(result.errorMessage).toBeUndefined();
  expect(result.stopReason).toBe("stop");
  expect(result.usage).toMatchObject({ zeroRated: ["cacheWrite"] });
  expect(send).toHaveBeenCalledTimes(1);
  const [url, init] = send.mock.calls[0];
  expect(url).toBe("https://api.refuseless.com/v1/chat/completions");
  expect(init?.headers).toBeInstanceOf(Headers);
  expect(init?.redirect).toBe("error");
  expect(JSON.parse(String(init?.body)).reasoning_effort).toBe("medium");
});

it("verified sends need zero discovery reads, even with no default effort", async () => {
  const h = await start();
  h.vendor.answer = () => Response.json({ data: [{ ...row("old"), reasoning_default: undefined }] });
  await h.registry.refresh({ ...target, allowNetwork: true });
  const m = h.registry.find("refuseless", "old")!;
  h.fetch.mockClear();
  const send = vi.fn(async () => ok());
  const context = { messages: [message] };
  await h.registry.streamSimple(m, context, { fetch: send }).result();
  await h.registry.complete(m, context, { fetch: send });
  expect(send).toHaveBeenCalledTimes(2);
  expect(h.fetch).not.toHaveBeenCalled();
});

it("keeps a warm row verified throughout a background refresh, even on network failure", async () => {
  const h = await start();
  const send = vi.fn(async () => ok());
  const attempt = () => h.registry.streamSimple(h.registry.find("refuseless", "old")!,
    { messages: [message] }, { fetch: send }).result();
  h.fetch.mockClear();
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  h.fetch.mockImplementationOnce(async () => {
    entered();
    await held;
    return new Response(null, { status: 503 });
  });
  const refresh = h.registry.refresh({ ...target, allowNetwork: true });
  await waiting;
  try {
    expect((await attempt()).stopReason).toBe("stop");
  } finally {
    release();
    await refresh;
  }
  expect((await attempt()).stopReason).toBe("stop");
  expect(send).toHaveBeenCalledTimes(2);
  expect(h.fetch).toHaveBeenCalledTimes(1); // only the registry refresh
});

it("an explicit effort list removes dropped levels and reasoning; an absent field preserves them", async () => {
  const h = await registryFixture(await scratch(), () => fixture.key);
  let levels: string[] | undefined = ["off", "low", "high", "max"];
  h.vendor.answer = () => Response.json({ data: [{ ...row("old"), reasoning_efforts: levels }] });
  await h.start();
  const model = () => h.registry.find("refuseless", "old")!;
  expect(getSupportedThinkingLevels(model())).toEqual(levels);
  levels = ["off", "low", "high", "new_vendor_level"];
  await h.command();
  expect(getSupportedThinkingLevels(model())).toEqual(["off", "low", "high"]);
  expect(model().thinkingLevelMap?.max).toBeNull();
  levels = undefined;
  await h.command();
  expect(model().reasoning).toBe(true);
  expect(getSupportedThinkingLevels(model())).toEqual(["off", "low", "high"]);
  levels = [];
  await h.command();
  expect(model().reasoning).toBe(false);
  expect(getSupportedThinkingLevels(model())).toEqual(["off"]);
  expect(model().thinkingLevelMap?.high).toBeNull();
});

it("a send with a changed key refuses once, rebinds exactly once and never reads the key in transport", async () => {
  const h = await start();
  const old = h.registry.find("refuseless", "old")!;
  h.ctx.model = old;
  await h.command("");
  expect(h.ui.setStatus).toHaveBeenLastCalledWith("refuseless", expect.stringContaining("$2.00"));
  h.ui.notify.mockClear();
  h.fetch.mockClear();
  const send = vi.fn(async () => ok());
  const attempt = () => h.registry.streamSimple(old, { messages: [message] }, { fetch: send }).result();
  fixture.key = "test-b";
  h.vendor.answer = () => Response.json({ data: [row("b-only")] });
  // Stop the separate auth-change refresh at entry, before it can discover B.
  const refresh = h.registry.refresh.bind(h.registry);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const calls = vi.spyOn(h.registry, "refresh").mockImplementation(async options => {
    await held;
    return refresh(options);
  });
  try {
    const reply = await attempt();
    expect(send).not.toHaveBeenCalled();
    expect(reply.stopReason).toBe("error");
    expect(reply.errorMessage).toBe("The Refuseless key changed; the catalog is being re-checked. Send again once it finishes.");
    await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(1));
    expect(h.ui.setStatus).toHaveBeenLastCalledWith("refuseless", undefined);
    expect(h.ids()).toEqual([]);
    expect((await attempt()).stopReason).toBe("error");
    expect(calls).toHaveBeenCalledTimes(1);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally { release(); }
  // The watcher reports B too; both observations share a single refresh.
  await h.command("");
  expect(calls).toHaveBeenCalledTimes(1);
  expect(h.notes().match(/key change: success/g)).toHaveLength(1);
  expect(h.notes()).not.toContain("test-b");
  expect(h.ids()).toEqual(["b-only"]);
  expect(h.fetch.mock.calls.filter(([url]) => url.endsWith("/models"))).toHaveLength(1);
  const lookup = vi.spyOn(h.registry, "getApiKeyForProvider");
  const b = h.registry.find("refuseless", "b-only")!;
  const reply = await h.registry.streamSimple(b, { messages: [message] }, { fetch: send }).result();
  expect(reply.stopReason).toBe("stop");
  expect(send).toHaveBeenCalledTimes(1);
  expect(lookup).not.toHaveBeenCalled();
});

it("missing and empty send keys refuse without invalidating the verified binding or refreshing", async () => {
  const h = await start();
  const model = h.registry.find("refuseless", "old")!;
  const refresh = vi.spyOn(h.registry, "refresh");
  const send = vi.fn(async () => ok());
  h.fetch.mockClear();
  const context = normalizeContext({ messages: [message] });
  for (const stream of [h.provider.stream, h.provider.streamSimple]) {
    for (const apiKey of [undefined, ""])
      expect(() => stream(model, context, { apiKey, fetch: send })).toThrow(/Refuseless key changed/);
  }
  expect(h.ids()).toEqual(["old"]);
  expect(send).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
  expect(h.fetch).not.toHaveBeenCalled();
  const result = await h.provider.streamSimple(model, context, { apiKey: fixture.key, fetch: send }).result();
  expect(result.stopReason).toBe("stop");
  expect(send).toHaveBeenCalledTimes(1);
});

it("a keyed provisional row cannot send until a refresh verifies the key", async () => {
  const h = await start();
  fixture.key = undefined;
  await h.registry.refresh({ ...target, allowNetwork: false });
  fixture.key = "test-a";
  const model = h.registry.find("refuseless", "old")!;
  expect(model.label).toContain("unverified");
  h.fetch.mockClear();
  const send = vi.fn(async () => ok());
  const result = await h.registry.streamSimple(model, { messages: [message] }, { fetch: send }).result();
  expect(send).not.toHaveBeenCalled();
  expect(h.fetch).not.toHaveBeenCalled();
  expect(result.stopReason).toBe("error");
  await h.command();
  const verified = h.registry.find("refuseless", "old")!;
  h.fetch.mockClear();
  const reply = await h.registry.streamSimple(verified, { messages: [message] }, { fetch: send }).result();
  expect(reply.stopReason).toBe("stop");
  expect(send).toHaveBeenCalledTimes(1);
  expect(h.fetch).not.toHaveBeenCalled();
});

it("an omission merged from a concurrent disk writer must pass live admission", async () => {
  const dir = await scratch();
  const first = await registryFixture(dir, () => fixture.key);
  first.vendor.answer = () => Response.json({ data: [row("old"), row("keep")] });
  await first.start();
  const saved = await first.stored();
  // Deliver the other writer's publication between the offline prepass and
  // the network phase, while this registry still has no rows of its own.
  const path = join(dir, "models-store.json");
  await writeFile(path, JSON.stringify({}));
  const h = await registryFixture(dir, () => fixture.key);
  const auth = h.provider.auth.apiKey!;
  const check = auth.check!;
  vi.spyOn(auth as { check: typeof check }, "check").mockImplementationOnce(async input => {
    await writeFile(path, JSON.stringify({ refuseless: saved }));
    return check(input);
  });
  h.vendor.answer = () => Response.json({ data: [row("keep")] });
  await h.start();
  expect(h.ids()).toEqual(["keep", "old"]);
  const send = vi.fn(async () => ok());
  h.fetch.mockClear();
  const model = h.registry.find("refuseless", "old")!;
  const reply = await h.registry.streamSimple(model, { messages: [message] }, { fetch: send }).result();
  expect(h.fetch).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  expect(reply.errorMessage).toContain("admission refused");
});

it("a retained omission needs one discovery read per send until listed by a refresh", async () => {
  const h = await retainedOmission();
  const m = h.registry.find("refuseless", "old")!;
  expect(m.label).toContain("not in latest reply");
  h.fetch.mockClear();
  const send = vi.fn(async () => ok());
  const attempt = () => h.registry.streamSimple(m, { messages: [message] }, { fetch: send }).result();
  expect((await attempt()).stopReason).toBe("stop");
  expect(h.fetch).toHaveBeenCalledTimes(1);
  expect((await attempt()).stopReason).toBe("stop");
  expect(h.fetch).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledTimes(2);
  await h.registry.refresh({ ...target, allowNetwork: true });
  h.fetch.mockClear();
  expect((await attempt()).stopReason).toBe("stop");
  expect(h.fetch).not.toHaveBeenCalled();
});

it("a documented 404 stops retries, records confirmed protocol evidence and rechecks just that ID", async () => {
  const h = await start();
  h.vendor.answer = () => Response.json({ data: [row("old"), row("other")] });
  await h.command();
  h.fetch.mockClear();
  const send = vi.fn(async () => ok()).mockResolvedValueOnce(Response.json(
    { error: { code: "model_not_found", type: "api_error", message: "do not echo" } },
    { status: 404, headers: { "x-should-retry": "true" } },
  ));
  const attempt = (id: string) => h.registry.streamSimple(h.registry.find("refuseless", id)!,
    { messages: [message] }, { fetch: send, maxRetries: 1 }).result();
  const reply = await attempt("old");
  expect(reply.stopReason).toBe("error");
  expect(reply.errorMessage).toBe("Refuseless no longer offers old; run /refuseless refresh");
  expect(send).toHaveBeenCalledTimes(1);
  const errors = h.journal.filter(e => e.data.event === "pi.provider.error");
  expect(errors.at(-1)?.data.data).toMatchObject({
    category: "protocol", httpStatus: 404, evidenceClass: "typed", confidence: "confirmed", phase: "submission",
  });
  expect((await attempt("other")).stopReason).toBe("stop");
  expect(h.fetch).not.toHaveBeenCalled();
  expect((await attempt("old")).stopReason).toBe("stop");
  expect(h.fetch).toHaveBeenCalledTimes(1);
  // A positive admission-time listing, not a catalog query, releases the ID.
  expect((await attempt("old")).stopReason).toBe("stop");
  expect(h.fetch).toHaveBeenCalledTimes(1);
});

it("a declined publication cannot clear a typed 404 or replace the published picker hint", async () => {
  const dir = await scratch();
  const h = await registryFixture(dir, () => fixture.key);
  h.vendor.answer = () => Response.json({ data: [row("old"), row("extra")] });
  await h.start();
  const send = vi.fn(async () => ok()).mockResolvedValueOnce(Response.json(
    { error: { code: "model_not_found" } }, { status: 404 },
  ));
  const model = () => h.registry.find("refuseless", "old")!;
  const attempt = () => h.registry.streamSimple(model(), { messages: [message] }, { fetch: send }).result();
  expect((await attempt()).errorMessage).toContain("no longer offers old");
  send.mockClear();
  // Another process writes between Pi's offline preimage and network pass.
  const saved = await h.stored();
  const auth = h.provider.auth.apiKey!;
  const check = auth.check!;
  vi.spyOn(auth as { check: typeof check }, "check").mockImplementationOnce(async input => {
    const models = [...saved.models, { ...saved.models[0], id: "other", name: "Other" }];
    await writeFile(join(dir, "models-store.json"), JSON.stringify({ refuseless: { ...saved, models } }));
    return check(input);
  });
  h.vendor.answer = () => Response.json({ data: [{ ...row("old"), reasoning_default: "minimal" }] });
  await h.command();
  expect(h.notes()).toContain("refresh: declined");
  h.vendor.answer = () => Response.json({ data: [] });
  h.fetch.mockClear();
  const refused = await attempt();
  expect(h.fetch).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  expect(refused.errorMessage).toContain("admission refused");
  await h.emit("model_select", { model: model(), source: "set" });
  expect(h.pi.setThinkingLevel).toHaveBeenCalledWith("medium");
  // Even a successful refresh cannot substitute for the missing ID's live admission.
  h.vendor.answer = () => Response.json({ data: [{ ...row("old"), reasoning_default: "minimal" }] });
  await h.command();
  expect(h.notes()).toContain("refresh: success");
  h.fetch.mockClear();
  expect((await attempt()).stopReason).toBe("stop");
  expect(h.fetch).toHaveBeenCalledTimes(1);
  await h.emit("model_select", { model: model(), source: "set" });
  expect(h.pi.setThinkingLevel).toHaveBeenLastCalledWith("minimal");
  h.pi.setThinkingLevel.mockClear();
  h.vendor.answer = () => Response.json({ data: [{ ...row("old"), reasoning_default: undefined }] });
  await h.command();
  await h.emit("model_select", { model: model(), source: "set" });
  expect(h.pi.setThinkingLevel).not.toHaveBeenCalled();
});

it("background never shrinks, even with force; an owned command follows a complete list including empty", async () => {
  const h = await start();
  h.vendor.answer = () => Response.json({ data: [row("new")] });
  await h.registry.refresh({ ...target, allowNetwork: true, force: true });
  expect(h.ids()).toEqual(["new", "old"]);
  await h.command();
  expect(h.ids()).toEqual(["new"]);
  expect(h.notes()).toContain("Removed (no longer offered to this key): old");
  expect(h.ui.confirm).not.toHaveBeenCalled();
  h.vendor.answer = () => Response.json({ data: [] });
  await h.command();
  expect(h.ids()).toEqual([]);
  expect(h.notes()).toContain("0 models.");
  expect(h.notes()).toContain("Removed (no longer offered to this key): new");
  expect((await h.stored()).models).toEqual([]);
});

it("an observed switch replaces the old list; logout clears it through a checked command", async () => {
  const h = await start();
  expect(h.ids()).toEqual(["old"]);
  const bytes = JSON.stringify(await h.stored());
  expect(bytes).not.toContain("test-a");
  await h.command("");
  expect(h.notes()).toContain("binding verified; overlay clear");
  fixture.key = "test-b";
  h.vendor.answer = () => Response.json({ data: [row("new")] });
  await h.command("");
  expect(h.notes()).toContain("key change: success");
  expect(h.ids()).toEqual(["new"]);
  expect(h.notes()).not.toContain("Removed");
  fixture.key = undefined;
  await h.command("");
  expect(h.ids()).toEqual([]);
  expect(await h.stored()).toBeUndefined();
  expect(h.notes()).toContain("Old catalog clear: committed");
  expect(h.notes()).toContain("/login");
  fixture.key = "test-a";
  await h.command("");
  expect(h.ids()).toEqual(["new"]);
  expect(h.notes()).not.toContain("test-a");
  expect(h.notes()).not.toContain("test-b");
});

it.each([
  ["billing fallback", { data: [{ ...row("old"), vision: undefined, max_output_tokens: 7 }, row("new")] }],
  ["unidentified", { data: [row("new"), { ...row("old"), id: null }] }],
  ["unsafe identifier", { data: [row("new"), row("../bad")] }],
  ["duplicate", { data: [row("new"), row("new")] }],
  ["malformed limit", { data: [row("new"), { ...row("old"), max_output_tokens: null }] }],
  ["malformed vision", { data: [row("new"), { ...row("old"), vision: 1 }] }],
  ["partial page", { data: [row("new")], has_more: true }],
] as const)("never publishes or proposes retirement for %s", async (kind, body) => {
  const h = await start();
  const saved = await h.stored();
  h.vendor.answer = () => Response.json(body);
  await h.command();
  expect(h.notes()).toContain("refresh: failed; storage unchanged");
  expect(h.ui.confirm).not.toHaveBeenCalled();
  expect(h.ids()).toEqual(["old"]);
  expect(await h.stored()).toEqual(saved);
  if (kind === "billing fallback") expect(h.notes()).toContain("fallback list");
  if (kind === "unidentified") expect(h.notes()).toContain("Unidentified model");
});

it("keeps the previous answer through gateway and bare 401 failures, but recognizes a documented sign-out", async () => {
  const h = await start();
  for (const [status, code] of [[503, "unknown"], [401, "unknown"], [401, "missing_api_key"]] as const) {
    h.vendor.answer = () => Response.json({ error: { code, message: "do not echo" } }, { status });
    await h.command();
    expect(h.ids()).toEqual(["old"]);
  }
  h.vendor.answer = () => Response.json({ error: { code: "key_revoked" } }, { status: 401 });
  await h.command();
  expect(h.ids()).toEqual([]);
  expect(h.notes()).toContain("key was rejected");
  expect(h.notes()).not.toContain("do not echo");
});

it("does not turn a successful store write followed by a Pi error into a removal claim", async () => {
  const h = await start();
  h.vendor.answer = () => Response.json({ data: [] });
  const refresh = h.registry.refresh.bind(h.registry);
  h.registry.refresh = async options => ({
    ...await refresh(options), errors: new Map([["refuseless", new SyntaxError("sensitive parse error")]]),
  });
  await h.command();
  expect((await h.stored()).models).toEqual([]);
  expect(h.notes()).toContain("refresh: failed; storage updated");
  expect(h.notes()).not.toContain("Removed");
  expect(h.notes()).not.toContain("sensitive parse error");
});

it("overlapping refreshes report their own removals and additions", async () => {
  const h = await start();
  const responses = [[], [row("new")]];
  h.vendor.answer = () => Response.json({ data: responses.shift() });
  await Promise.all([h.command(), h.command()]);
  const notes = h.ui.notify.mock.calls.map(call => call[0]);
  expect(notes[0]).toContain("refresh: success; saved");
  expect(notes[0]).toContain("Removed (no longer offered to this key): old");
  expect(notes[1]).toContain("Added: new");
  expect(notes[1]).not.toContain("Removed");
});

it.each([{ baseUrl: "https://override.invalid" }, { headers: { "X-Test": "sensitive-value" } }])(
  "refuses models.json composition on discovery and both streams: %j", async config => {
    const h = await start();
    const m = h.registry.find("refuseless", "old")!;
    h.fetch.mockClear();
    await h.overlay(config);
    await h.command();
    expect(h.notes()).toContain("Provider overrides refused");
    expect(h.notes()).not.toContain("sensitive-value");
    expect(h.notes()).not.toContain("override.invalid");
    const send = vi.fn();
    for (const stream of [h.provider.stream, h.provider.streamSimple])
      expect(() => stream(m, normalizeContext({ messages: [message] }), { apiKey: fixture.key, fetch: send })).toThrow(/overlay/);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  },
);

it("checks actual effort, limits, modalities and ID without substitution", async () => {
  const h = await start();
  const m = h.registry.find("refuseless", "old")!;
  const send = vi.fn(async () => ok());
  for (const options of [
    { reasoning: "low" as const }, { maxTokens: m.maxTokens + 1 },
    { onPayload: (p: any) => ({ ...p, model: "different" }) },
    { onPayload: (p: any) => ({ ...p, max_tokens: m.maxTokens + 1 }) },
    { onPayload: (p: any) => ({ ...p, messages: [{ role: "user", content: [{ type: "image_url" }] }] }) },
  ]) {
    const result = await h.registry.streamSimple(m, { messages: [message] }, { fetch: send, ...options }).result();
    expect(send).not.toHaveBeenCalled();
    expect(result.errorMessage).toContain("admission refused");
  }
});

it("cancellation during the live admission read stays an abort, not a protocol refusal", async () => {
  const h = await retainedOmission();
  const model = h.registry.find("refuseless", "old")!;
  const controller = new AbortController();
  const send = vi.fn(async () => ok());
  h.fetch.mockImplementationOnce(async () => {
    controller.abort();
    throw new DOMException("Request aborted", "AbortError");
  });
  const reply = await h.registry.streamSimple(model, { messages: [message] },
    { fetch: send, signal: controller.signal }).result();
  expect(reply.stopReason).toBe("aborted");
  expect(reply.errorMessage ?? "").not.toContain("admission refused");
  expect(send).not.toHaveBeenCalled();
  expect(h.journal.some(e => e.data.event === "pi.provider.error")).toBe(false);
});

it("estimates holds from verified prices only, never from a retained selection", async () => {
  const h = await start();
  const selected = h.registry.find("refuseless", "old")!;
  const payload = { messages: [message], max_tokens: 512 };
  h.ctx.model = { ...selected, cost: { ...selected.cost, output: 10000 } };
  await h.command("");
  h.ui.notify.mockClear();
  await h.emit("before_provider_request", { payload });
  expect(h.notes()).not.toContain("may be cut short");
  h.ctx.model = selected;
  h.vendor.answer = () => Response.json({ data: [{ ...row("old"),
    pricing: { ...row("old").pricing, output_per_m: 10000 } }] });
  await h.command();
  await h.emit("before_provider_request", { payload });
  expect(h.notes()).toContain("may be cut short");
  expect(payload.max_tokens).toBe(512);
});

it("an overlay installed during a Retry-After wait is terminal, with no new send or HTTP evidence", async () => {
  const h = await start();
  const m = h.registry.find("refuseless", "old")!;
  const send = vi.fn(async () => ok()).mockResolvedValueOnce(Response.json({ error: { code: "rate_limit_exceeded" } },
    { status: 429, headers: { "retry-after": "15" } }));
  const context = normalizeContext({ messages: [message] });
  const options = { apiKey: fixture.key, fetch: send };
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  await h.provider.streamSimple(m, context, options).result();
  const headers: Record<string, string> = {};
  const onResponse = vi.fn();
  const result = h.provider.streamSimple(m, context, { ...options, headers, maxRetries: 1, onResponse }).result();
  await new Promise(resolve => setImmediate(resolve));
  headers["X-Override"] = "sensitive-value";
  await vi.advanceTimersByTimeAsync(15_000);
  const reply = await result;
  expect(send).toHaveBeenCalledTimes(1);
  expect(reply.errorMessage).toContain("admission refused");
  expect(onResponse).not.toHaveBeenCalled();
  expect(h.notes()).toContain("overrides refused");
  expect(h.notes()).not.toContain("sensitive-value");
  const errors = h.journal.filter(e => e.data.event === "pi.provider.error");
  expect(errors.at(-1)?.data.data).toMatchObject({
    category: "protocol", phase: "preflight", httpStatus: null, confidence: "uncertain",
  });
});

it("checks discovery composition again after Pi checks configured auth", async () => {
  const h = await start();
  const auth = h.provider.auth.apiKey!;
  const check = auth.check!;
  const all = h.registry.getAll.bind(h.registry);
  h.fetch.mockClear();
  vi.spyOn(auth as { check: typeof check }, "check").mockImplementationOnce(async input => {
    const result = await check(input);
    h.registry.getAll = () => all().map(m => m.provider === "refuseless" ? { ...m, headers: {} } : m);
    return result;
  });
  await h.registry.refresh({ ...target, allowNetwork: true });
  expect(h.fetch).not.toHaveBeenCalled();
  expect(h.notes()).toContain("overrides refused");
});

it("checks composition in the sending stack after request preparation", async () => {
  const h = await start();
  const model = h.registry.find("refuseless", "old")!;
  const headers: Record<string, string> = {};
  const send = vi.fn(async () => ok());
  const all = h.registry.getAll.bind(h.registry);
  const reply = await h.provider.streamSimple(model, normalizeContext({ messages: [message] }), {
    apiKey: fixture.key, fetch: send, headers,
    onPayload(payload) {
      // The first transport check has captured header names before readback.
      // Only a fresh check at the actual send sees the newly installed override.
      vi.spyOn(h.registry, "getAll").mockImplementationOnce(() => {
        headers["X-Override"] = "private";
        return all();
      });
      return payload;
    },
  }).result();
  expect(send).not.toHaveBeenCalled();
  expect(reply.errorMessage).toContain("admission refused");
  expect(h.notes()).toContain("overrides refused");
});

it.each(["key", "shutdown", "readback"])("refuses a %s change during the free live check before inference", async change => {
  const h = await retainedOmission();
  const m = h.registry.find("refuseless", "old")!;
  const send = vi.fn(async () => ok());
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const answer = h.vendor.answer;
  h.vendor.answer = () => {
    const response = answer();
    const read = response.json.bind(response);
    response.json = async () => { entered(); await held; return read(); };
    return response;
  };
  const pending = h.registry.streamSimple(m, { messages: [message] }, { fetch: send }).result();
  const first = await Promise.race([waiting.then(() => "checking"), pending.then(() => "sent")]);
  expect(first).toBe("checking");
  if (change === "key") {
    fixture.key = "test-b";
    await h.registry.refresh({ ...target, allowNetwork: false });
  }
  if (change === "shutdown") await h.emit("session_shutdown");
  if (change === "readback") h.registry.getAll = () => { throw new Error("sensitive readback value"); };
  release();
  const reply = await pending;
  expect(send).not.toHaveBeenCalled();
  expect(reply.errorMessage).toContain("admission refused");
  expect(h.notes()).not.toContain("sensitive readback value");
  if (change === "readback") expect(h.notes()).toContain("readback unavailable");
});

it("replaces a known price with unknown in the picker and usage, then accepts a known zero", async () => {
  const h = await start();
  const update = async (pricing: unknown) => {
    h.vendor.answer = () => Response.json({ data: [{ ...row("old"), pricing }] });
    await h.command();
    return h.registry.find("refuseless", "old")!;
  };
  const unknown = await update(undefined);
  expect(unknown.name).toContain("(pricing unknown)");
  expect(Object.values(unknown.cost)).toEqual([null, null, null, null]);
  const reply = await h.registry.streamSimple(unknown, { messages: [message] }, { fetch: async () => ok() }).result();
  expect(reply.stopReason).toBe("stop");
  expect(reply.usage.cost).toMatchObject({ basis: "unavailable", total: null, cacheWrite: null });
  const free = await update({ input_per_m: 0, cached_input_per_m: 0, output_per_m: 0 });
  expect(free.name).not.toContain("pricing unknown");
  expect(Object.values(free.cost)).toEqual([0, 0, 0, 0]);
});

it("advice after a failed reply follows Refuseless's documented code, and never echoes another", async () => {
  const h = await start();
  const provider = h.provider;
  const model = h.registry.find("refuseless", "old")!;
  const context = normalizeContext({ messages: [{ role: "user", content: "OK", timestamp: 0 }] });
  const apiKey = fixture.key!;
  const refuse = (code: string) => async () =>
    new Response(JSON.stringify({ error: { code, message: "server text" } }), { status: 402, headers: { "content-type": "application/json" } });
  const advise = async (code: string, replace = false) => {
    h.ctx.ui.notify.mockClear();
    const reply = await provider.streamSimple(model, context, { apiKey, fetch: refuse(code) }).result();
    // Another extension's replacement is a different object: only Pi's error text is left.
    await h.emit("message_end", { message: replace ? { ...reply } : reply });
    return h.ctx.ui.notify.mock.calls.map((c: any[]) => c[0]).join("\n");
  };
  expect(await advise("key_budget_exceeded")).toMatch(/^Refuseless key_budget_exceeded: .*raise it in the Refuseless console/);
  expect(await advise("key_budget_exceeded", true)).toMatch(/^Refuseless key_budget_exceeded: /);
  expect(await advise(apiKey)).not.toContain(apiKey);
  expect(await advise("constructor")).toBe("");
});
