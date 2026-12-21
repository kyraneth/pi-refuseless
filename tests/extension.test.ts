import { it, expect, vi, beforeEach, afterEach } from "vitest";
import extension from "../src/index.ts";
import { barrier, registryFixture, row, scratch, target } from "./registry.ts";
import { registerThinking } from "../src/thinking.ts";
import { catalogModels } from "../src/catalog.ts";
const model = catalogModels([
  {
    id: "test",
    abliterated: true,
    context_length: 1048576,
    reasoning_efforts: ["off", "low", "high", "max"],
    reasoning_default: "low",
    pricing: { input_per_m: 1, cached_input_per_m: 0, output_per_m: 2 },
  },
])[0];
beforeEach(() => {
  vi.stubEnv("PI_CODING_AGENT_DIR", "/tmp/pi-refuseless-test-agent");
  vi.stubEnv("PI_OFFLINE", "1");
  vi.stubEnv("REFUSELESS_API_KEY", "");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
function harness() {
  const handlers: Record<string, Function[]> = {};
  const commands: Record<string, any> = {};
  const tools: Record<string, any> = {};
  const listeners: Record<string, Set<Function>> = {};
  let level = "high";
  const pi = {
    events: {
      emit: (c: string, d: unknown) => { for (const h of [...(listeners[c] ?? [])]) h(d); },
      on: (c: string, h: Function) => { (listeners[c] ??= new Set()).add(h); return () => listeners[c].delete(h); },
    },
    registerTool: (t: any) => (tools[t.name] = t),
    getSettings: () => ({}),
    registerProvider: vi.fn(),
    on: (e: string, h: Function) => {
      (handlers[e] ??= []).push(h);
    },
    registerCommand: (name: string, c: any) => (commands[name] = c),
    getThinkingLevel: () => level,
    setThinkingLevel: vi.fn((l) => {
      level = l;
    }),
  };
  const ctx: any = {
    model,
    cwd: "/tmp/pi-refuseless-tests",
    scopedModels: [],
    isProjectTrusted: () => false,
    sessionManager: { getBranch: () => [] },
    ui: { notify: vi.fn(), setStatus: vi.fn() },
    modelRegistry: {
      getApiKeyForProvider: vi.fn().mockResolvedValue("test-value"),
      getAll: () => [model],
    },
  };
  return {
    pi,
    ctx,
    commands,
    tools,
    async emit(event: string, value: any = {}) {
      // Pi's turn_end always carries the turn's final message.
      if (event === "turn_end" && !value.message) value = { ...value, message: { role: "assistant", provider: "refuseless", usage: {} } };
      for (const h of handlers[event] ?? []) await h(value, ctx);
    },
  };
}
it("initial catalog default wins over implicit Pi medium→high, but reload/restore and explicit --thinking off win", async () => {
  const h = harness();
  registerThinking(h.pi as any);
  await h.emit("session_start", { reason: "startup" });
  expect(h.pi.setThinkingLevel).toHaveBeenCalledWith("low");
  h.pi.setThinkingLevel.mockClear();
  await h.emit("session_start", { reason: "reload" });
  expect(h.pi.setThinkingLevel).not.toHaveBeenCalled();
  process.argv.push("--thinking", "off");
  try {
    await h.emit("session_start", { reason: "startup" });
    expect(h.pi.setThinkingLevel).not.toHaveBeenCalled();
  } finally {
    process.argv.splice(-2);
  }
  h.ctx.sessionManager.getBranch = () => [{ type: "message" }];
  await h.emit("session_start", { reason: "startup" });
  expect(h.pi.setThinkingLevel).not.toHaveBeenCalled();
});
const creditsBody = (over: Record<string, unknown> = {}) => ({
  available: 0, balance: 1, reserved: 1, key_limit: null, key_spent: 2, updated_at: 1797292800, ...over,
});
/** A fresh Response per call; a Response body can only be read once. */
const answer = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const lastStatus = (h: Pick<ReturnType<typeof harness>, "ctx">) => h.ctx.ui.setStatus.mock.calls.at(-1)?.[1];
it("command renders both rows, footer switches away, unverified selection supplies no hold estimate", async () => {
  const fetch = vi.fn(async () => answer(creditsBody()));
  vi.stubGlobal("fetch", fetch);
  const h = harness();
  await extension(h.pi as any);
  await h.emit("session_start", { reason: "startup" });
  await vi.waitFor(() => expect(lastStatus(h)).toBe("Refuseless $0.00"));
  await h.commands.refuseless.handler("", h.ctx);
  expect(fetch).toHaveBeenCalledTimes(2); // the command really read again, after the spacing
  expect(
    h.ctx.ui.notify.mock.calls.some((c: any) =>
      c[0].includes("balance $1.00, reserved $1.00") && c[0].includes("spent $2.00") && c[0].includes("2026-12-15T")),
  ).toBe(true);
  expect(Object.keys(h.commands)).toContain("tether-usage");
  expect(Object.keys(h.tools)).toContain("provider_allowance");
  const payload = { messages: [{ role: "user", content: "Hello" }], max_tokens: 512 };
  await h.emit("before_provider_request", { payload });
  expect(
    h.ctx.ui.notify.mock.calls.some((c: any) => c[1] === "warning" && c[0].includes("may be cut short")),
  ).toBe(false);
  expect(payload.max_tokens).toBe(512);
  h.ctx.model = { ...model, provider: "other" };
  await h.emit("model_select", { model: h.ctx.model, source: "set" });
  expect(lastStatus(h)).toBeUndefined();
});
it("logout clears footer and known balance before the next request", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => answer(creditsBody({ balance: 0, reserved: 0 }))));
  const h = harness();
  await extension(h.pi as any);
  await h.emit("session_start", { reason: "startup" });
  await vi.waitFor(() => expect(lastStatus(h)).toBe("Refuseless $0.00"));
  h.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue(undefined);
  await h.emit("turn_end");
  await vi.waitFor(() => expect(lastStatus(h)).toBeUndefined());
  h.ctx.ui.notify.mockClear();
  // Same key back without another read: the reading was dropped at logout.
  h.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue("test-value");
  await h.emit("before_provider_request", { payload: { messages: [], max_tokens: 512 } });
  expect(h.ctx.ui.notify).not.toHaveBeenCalled();
});
it("the shared surfaces find the key while another provider is selected", async () => {
  const fetch = vi.fn(async () => answer(creditsBody({ available: 5, balance: 6, reserved: 1 })));
  vi.stubGlobal("fetch", fetch);
  const h = harness();
  h.ctx.model = { ...model, provider: "other" };
  await extension(h.pi as any);
  await h.emit("session_start", { reason: "startup" });
  expect(fetch).not.toHaveBeenCalled();
  const out = await h.tools.provider_allowance.execute("t1", { targets: [{ provider: "refuseless" }], refresh: true });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(out.content[0].text).toContain("available 5");
  expect(out.content[0].text).not.toContain("logged_out");
});
it("never shows a previous key's amounts after a key change, even when the new key's read fails", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const fetch = vi.fn(async () => answer(creditsBody({ available: 50, balance: 50, reserved: 0 })));
    vi.stubGlobal("fetch", fetch);
    const h = harness();
    await extension(h.pi as any);
    await h.emit("session_start", { reason: "startup" });
    await vi.waitFor(() => expect(lastStatus(h)).toBe("Refuseless $50.00"));
    h.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue("other-test-value");
    fetch.mockImplementation(async () => answer({ error: { code: "gateway_down" } }, 503));
    await vi.advanceTimersByTimeAsync(1000);
    await h.commands.refuseless.handler("", h.ctx);
    expect(lastStatus(h)).toBe("Refuseless credits unavailable");
    expect(h.ctx.ui.notify.mock.calls.at(-1)[0]).toContain("source unavailable");
    expect(JSON.stringify(h.ctx.ui.notify.mock.calls)).not.toContain("$50.00");
    await h.emit("before_provider_request", { payload: { messages: [], max_tokens: 1e9 } });
    expect(JSON.stringify(h.ctx.ui.notify.mock.calls)).not.toContain("$50.00");
  } finally {
    vi.useRealTimers();
  }
});
it("a slow credits read never holds a turn hook, and a read superseded by a model switch never paints", async () => {
  let release!: (r: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => (release = r))));
  const h = harness();
  await extension(h.pi as any);
  await h.emit("agent_start"); // returns although the read is still pending
  await h.emit("turn_end");
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  h.ctx.model = { ...model, provider: "other" };
  await h.emit("model_select", { model: h.ctx.model, source: "set" });
  expect(lastStatus(h)).toBeUndefined();
  release(answer(creditsBody({ available: 9 })));
  await new Promise((r) => setTimeout(r, 20));
  expect(lastStatus(h)).toBeUndefined();
});
it("a key change seen by the shared tool drops the footer's old amount at once", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    vi.stubGlobal("fetch", vi.fn(async () => answer(creditsBody({ available: 50, balance: 50, reserved: 0 }))));
    const h = harness();
    await extension(h.pi as any);
    await h.emit("session_start", { reason: "startup" });
    await vi.waitFor(() => expect(lastStatus(h)).toBe("Refuseless $50.00"));
    h.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue("other-test-value");
    let release!: (r: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => (release = r))));
    const tool = h.tools.provider_allowance.execute("t1", { targets: [{ provider: "refuseless" }], refresh: true });
    await vi.waitFor(() => expect(lastStatus(h)).toBe("Refuseless credits unavailable")); // before B's read returns
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    release(answer(creditsBody({ available: 7, balance: 7, reserved: 0 })));
    await tool;
    await h.emit("turn_end");
    await vi.waitFor(() => expect(lastStatus(h)).toBe("Refuseless $7.00"));
  } finally {
    vi.useRealTimers();
  }
});
it("a cache-only footer update during a slow read doesn't stop the read from painting", async () => {
  let release!: (r: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => (release = r))));
  const h = harness();
  await extension(h.pi as any);
  await h.emit("session_start", { reason: "startup" });
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  await h.emit("agent_start"); // within the spacing: cache only
  await vi.waitFor(() => expect(lastStatus(h)).toBe("Refuseless credits unavailable"));
  release(answer(creditsBody({ available: 3 })));
  await vi.waitFor(() => expect(lastStatus(h)).toBe("Refuseless $3.00"));
});
it("/refuseless shows only the reading still valid for the key in use, and refresh reconciles the key first", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    // Only the original key has the capped $200 account; any other key gets a different answer.
    let switchAfterFetch = false;
    let switched = false;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: any) => {
      if (switchAfterFetch) switched = true; // the key changes once the command's read is answered
      return answer(init.headers.authorization === "Bearer test-value"
        ? creditsBody({ available: 0.07, balance: 200, reserved: 0, key_limit: 0.07 })
        : creditsBody({ available: 3, balance: 3, reserved: 0 }));
    }));
    const h = harness();
    await extension(h.pi as any);
    await h.emit("session_start", { reason: "startup" });
    await vi.waitFor(() => expect(lastStatus(h)).toBe("Refuseless $0.07 (key cap; account $200.00)"));
    const lookup = h.ctx.modelRegistry.getApiKeyForProvider;
    lookup.mockImplementation(async () => (switched ? "other-test-value" : "test-value"));
    switchAfterFetch = true;
    await vi.advanceTimersByTimeAsync(1000);
    await h.commands.refuseless.handler("", h.ctx);
    const said = JSON.stringify(h.ctx.ui.notify.mock.calls);
    expect(said).not.toContain("$200");
    expect(said).not.toContain("$0.07");
    expect(said).toContain("Refuseless credits unavailable (");
    expect(lastStatus(h)).toBe("Refuseless credits unavailable");
    // A catalog refresh after switching keys also drops the old footer.
    switchAfterFetch = false;
    switched = false;
    await vi.advanceTimersByTimeAsync(1000); // past the read spacing, so the footer reads
    await h.emit("turn_end");
    await vi.waitFor(() => expect(lastStatus(h)).toContain("$0.07"));
    // The key changes right after the command's reconciliation: the login decision uses that
    // reconciled lookup, and the command reconciles again after Pi's catalog refresh.
    let first = true;
    lookup.mockImplementation(async () => (first ? ((first = false), "test-value") : "third-test-value"));
    h.ctx.modelRegistry.refresh = async () => ({ aborted: false, errors: new Map() });
    await h.commands.refuseless.handler("refresh", h.ctx);
    expect(lastStatus(h)).toBe("Refuseless credits unavailable");
    expect(JSON.stringify(h.ctx.ui.notify.mock.calls)).not.toContain("/login");
  } finally {
    vi.useRealTimers();
  }
});
it("a catalog refresh that fails while the session shuts down reports its own error", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => answer(creditsBody())));
  vi.stubEnv("PI_OFFLINE", undefined);
  const h = harness();
  await extension(h.pi as any);
  await h.emit("session_start", { reason: "startup" });
  h.ctx.modelRegistry.refresh = async () => {
    await h.emit("session_shutdown", { reason: "quit" });
    throw new Error("catalog boom");
  };
  await h.commands.refuseless.handler("refresh", h.ctx);
  const notes = JSON.stringify(h.ctx.ui.notify.mock.calls);
  expect(notes).toContain("refresh: failed");
  expect(notes).not.toContain("catalog boom");
});

it("the hold warning uses Refuseless's own token count when the byte estimate would warn or images are present", async () => {
  // Model rates: $1/M input, $2/M output; 512 output tokens hold $0.001024.
  const text = "x".repeat(10_000); // byte estimate ≈ $0.011, a 3,000-token count holds $0.004024
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  const cases = [
    { available: 0.006, payload: { messages: [{ role: "user", content: text }] }, count: 3000, asked: true, warning: undefined },
    { available: 0.003, payload: { messages: [{ role: "user", content: text }] }, count: 3000, asked: true, warning: "own count" },
    { available: 0.006, payload: { messages: [{ role: "user", content: text }] }, count: "fail", asked: true, warning: "estimate" },
    { available: 1, payload: { messages: [{ role: "user", content: "Hello" }] }, count: 3000, asked: false, warning: undefined },
    { available: 0.5, payload: { messages: [{ role: "user", content: [{ type: "text", text: "What is it?" }, image] }] }, count: 600_000, asked: true, warning: "own count" },
  ] as const;
  for (const c of cases) {
    const bodies: any[] = [];
    const h = await counting((_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return c.count === "fail" ? answer({ error: { code: "gateway_down" } }, 503) : answer({ input_tokens: c.count });
    }, { available: c.available, reserved: 0, balance: c.available });
    await vi.waitFor(() => expect(lastStatus(h)).toMatch(/^Refuseless \$/));
    await h.emit("agent_start");
    await h.emit("before_provider_request", { payload: { model: "test", max_tokens: 512, ...c.payload } });
    const warnings = h.ctx.ui.notify.mock.calls.filter((call: any[]) => call[1] === "warning").map((call: any[]) => call[0]);
    expect(bodies.length).toBe(c.asked ? 1 : 0);
    if (c.warning === undefined) expect(warnings).toEqual([]);
    else if (c.warning === "own count") expect(warnings[0]).toContain("Refuseless's own count");
    else expect(warnings[0]).toContain("This is an estimate");
    if (bodies[0]) {
      // Anthropic Messages shape, the image as a base64 block.
      expect(bodies[0].model).toBe("test");
      expect(bodies[0].messages[0].role).toBe("user");
      if (c.payload.messages[0].content !== text)
        expect(bodies[0].messages[0].content[1]).toEqual({ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } });
    }
  }
});

// Review of #22 (gpt-6.3-astra, run 56ddad83).
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function counting(count: (url: string, init: any) => Response | Promise<Response>, over: Record<string, unknown> = {}) {
  // A selected model is no longer price authority. Publish and verify the
  // same rates through Pi's real registry before exercising the hook.
  const account = { key: "test-value" as string | undefined };
  const h = await registryFixture(await scratch(), () => account.key);
  const vendor = h.fetch.getMockImplementation()!;
  h.vendor.answer = () => Response.json({ data: [row("test")] });
  h.fetch.mockImplementation(async (url, init) => {
    if (url.endsWith("/count_tokens")) return count(url, init);
    if (url.endsWith("/credits")) return answer(creditsBody(over));
    return vendor(url, init);
  });
  await h.start();
  h.ctx.model = h.registry.find("refuseless", "test")!;
  await h.command("");
  h.ui.notify.mockClear();
  vi.spyOn(h.registry, "getApiKeyForProvider");
  const tools = Object.fromEntries(h.pi.registerTool.mock.calls.map(([tool]) => [tool.name, tool]));
  return { ...h, account, tools };
}
const small = { model: "test", max_tokens: 512, messages: [{ role: "user", content: "synthetic prompt" }] };

it("a count lookup overtaken by Pi verifying another key cannot send or clear the new binding", async () => {
  const count = vi.fn(() => answer({ input_tokens: 20 }));
  const h = await counting(count);
  const lookup = barrier();
  h.ctx.modelRegistry.getApiKeyForProvider
    .mockResolvedValueOnce(h.account.key) // eligibility
    .mockImplementationOnce(async () => {
      const captured = h.account.key;
      await lookup.wait();
      return captured;
    });
  const hook = h.emit("before_provider_request", { payload: small });
  await lookup.entered;
  try {
    h.account.key = "test-b";
    h.vendor.answer = () => Response.json({ data: [row("new")] });
    await h.registry.refresh({ ...target, allowNetwork: true });
    expect(h.ids()).toEqual(["new"]);
  } finally { lookup.release(); }
  await hook;
  expect(count).not.toHaveBeenCalled();
  expect(h.ids()).toEqual(["new"]);
  expect(h.notes()).not.toContain("may be cut short");
});

it("both the count decision and the warning use verified rates instead of retained selection rates", async () => {
  const count = vi.fn(() => answer({ input_tokens: 20 }));
  const h = await counting(count, { available: 0.01 });
  const selected = h.ctx.model;
  h.ctx.model = { ...selected, cost: { ...selected.cost, output: 10000 } };
  await h.emit("before_provider_request", { payload: small });
  expect(count).not.toHaveBeenCalled();
  expect(h.notes()).not.toContain("may be cut short");
  h.ctx.model = selected;
  h.vendor.answer = () => Response.json({ data: [{ ...row("test"),
    pricing: { ...row("test").pricing, output_per_m: 10000 } }] });
  await h.command();
  await h.emit("before_provider_request", { payload: small });
  expect(count).toHaveBeenCalledTimes(1);
  expect(h.notes()).toContain("Refuseless's own count");
});

it.each(["unknown", "zero"])("does not count images with %s catalog prices", async pricing => {
  const count = vi.fn(() => answer({ input_tokens: 20 }));
  const h = await counting(count);
  h.vendor.answer = () => Response.json({ data: [{ ...row("test"),
    pricing: pricing === "zero" ? { input_per_m: 0, cached_input_per_m: 0, output_per_m: 0 } : undefined }] });
  await h.command();
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  await h.emit("before_provider_request", { payload: { ...small, messages: [{ role: "user", content: [image] }] } });
  expect(count).not.toHaveBeenCalled();
  expect(h.notes()).not.toContain("may be cut short");
});

it("a scope mismatch at the count lookup sends no prompt and gives no hold warning while rebinding", async () => {
  const count = vi.fn(() => answer({ input_tokens: 20 }));
  const h = await counting(count);
  const pending = barrier();
  const refresh = h.registry.refresh.bind(h.registry);
  const calls = vi.spyOn(h.registry, "refresh").mockImplementationOnce(async options => {
    await pending.wait();
    return refresh(options);
  });
  h.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValueOnce(h.account.key)
    .mockImplementationOnce(async () => (h.account.key = "test-b"));
  try {
    await h.emit("before_provider_request", { payload: small });
    await pending.entered;
    expect(h.ids()).toEqual([]);
    expect(count).not.toHaveBeenCalled();
    expect(h.notes()).not.toContain("may be cut short");
  } finally {
    pending.release();
    await h.command("");
  }
  expect(calls).toHaveBeenCalledTimes(1);
});

it("a count request with an untranslatable payload still warns from the byte estimate", async () => {
  const count = vi.fn(() => answer({ input_tokens: 20 }));
  const h = await counting(count);
  const remote = { type: "image_url", image_url: { url: "https://example.invalid/a.png" } };
  await h.emit("before_provider_request", { payload: { ...small, messages: [{ role: "user", content: [remote] }] } });
  expect(count).not.toHaveBeenCalled();
  expect(h.notes()).toContain("This is an estimate");
});

it("the count is never sent with a key replaced while its lookup was pending", async () => {
  const sent: string[] = [];
  const h = await counting((_u, init) => { sent.push(init.headers.authorization); return answer({ input_tokens: 20 }); });
  const lookup = h.ctx.modelRegistry.getApiKeyForProvider;
  let resolveLookup!: (key: string) => void;
  lookup.mockResolvedValueOnce("test-value").mockReturnValueOnce(new Promise((r) => { resolveLookup = r; })).mockResolvedValue(undefined);
  const hook = h.emit("before_provider_request", { payload: small });
  await flush();
  h.account.key = undefined;
  await h.tools.provider_allowance.execute("x", { targets: [{ provider: "refuseless" }] }); // observes the logout
  await flush();
  expect(lastStatus(h)).toBeUndefined();
  resolveLookup("test-value");
  await hook;
  expect(sent).toEqual([]);
});

it("Pi's replayed structured reasoning is counted, never silently dropped", async () => {
  const { convertMessages } = (await import("../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js")) as any;
  const text = "SYNTHETIC ".repeat(1000);
  const messages = convertMessages(model, { messages: [
    { role: "user", content: "question" },
    { role: "assistant", provider: model.provider, model: model.id, api: model.api, stopReason: "stop",
      content: [{ type: "thinking", thinking: text, thinkingSignature: JSON.stringify([{ type: "reasoning.text", text }]) }, { type: "text", text: "ok" }] },
    { role: "user", content: "again" },
  ] }, model.compat ?? {});
  expect(messages[1].reasoning_details[0].text).toBe(text); // Pi's structured replay
  expect(messages[1].reasoning_content).toBeUndefined();
  const bodies: string[] = [];
  const h = await counting((_u, init) => { bodies.push(init.body); return answer({ input_tokens: 20 }); }, { available: 0.002 });
  await h.emit("before_provider_request", { payload: { ...small, messages } });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain("SYNTHETIC SYNTHETIC");
});

it("a cancelled turn gets neither a count nor a warning, even while the key lookup is pending", async () => {
  const sent: unknown[] = [];
  const h = await counting((_u, init) => { sent.push(init); return answer({ input_tokens: 20 }); });
  const turn = new AbortController();
  h.ctx.signal = turn.signal;
  h.ctx.modelRegistry.getApiKeyForProvider.mockReturnValueOnce(new Promise(() => {}));
  const hook = h.emit("before_provider_request", { payload: small });
  await flush();
  turn.abort();
  await hook; // returns although the lookup never settles
  expect(sent).toEqual([]);
  expect(h.ctx.ui.notify.mock.calls.filter((c: any[]) => c[1] === "warning")).toEqual([]);
});

it("a cancelled request never warns later, even after Pi's live signal has moved on to the next turn", async () => {
  // Review of #22 round 2 (gpt-6.3-astra, run 41a03aa6).
  const h = await counting(() => answer({ input_tokens: 20 }));
  const turn = new AbortController();
  let live: AbortSignal = turn.signal;
  Object.defineProperty(h.ctx, "signal", { get: () => live, configurable: true });
  const lookup = h.ctx.modelRegistry.getApiKeyForProvider;
  let release!: (key: string) => void;
  lookup.mockResolvedValueOnce("test-value").mockResolvedValueOnce("test-value").mockReturnValueOnce(new Promise((r) => { release = r; }));
  const hook = h.emit("before_provider_request", { payload: { ...small, messages: [{ role: "user", content: "x".repeat(10_000) }] } });
  await flush();
  turn.abort();
  await hook;
  live = new AbortController().signal; // the next turn
  await h.emit("agent_start");
  release("test-value");
  await flush();
  await flush();
  expect(h.ctx.ui.notify.mock.calls.filter((c: any[]) => c[1] === "warning")).toEqual([]);
});
