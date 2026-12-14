import { it, expect, vi, beforeEach, afterEach } from "vitest";
import extension from "../src/index.ts";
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
  let level = "high";
  const pi = {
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
    async emit(event: string, value: any = {}) {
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
it("command renders all balance fields, footer switches away, preflight warns without replacing/blocking payload", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            available: 0,
            balance: 1,
            reserved: 1,
            key_limit: null,
            key_spent: 2,
          }),
          { headers: { "content-type": "application/json" } },
        ),
      ),
  );
  const h = harness();
  await extension(h.pi as any);
  await h.emit("session_start", { reason: "startup" });
  expect(h.ctx.ui.setStatus).toHaveBeenCalledWith(
    "refuseless",
    "Refuseless $0.00",
  );
  await h.commands.refuseless.handler("", h.ctx);
  expect(
    h.ctx.ui.notify.mock.calls.some((c: any) => c[0].includes("key_spent: 2")),
  ).toBe(true);
  const payload = {
    messages: [{ role: "user", content: "Hello" }],
    max_tokens: 512,
  };
  await h.emit("before_provider_request", { payload });
  expect(
    h.ctx.ui.notify.mock.calls.some(
      (c: any) => c[1] === "warning" && c[0].includes("may be cut short"),
    ),
  ).toBe(true);
  expect(payload.max_tokens).toBe(512);
  h.ctx.model = { ...model, provider: "other" };
  await h.emit("model_select", { model: h.ctx.model, source: "set" });
  expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith("refuseless", undefined);
});
it("logout clears footer and known balance before the next request", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            available: 0,
            balance: 0,
            reserved: 0,
            key_limit: null,
            key_spent: 2,
          }),
        ),
      ),
  );
  const h = harness();
  await extension(h.pi as any);
  await h.emit("session_start", { reason: "startup" });
  h.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue(undefined);
  await h.emit("turn_end");
  expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith("refuseless", undefined);
  h.ctx.ui.notify.mockClear();
  await h.emit("before_provider_request", {
    payload: { messages: [], max_tokens: 512 },
  });
  expect(h.ctx.ui.notify).not.toHaveBeenCalled();
});
it("overlapping /refuseless refresh commands each report their own result", async () => {
  const { createModels } = await import("@earendil-works/pi-ai");
  const { catalogScope } = await import("../src/provider.ts");
  const h = harness();
  await extension(h.pi as any);
  vi.stubEnv("PI_OFFLINE", undefined);
  const provider = h.pi.registerProvider.mock.calls[0][0];
  const row = (id: string) => ({ id, abliterated: false, vision: false, context_length: 1024 });
  let stored: any = { models: catalogModels([row("old")]), checkedAt: 1, etag: catalogScope("test-value") };
  const models = createModels({
    credentials: { read: async () => ({ type: "api_key", key: "test-value" }), list: async () => [], modify: vi.fn(), delete: vi.fn() },
    modelsStore: { read: async () => structuredClone(stored), write: async (_: string, v: any) => { stored = structuredClone(v); }, delete: vi.fn() },
  });
  models.setProvider(provider);
  h.ctx.modelRegistry.refresh = (o: any) => models.refresh(o);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const answers = [[] as any[], [row("new")]];
  vi.stubGlobal("fetch", vi.fn(async () => {
    const data = answers.shift();
    if (data?.length === 0) await held;
    return new Response(JSON.stringify({ data }), { status: 200 });
  }));
  const first = h.commands.refuseless.handler("refresh", h.ctx);
  const second = h.commands.refuseless.handler("refresh", h.ctx);
  release();
  await Promise.all([first, second]);
  const notes = h.ctx.ui.notify.mock.calls.map(([m]: [string]) => m);
  expect(notes[0]).toContain("Removed (no longer offered to this key): old");
  expect(notes[1]).toContain("Added: new");
  expect(notes[1]).not.toContain("Removed");
});
it("reports an applied retirement even when Pi fails a later step, without quoting file contents", async () => {
  const { createModels } = await import("@earendil-works/pi-ai");
  const { catalogScope } = await import("../src/provider.ts");
  const h = harness();
  await extension(h.pi as any);
  vi.stubEnv("PI_OFFLINE", undefined);
  const row = (id: string) => ({ id, abliterated: false, vision: false, context_length: 1024 });
  let stored: any = { models: catalogModels([row("old")]), checkedAt: 1, etag: catalogScope("test-value") };
  const models = createModels({
    credentials: { read: async () => ({ type: "api_key", key: "test-value" }), list: async () => [], modify: vi.fn(), delete: vi.fn() },
    modelsStore: { read: async () => structuredClone(stored), write: async (_: string, v: any) => { stored = structuredClone(v); }, delete: vi.fn() },
  });
  models.setProvider(h.pi.registerProvider.mock.calls[0][0]);
  // Pi 1.10 adds availability-check errors to the result after publication.
  h.ctx.modelRegistry.refresh = async (o: any) => ({
    ...(await models.refresh(o)),
    errors: new Map([["refuseless", new SyntaxError('Unexpected token in JSON: "placeholder-secret"')]]),
  });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })));
  await h.commands.refuseless.handler("refresh", h.ctx);
  const [message, kind] = h.ctx.ui.notify.mock.calls[0];
  expect(message).toContain("Removed (no longer offered to this key): old");
  expect(message).not.toContain("placeholder-secret");
  expect(kind).toBe("warning");
  expect(stored.models).toEqual([]);
});
