import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  calculateCost,
  clampThinkingLevel,
  getSupportedThinkingLevels,
  createModels,
} from "@earendil-works/pi-ai";
import { catalogModels, displayName, type Entry } from "../src/catalog.ts";
import { apiKeyAuth, catalogScope, refuselessProvider, type CatalogChange } from "../src/provider.ts";
import { changeText } from "../src/index.ts";
import { CreditsReader, creditsText, estimateHold } from "../src/credits.ts";
import { getJson } from "../src/api.ts";
const entry: Entry = {
  id: "deepseek-v4.1-flash-abliterated",
  abliterated: true,
  vision: true,
  context_length: 1048576,
  reasoning_efforts: ["off", "low", "high", "max"],
  reasoning_default: "low",
  pricing: {
    currency: "USD",
    input_per_m: 0.12,
    cached_input_per_m: 0.025,
    output_per_m: 0.45,
    long_context: {
      threshold: 200000,
      input_per_m: 0.24,
      cached_input_per_m: 0.05,
      output_per_m: 0.9,
    },
  },
};
const credits = {
  available: 2,
  balance: 3,
  reserved: 1,
  key_limit: null,
  key_spent: 0.1,
};
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
beforeEach(() => {
  vi.stubEnv("PI_CODING_AGENT_DIR", "/tmp/pi-refuseless-test-agent");
  vi.stubEnv("REFUSELESS_API_KEY", "");
  vi.stubEnv("PI_OFFLINE", "");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
describe("catalog", () => {
  it("maps modalities, names, pricing and documented limits", () => {
    const m = catalogModels([entry])[0];
    expect(m.input).toEqual(["text", "image"]);
    expect(m.name).toBe("DeepSeek v4.1 Flash (refusal-removed weights)");
    expect(m.cost.cacheRead).toBe(0.025);
    expect(m.maxTokensSource).toContain("Documented fallback");
    expect(m.maxTokens).toBe(131072);
  });
  it("uses the catalog's max_output_tokens, falling back only when it is absent", () => {
    const [big, small, absent] = catalogModels([
      { ...entry, id: "big", max_output_tokens: 512000 },
      { ...entry, id: "small", max_output_tokens: 66560 },
      { ...entry, id: "absent" },
    ]);
    expect([big.maxTokens, small.maxTokens, absent.maxTokens]).toEqual([512000, 66560, 131072]);
    expect(big.maxTokensSource).toBe("Catalog max_output_tokens");
    expect(absent.maxTokensSource).toContain("Documented fallback");
  });
  it.each([-1, 0, null, "32768", 7.5])("treats max_output_tokens %j as an unreadable row, not an omission", (value) => {
    expect(catalogModels([{ ...entry, max_output_tokens: value as any }])).toEqual([]);
  });
  it("uses flag rather than id for refusal-removal indication", () => {
    expect(displayName("glm-5.3-abliterated", false)).toBe("GLM 5.3");
    expect(displayName("ordinary", true)).toContain("refusal-removed");
  });
  it("uses null+native clamping: clean cycle, no duplicate levels", () => {
    const m = catalogModels([entry])[0];
    expect(getSupportedThinkingLevels(m)).toEqual([
      "off",
      "low",
      "high",
      "max",
    ]);
    expect(
      ["minimal", "medium", "xhigh"].map((l) =>
        clampThinkingLevel(m, l as any),
      ),
    ).toEqual(["low", "high", "max"]);
    expect(m.thinkingLevelMap?.off).toBe("off");
  });
  it("never offers off on a model that rejects it", () => {
    const m = catalogModels([
      { ...entry, reasoning_efforts: ["low", "high", "max"] },
    ])[0];
    expect(getSupportedThinkingLevels(m)).toEqual(["low", "high", "max"]);
    expect(clampThinkingLevel(m, "off")).toBe("low");
  });
  it("maps missing price to zeros and skips incomplete/malformed entries without hiding valid models", () => {
    expect(
      catalogModels([{ ...entry, pricing: undefined, vision: false }])[0].cost,
    ).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(
      catalogModels([{ ...entry, context_length: undefined }, entry]),
    ).toHaveLength(1);
    expect(
      catalogModels([
        { ...entry, pricing: { ...entry.pricing!, input_per_m: NaN } },
        entry,
      ]),
    ).toHaveLength(1);
    expect(
      catalogModels([{ ...entry, reasoning_efforts: "low" as any }, entry]),
    ).toHaveLength(1);
  });
  it("native calculateCost tiers charge the whole request only strictly above threshold, cached input included", () => {
    const m = catalogModels([entry])[0];
    for (const total of [200000, 200001]) {
      const usage = {
        input: total - 100,
        cacheRead: 100,
        cacheWrite: 0,
        output: 10,
        totalTokens: total + 10,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
      const cost = calculateCost(m, usage);
      const factor = total > 200000 ? 2 : 1;
      expect(cost.total).toBeCloseTo(
        (((total - 100) * 0.12 + 100 * 0.025 + 10 * 0.45) * factor) / 1e6,
        12,
      );
    }
  });
});
describe("native auth", () => {
  it("prompts secret, trims and validates for free before returning a credential", async () => {
    const fetch = vi.fn().mockResolvedValue(response(credits));
    vi.stubGlobal("fetch", fetch);
    const prompt = vi.fn().mockResolvedValue("  test-value  ");
    const c = await apiKeyAuth.login!({
      prompt,
      notify: vi.fn(),
      signal: new AbortController().signal,
    });
    expect(c.key).toBe("test-value");
    expect(prompt.mock.calls[0][0].type).toBe("secret");
    expect(fetch.mock.calls[0][0]).toMatch(/\/credits$/);
  });
  it("rejects blank before network and 401 before returning a credential", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        response(
          {
            error: {
              code: "invalid_key",
              message: "do not echo arbitrary body",
            },
          },
          401,
        ),
      );
    vi.stubGlobal("fetch", fetch);
    const i = {
      prompt: vi.fn().mockResolvedValue(" "),
      notify: vi.fn(),
      signal: new AbortController().signal,
    };
    await expect(apiKeyAuth.login!(i)).rejects.toThrow("empty");
    expect(fetch).not.toHaveBeenCalled();
    i.prompt.mockResolvedValue("invalid-test-value");
    await expect(apiKeyAuth.login!(i)).rejects.toThrow("401 invalid_key");
  });
  it("stored key wins over env fallback", async () => {
    const ctx = {
      env: vi.fn().mockResolvedValue("env-value"),
      fileExists: vi.fn(),
    };
    const r = await apiKeyAuth.resolve({
      ctx,
      credential: { type: "api_key", key: "stored-value" },
      signal: new AbortController().signal,
    });
    expect(r?.auth.apiKey).toBe("stored-value");
    expect(ctx.env).not.toHaveBeenCalled();
  });
  it("native login failure does not persist; logout deletes credential", async () => {
    let stored: any;
    const models = createModels({
      credentials: {
        read: async () => stored,
        list: async () => [],
        delete: async () => {
          stored = undefined;
        },
        modify: async (_id, fn) => (stored = await fn(stored)),
      },
    });
    models.setProvider(await refuselessProvider());
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(credits)));
    await models.login("refuseless", "api_key", {
      prompt: async () => "test-value",
      notify() {},
    });
    expect(stored.type).toBe("api_key");
    await models.logout("refuseless");
    expect(stored).toBeUndefined();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(response({ error: { code: "invalid_key" } }, 401)),
    );
    await expect(
      models.login("refuseless", "api_key", {
        prompt: async () => "invalid",
        notify() {},
      }),
    ).rejects.toThrow("401");
    expect(stored).toBeUndefined();
  });
});
describe("credits and request advice", () => {
  it("coalesces reads and respects API 60/minute even after failures", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValue(response(credits));
    vi.stubGlobal("fetch", fetch);
    const r = new CreditsReader();
    await Promise.all([r.read("test-value"), r.read("test-value")]);
    expect(fetch).toHaveBeenCalledTimes(1);
    await r.read("test-value");
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1001);
    fetch.mockResolvedValueOnce(
      response({ error: { code: "rate_limit_exceeded" } }, 429),
    );
    await expect(r.read("test-value")).rejects.toThrow("429");
    await r.read("test-value");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("includes balance fields, prices and nonblocking estimated hold", () => {
    const m = catalogModels([entry])[0];
    expect(creditsText(credits, m)).toMatch(/key_limit: unlimited/);
    expect(creditsText(credits, m)).toContain("cached input 0.025");
    expect(
      estimateHold(
        { messages: [{ role: "user", content: "Hi" }], max_tokens: 100 },
        m,
      ),
    ).toBeGreaterThan((100 * 0.45) / 1e6);
  });
  it("adds 402 guidance without reflecting auth response bodies", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          response(
            {
              error: {
                code: "insufficient_credits",
                message: "sensitive body",
              },
            },
            402,
          ),
        ),
    );
    await expect(getJson("/credits", "test-value")).rejects.toThrow(
      "/refuseless",
    );
  });
});
const keyA = "test-key-a";
const keyB = "test-key-b";
const bOnly = { ...entry, id: "b-only" };
const scoped = (key: string, entries: Entry[], checkedAt = 1) => ({
  models: catalogModels(entries), checkedAt, etag: catalogScope(key),
});
const ids = (p: { getModels(): readonly { id: string }[] }) => p.getModels().map(({ id }) => id);

/** Pi's real Models runtime over an in-memory store and a switchable stored key. */
async function runtime(initial: { key?: string; stored?: any } = {}) {
  const changes: CatalogChange[] = [];
  const provider = await refuselessProvider((c) => changes.push(c));
  const state = { key: initial.key, stored: initial.stored as any };
  const write = vi.fn(async (_id: string, value: any) => { state.stored = structuredClone(value); });
  const models = createModels({
    credentials: {
      read: async () => (state.key ? { type: "api_key", key: state.key } : undefined),
      list: async () => [], modify: vi.fn(), delete: vi.fn(),
    },
    modelsStore: { read: async () => structuredClone(state.stored), write, delete: vi.fn() },
  });
  models.setProvider(provider);
  return { provider, models, state, write, changes };
}

describe("catalog bound to the API key", () => {
  it("seeds startup only from this key's stored catalog, never another key's or an untagged one", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "refuseless-provider-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    const stored = scoped(keyA, [entry]);
    await writeFile(join(agentDir, "models-store.json"), JSON.stringify({ refuseless: stored }));
    const fetch = vi.fn().mockResolvedValue(response({ data: [{ ...entry, id: "unrelated" }] }));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("PI_OFFLINE", "1");
    vi.stubEnv("REFUSELESS_API_KEY", keyA);
    expect((await refuselessProvider()).getModels()).toEqual(stored.models);
    vi.stubEnv("REFUSELESS_API_KEY", keyB);
    expect((await refuselessProvider()).getModels()).toEqual([]);
    await writeFile(join(agentDir, "models-store.json"), JSON.stringify({ refuseless: { ...stored, etag: undefined } }));
    vi.stubEnv("REFUSELESS_API_KEY", keyA);
    expect((await refuselessProvider()).getModels()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("stores only a one-way digest of the key", () => {
    expect(catalogScope(keyA)).toMatch(/^refuseless-key:v1:[0-9a-f]{64}$/);
    expect(catalogScope(keyA)).not.toContain(keyA);
    expect(catalogScope(keyA)).not.toBe(catalogScope(keyB));
    expect(catalogScope(keyA, "https://other.example/v1")).not.toBe(catalogScope(keyA));
  });

  it("switching A→B with disjoint models hides A at once and accepts B's list without force", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [entry] })));
    const { provider, models, state, changes } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    await models.refresh({ allowNetwork: false });
    expect(ids(provider)).toEqual([entry.id]);
    // What Pi does on /login: cache-only refresh with the new credential, then a network refresh.
    state.key = keyB;
    await models.refresh({ allowNetwork: false });
    expect(ids(provider)).toEqual([]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [bOnly] })));
    expect((await models.refresh()).errors.size).toBe(0);
    expect(ids(provider)).toEqual([bOnly.id]);
    expect(state.stored.etag).toBe(catalogScope(keyB));
    expect(changes).toEqual([]);
    // Back to A: A's stored list is gone from the store (Pi keeps one entry), and B's is not shown.
    state.key = keyA;
    await models.refresh({ allowNetwork: false });
    expect(ids(provider)).toEqual([]);
  });

  it("B offline or failing never shows A's catalog", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const { provider, models, state, write } = await runtime({ key: keyB, stored: scoped(keyA, [entry]) });
    expect((await models.refresh()).errors.get("refuseless")?.message).toBe("offline");
    expect(ids(provider)).toEqual([]);
    expect(write).not.toHaveBeenCalled();
    expect(state.stored.etag).toBe(catalogScope(keyA));
  });

  it("no key shows no catalog", async () => {
    const { provider, models } = await runtime({ stored: scoped(keyA, [entry]) });
    await models.refresh({ allowNetwork: false });
    expect(ids(provider)).toEqual([]);
  });

  it("keeps the same key's last good catalog through an outage, then publishes an expansion", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", fetch);
    const { provider, models, write } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    expect((await models.refresh()).errors.get("refuseless")?.message).toBe("offline");
    expect(ids(provider)).toEqual([entry.id]);
    expect(write).not.toHaveBeenCalled();
    const added = { ...entry, id: "new-model" };
    fetch.mockResolvedValue(response({ data: [entry, added] }));
    expect((await models.refresh()).errors.size).toBe(0);
    expect(provider.getModels()).toEqual(catalogModels([entry, added]));
    expect(write).toHaveBeenCalledExactlyOnceWith("refuseless", {
      models: catalogModels([entry, added]), checkedAt: expect.any(Number), etag: catalogScope(keyA),
    }, expect.anything());
  });
});

describe("catalog persistence/startup", () => {
  it("does not rewrite an unchanged warm startup catalog", async () => {
    vi.stubEnv("REFUSELESS_API_KEY", keyA);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [entry] })));
    const provider = await refuselessProvider();
    const stored = scoped(keyA, [entry]);
    const publish = vi.fn<Parameters<NonNullable<typeof provider.refreshModels>>[0]["publish"]>(async (pub) => {
      pub.update?.();
      return true;
    });
    await provider.refreshModels!({ stored, allowNetwork: false, signal: new AbortController().signal, publish });
    expect(provider.getModels()).toEqual(stored.models);
    expect(publish.mock.calls.every(([pub]) => !pub.persist)).toBe(true);
  });

  it("primes first env startup, publishes this key's catalog, and restores offline without fetch", async () => {
    vi.stubEnv("REFUSELESS_API_KEY", keyA);
    const fetch = vi.fn().mockResolvedValue(response({ data: [entry] }));
    vi.stubGlobal("fetch", fetch);
    const first = await runtime();
    expect((await first.models.refresh({ allowNetwork: false })).errors.size).toBe(0);
    expect(ids(first.provider)).toEqual([entry.id]);
    expect(first.state.stored).toEqual(scoped(keyA, [entry], expect.any(Number)));
    vi.stubEnv("PI_OFFLINE", "1");
    const offline = await runtime({ stored: first.state.stored });
    await offline.models.refresh({ allowNetwork: false });
    expect(offline.provider.getModels()[0].input).toContain("image");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("discards a startup prime fetched with a different key than Pi resolves", async () => {
    vi.stubEnv("REFUSELESS_API_KEY", keyA);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [entry] })));
    const { provider, models, write } = await runtime({ key: keyB });
    await models.refresh({ allowNetwork: false });
    expect(ids(provider)).toEqual([]);
    expect(write).not.toHaveBeenCalled();
  });

  it("publishes the primed catalog when the native store denies writes", async () => {
    vi.stubEnv("REFUSELESS_API_KEY", keyA);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [entry] })));
    const provider = await refuselessProvider();
    const write = vi.fn().mockRejectedValue(
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    );
    const models = createModels({
      modelsStore: { read: async () => scoped(keyA, []), write, delete: vi.fn() },
    });
    models.setProvider(provider);
    const result = await models.refresh({ allowNetwork: false });
    expect(write).toHaveBeenCalledTimes(1);
    expect(result.errors.size).toBe(0);
    expect(ids(provider)).toEqual([entry.id]);
  });
});

describe("retirement follows the vendor's own answer", () => {
  const added = { ...entry, id: "new-model" };
  const fallbackRow = (e: Entry) => { const { vision: _v, pricing: _p, ...rest } = e; return rest as Entry; };

  it.each([
    ["empty", [], [entry.id]],
    ["partial", [added], [entry.id, added.id]],
    ["unreadable row alongside known", [entry, { id: "bad" }], [entry.id]],
    ["fallback list", [fallbackRow(added)], [entry.id, added.id]],
  ])("a background %s answer never shrinks the same key's catalog", async (_case, data, expected) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data })));
    const { provider, models, state, changes } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    expect((await models.refresh()).errors.size).toBe(0);
    expect(ids(provider)).toEqual(expected);
    expect(state.stored.models.map(({ id }: any) => id)).toEqual(expected);
    expect(changes).toEqual([]);
  });

  it("rejects duplicate IDs without persisting", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [entry, entry] })));
    const { provider, models, write } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    expect((await models.refresh()).errors.get("refuseless")?.message).toMatch(/duplicate/);
    expect(ids(provider)).toEqual([entry.id]);
    expect(write).not.toHaveBeenCalled();
  });

  it("a forced live answer replaces the list exactly and names what was removed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [added] })));
    const { provider, models, state, changes } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    expect((await models.refresh({ force: true })).errors.size).toBe(0);
    expect(provider.getModels()).toEqual(catalogModels([added]));
    expect(state.stored.etag).toBe(catalogScope(keyA));
    expect(changes).toEqual([{ removed: [entry.id], added: [added.id], unreadable: [], unidentified: 0, fallback: false, count: 1 }]);
    expect(changeText(changes[0])).toContain(`Removed (no longer offered to this key): ${entry.id}`);
  });

  it("a forced live empty catalog retires the last model", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [] })));
    const { provider, models, state, changes } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    expect((await models.refresh({ force: true })).errors.size).toBe(0);
    expect(ids(provider)).toEqual([]);
    expect(state.stored.models).toEqual([]);
    expect(changes[0].removed).toEqual([entry.id]);
    // The retirement survives restart for this key.
    const next = await runtime({ key: keyA, stored: state.stored });
    await next.models.refresh({ allowNetwork: false });
    expect(ids(next.provider)).toEqual([]);
  });

  it("a forced fallback answer removes nothing and keeps known details", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [fallbackRow(entry), fallbackRow(added)] })));
    const { provider, models, changes } = await runtime({ key: keyA, stored: scoped(keyA, [entry, bOnly]) });
    expect((await models.refresh({ force: true })).errors.size).toBe(0);
    expect(ids(provider)).toEqual([entry.id, bOnly.id, added.id]);
    expect(provider.getModels()[0]).toEqual(catalogModels([entry])[0]);
    expect(changes[0]).toMatchObject({ removed: [], fallback: true });
    expect(changeText(changes[0])).toContain("fallback list");
  });

  it("a forced answer with an unreadable listed row keeps that model's last known row", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [{ ...entry, context_length: "big" }] })));
    const { provider, models, changes } = await runtime({ key: keyA, stored: scoped(keyA, [entry, bOnly]) });
    expect((await models.refresh({ force: true })).errors.size).toBe(0);
    expect(provider.getModels()).toEqual(catalogModels([entry]));
    expect(changes[0]).toMatchObject({ removed: [bOnly.id], unreadable: [entry.id] });
  });

  it.each([
    ["transport error", () => Promise.reject(new Error("offline"))],
    ["503 with a valid-looking smaller list", () => Promise.resolve(response({ data: [added] }, 503))],
    ["missing data array", () => Promise.resolve(response({ object: "list" }))],
  ] as const)("a forced %s keeps the last good catalog", async (_case, fetch) => {
    vi.stubGlobal("fetch", vi.fn(fetch));
    const { provider, models, write, changes } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    expect((await models.refresh({ force: true })).errors.has("refuseless")).toBe(true);
    expect(ids(provider)).toEqual([entry.id]);
    expect(write).not.toHaveBeenCalled();
    expect(changes).toEqual([]);
  });

  it("a forced replacement that cannot be persisted changes nothing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [added] })));
    const { provider, models, write } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    write.mockRejectedValue(Object.assign(new Error("read-only store"), { code: "EROFS" }));
    expect((await models.refresh({ force: true })).errors.get("refuseless")?.message).toBe("read-only store");
    expect(ids(provider)).toEqual([entry.id]);
  });

  it("keeps a model that newly offers Pi-compatible levels and ignores unknown ones", async () => {
    const m = catalogModels([{ ...entry, reasoning_efforts: ["off", "low", "medium", "high", "max", "ultra"] }])[0];
    expect(getSupportedThinkingLevels(m)).toEqual(["off", "low", "medium", "high", "max"]);
    expect(clampThinkingLevel(m, "xhigh")).toBe("max");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [{ ...entry, reasoning_efforts: ["low", "xhigh", "ultra"] }] })));
    const { provider, models } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    expect((await models.refresh({ force: true })).errors.size).toBe(0);
    expect(getSupportedThinkingLevels(provider.getModels()[0])).toEqual(["low", "xhigh"]);
  });
});

describe("review findings", () => {
  it("hides another key's catalog from availability even before or without a refresh", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [entry] })));
    const { models, state } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    await models.refresh({ allowNetwork: false });
    expect((await models.getAvailable("refuseless")).map(({ id }) => id)).toEqual([entry.id]);
    state.key = keyB; // e.g. auth.json edited outside Pi, or a runtime --api-key
    expect(await models.getAvailable("refuseless")).toEqual([]);
  });

  it("fails closed when the store cannot be read during a credential change", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const { models, state } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    await models.refresh({ allowNetwork: false });
    state.key = keyB;
    state.stored = undefined;
    const broken = createModels({
      credentials: { read: async () => ({ type: "api_key", key: keyB }), list: async () => [], modify: vi.fn(), delete: vi.fn() },
      modelsStore: { read: async () => { throw new SyntaxError("Unexpected token"); }, write: vi.fn(), delete: vi.fn() },
    });
    const provider = (models as any).getProvider("refuseless");
    broken.setProvider(provider);
    expect((await broken.refresh({ allowNetwork: false })).errors.size).toBe(1);
    expect(await broken.getAvailable("refuseless")).toEqual([]);
  });

  it("adopts a newer answer stored by another process, so a forced retirement is not undone", async () => {
    const fetch = vi.fn().mockResolvedValue(response({ data: [entry, bOnly] }));
    vi.stubGlobal("fetch", fetch);
    const { provider, models, state, write } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    await models.refresh();
    expect(ids(provider)).toEqual([entry.id, bOnly.id]);
    write.mockClear();
    // Another Pi process forced a retirement to an empty catalog after our last answer.
    state.stored = scoped(keyA, [], Date.now() + 1000);
    fetch.mockResolvedValue(response({ data: [] }));
    expect((await models.refresh()).errors.size).toBe(0);
    expect(ids(provider)).toEqual([]);
    expect(write).not.toHaveBeenCalled();
  });

  it("an older snapshot never rolls back newer rows held in memory on a read-only store", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [{ ...entry, context_length: 2048 }] })));
    const { provider, models, write } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    write.mockRejectedValue(Object.assign(new Error("permission denied"), { code: "EACCES" }));
    expect((await models.refresh()).errors.size).toBe(0);
    expect(provider.getModels()[0].contextWindow).toBe(2048);
    await models.refresh({ allowNetwork: false });
    expect(provider.getModels()[0].contextWindow).toBe(2048);
  });

  it.each([
    ["a blank ID", { ...entry, id: "   " }],
    ["no ID", { ...entry, id: undefined as any }],
  ])("a forced answer with %s removes nothing and says so", async (_case, row) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [bOnly, row] })));
    const { provider, models, changes } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    expect((await models.refresh({ force: true })).errors.size).toBe(0);
    expect(ids(provider)).toEqual([entry.id, bOnly.id]);
    expect(changes[0]).toMatchObject({ removed: [], unidentified: 1, fallback: false });
    expect(changeText(changes[0])).toContain("no usable model ID, so nothing was removed");
  });

  it("a malformed vision value is an unreadable row, not the fallback marker, and never enables images", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [bOnly, { ...entry, id: "odd", vision: "false" }] })));
    const { provider, models, changes } = await runtime({ key: keyA, stored: scoped(keyA, [entry]) });
    expect((await models.refresh({ force: true })).errors.size).toBe(0);
    expect(ids(provider)).toEqual([bOnly.id]);
    expect(changes[0]).toMatchObject({ removed: [entry.id], unreadable: ["odd"], fallback: false });
    expect(catalogModels([{ ...entry, vision: undefined }])[0].input).toEqual(["text"]);
  });

  it("an unidentified row blocks retirement but does not discard valid updates", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [{ ...entry, context_length: 2048 }, null] })));
    const { provider, models, state, changes } = await runtime({ key: keyA, stored: scoped(keyA, [entry, bOnly]) });
    expect((await models.refresh({ force: true })).errors.size).toBe(0);
    expect(provider.getModels().map((m) => [m.id, m.contextWindow])).toEqual([[entry.id, 2048], [bOnly.id, 1048576]]);
    expect(state.stored.models[0].contextWindow).toBe(2048);
    expect(changes[0]).toMatchObject({ removed: [], unidentified: 1, fallback: false });
  });

  it("keeps a model's known output limit when a later row's limit is malformed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [{ ...entry, max_output_tokens: null }] })));
    const { provider, models } = await runtime({ key: keyA, stored: scoped(keyA, [{ ...entry, max_output_tokens: 32768 }]) });
    expect((await models.refresh({ force: true })).errors.size).toBe(0);
    expect(provider.getModels()[0].maxTokens).toBe(32768);
  });
});
