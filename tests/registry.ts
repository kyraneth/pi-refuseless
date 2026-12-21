import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createEventBus, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";
import { onTestFinished, vi } from "vitest";
import extension from "../src/index.ts";
import { BASE_URL } from "../src/api.ts";

export const row = (id: string) => ({
  id, abliterated: false, vision: false, context_length: 4096, max_output_tokens: 1024,
  reasoning_efforts: ["off", "medium", "minimal", "xhigh", "new_vendor_level"], reasoning_default: "medium",
  pricing: { input_per_m: 1, cached_input_per_m: 0, output_per_m: 2 },
});
export const message = { role: "user" as const, content: "Hi", timestamp: 0 };
export const ok = () => new Response('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
  headers: { "content-type": "text/event-stream" },
});
export function barrier() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  return { entered, release, wait() { enter(); return held; } };
}

export const target = { providers: ["refuseless"] };
export async function scratch() {
  // Core requires a private ancestor chain. A host TMPDIR may be group-writable.
  const dir = await mkdtemp(join(process.platform === "darwin" ? "/private/tmp" : "/tmp", "refuseless-registry-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  vi.stubEnv("XDG_DATA_HOME", dir);
  vi.stubEnv("PI_OFFLINE", undefined);
  vi.stubEnv("REFUSELESS_API_KEY", undefined);
  return dir;
}

export async function createRegistry(dir: string, key: () => string | undefined) {
  const modelsPath = join(dir, "models.json");
  const runtime = await ModelRuntime.create({
    modelsPath, refreshOnCreate: false,
    credentials: {
      read: async id => id === "refuseless" && key() ? { type: "api_key", key: key()! } : undefined,
      list: async () => [], modify: vi.fn(), delete: vi.fn(),
    },
  });
  // Pi starts an unawaited offline refresh of every provider when one is registered, and a later
  // refresh supersedes an earlier one without reporting it (result.aborted stays false). Track
  // Pi's refreshes so the fixture can let them settle before its own; otherwise, under load, the
  // fixture's restore can be the superseded one and the warm list lands a moment later
  // (flaked ~1 in 20 full runs, 2026-12-20).
  const pending = new Set<Promise<unknown>>();
  const refresh = runtime.refresh.bind(runtime);
  runtime.refresh = (options) => {
    const run = refresh(options);
    pending.add(run);
    void run.finally(() => pending.delete(run)).catch(() => {});
    return run;
  };
  const registry = new ModelRegistry(runtime);
  return Object.assign(registry, {
    async settle() { while (pending.size) await Promise.allSettled([...pending]); },
  });
}

/** Pi 1.10's actual credential, composer, refresh, models.json and disk publication paths. */
export async function registryFixture(dir: string, key: () => string | undefined) {
  const modelsPath = join(dir, "models.json");
  const store = join(dir, "models-store.json");
  const registry = await createRegistry(dir, key);
  // A refused send can finish before its follow-up refresh. Close the session
  // and let the last registry write settle before scratch removes the store.
  const refresh = registry.refresh.bind(registry);
  let lastRefresh: ReturnType<typeof refresh> | undefined;
  registry.refresh = options => lastRefresh = refresh(options);
  const handlers: Record<string, Function[]> = {};
  const commands: Record<string, any> = {};
  const journal: any[] = [];
  const ui = { notify: vi.fn(), setStatus: vi.fn(), confirm: vi.fn().mockResolvedValue(true) };
  const ctx: any = {
    modelRegistry: registry, ui, hasUI: true, cwd: dir, scopedModels: [], isProjectTrusted: () => false,
    sessionManager: { getBranch: () => journal, getLeafId: () => null, getSessionId: () => "test", getSessionFile: () => undefined },
  };
  const pi = {
    events: createEventBus(),
    registerTool: vi.fn(), getSettings: () => ({}), getThinkingLevel: () => "off", setThinkingLevel: vi.fn(),
    registerProvider: vi.fn((provider: Provider) => registry.registerProvider(provider)),
    registerCommand: (name: string, c: any) => { commands[name] = c; },
    on: (event: string, fn: Function) => { (handlers[event] ??= []).push(fn); },
    appendEntry: (customType: string, data: unknown) => journal.push({ type: "custom", id: `e${journal.length}`, customType, data }),
  };
  const vendor = { answer: () => Response.json({ data: [row("old")] }) };
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url === `${BASE_URL}/credits`) return Response.json({ balance: 2, reserved: 0, available: 2, key_limit: null, key_spent: 0 });
    if (url === `${BASE_URL}/models`) return vendor.answer();
    throw new Error("Unexpected request");
  });
  vi.stubGlobal("fetch", fetch);
  await extension(pi as any);
  const provider = pi.registerProvider.mock.calls[0][0];
  await registry.settle();
  await registry.refresh({ ...target, allowNetwork: false });
  const emit = async (event: string, value: any = {}, context = ctx) => {
    for (const fn of handlers[event] ?? []) await fn(value, context);
  };
  onTestFinished(async () => {
    await emit("session_shutdown");
    await lastRefresh;
  });
  return {
    pi, ctx, ui, emit, registry, provider, fetch, vendor, journal,
    start: () => emit("session_start", { reason: "startup" }),
    ids: () => provider.getModels().map(m => m.id),
    notes: () => ui.notify.mock.calls.map(call => call[0]).join("\n"),
    command: (args = "refresh") => commands.refuseless.handler(args, ctx),
    stored: async () => JSON.parse(await readFile(store, "utf8")).refuseless,
    overlay: (config: object) => writeFile(modelsPath, JSON.stringify({ providers: { refuseless: config } })),
  };
}
