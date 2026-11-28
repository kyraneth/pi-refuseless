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
import { apiKeyAuth, refuselessProvider } from "../src/provider.ts";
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
describe("catalog persistence/startup", () => {
  it("makes the saved catalog selectable before Pi calls its refresh callback", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "refuseless-provider-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    const stored = { models: catalogModels([entry]), checkedAt: 1 };
    await writeFile(join(agentDir, "models-store.json"), JSON.stringify({ refuseless: stored }));
    vi.stubEnv("REFUSELESS_API_KEY", "test-value");
    const fetch = vi.fn().mockResolvedValue(response({ data: [{ ...entry, id: "unrelated" }] }));
    vi.stubGlobal("fetch", fetch);
    const online = await refuselessProvider();
    expect(online.getModels()).toEqual(stored.models);
    vi.stubEnv("PI_OFFLINE", "1");
    const offline = await refuselessProvider();
    expect(offline.getModels()).toEqual(stored.models);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("does not rewrite an unchanged warm startup catalog", async () => {
    vi.stubEnv("REFUSELESS_API_KEY", "test-value");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [entry] })));
    const provider = await refuselessProvider();
    const stored = { models: catalogModels([entry]), checkedAt: 1 };
    const publish = vi.fn<Parameters<NonNullable<typeof provider.refreshModels>>[0]["publish"]>(async (pub) => {
      pub.update?.();
      return true;
    });
    await provider.refreshModels!({ stored, allowNetwork: false, signal: new AbortController().signal, publish });
    expect(provider.getModels()).toEqual(stored.models);
    expect(publish.mock.calls.every(([pub]) => !pub.persist)).toBe(true);
  });
  it("primes first env startup and publishes through native store; restores offline without fetch", async () => {
    vi.stubEnv("REFUSELESS_API_KEY", "test-value");
    const fetch = vi.fn().mockResolvedValue(response({ data: [entry] }));
    vi.stubGlobal("fetch", fetch);
    const p = await refuselessProvider();
    let persisted: any;
    const signal = new AbortController().signal;
    await p.refreshModels!({
      allowNetwork: false,
      signal,
      publish: async (pub) => {
        if (pub.persist) persisted = pub.persist;
        pub.update?.();
        return true;
      },
    });
    expect(p.getModels()[0].id).toBe(entry.id);
    expect(persisted.models[0].cost.input).toBe(0.12);
    await p.refreshModels!({
      stored: { models: [], checkedAt: 1 },
      allowNetwork: false,
      signal,
      publish: async (pub) => {
        pub.update?.();
        return true;
      },
    });
    expect(p.getModels().map(({ id }) => id)).toEqual([entry.id]);
    vi.stubEnv("PI_OFFLINE", "1");
    const offline = await refuselessProvider();
    await offline.refreshModels!({
      stored: persisted,
      allowNetwork: false,
      signal,
      publish: async (pub) => {
        pub.update?.();
        return true;
      },
    });
    expect(offline.getModels()[0].input).toContain("image");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("publishes the primed catalog when the native store denies writes", async () => {
    vi.stubEnv("REFUSELESS_API_KEY", "test-value");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [entry] })));
    const provider = await refuselessProvider();
    const write = vi.fn().mockRejectedValue(
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    );
    const models = createModels({
      modelsStore: {
        read: async () => ({ models: [], checkedAt: 1 }),
        write,
        delete: vi.fn(),
      },
    });
    models.setProvider(provider);

    const result = await models.refresh({ allowNetwork: false });
    expect(write).toHaveBeenCalledTimes(1);
    expect(result.errors.size).toBe(0);
    expect(provider.getModels().map((model) => model.id)).toEqual([entry.id]);
  });
  it.each([
    ["empty", [], /empty/],
    ["partial", [{ ...entry, id: "new-model" }], /missing previously known/],
    ["malformed alongside known", [entry, { id: "bad" }], /malformed/],
    ["duplicate IDs", [entry, entry], /duplicate/],
  ])("rejects a live %s response without persisting it", async (_case, data, error) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data })));
    const p = await refuselessProvider();
    const stored = { models: catalogModels([entry]), checkedAt: 1 };
    const publish = vi.fn<Parameters<NonNullable<typeof p.refreshModels>>[0]["publish"]>(async (pub) => {
      pub.update?.();
      return true;
    });
    await expect(p.refreshModels!({
      stored,
      allowNetwork: true,
      credential: { type: "api_key", key: "test-value" },
      signal: new AbortController().signal,
      publish,
    })).rejects.toThrow(error);
    expect(p.getModels()).toEqual(stored.models);
    expect(publish.mock.calls.every(([pub]) => !pub.persist)).toBe(true);
  });
  async function forcedRefreshFixture() {
    const provider = await refuselessProvider();
    const write = vi.fn().mockResolvedValue(undefined);
    const stored = { models: catalogModels([entry]), checkedAt: 1 };
    const models = createModels({
      credentials: {
        read: async () => ({ type: "api_key", key: "test-value" }),
        list: async () => [], modify: vi.fn(), delete: vi.fn(),
      },
      modelsStore: { read: async () => stored, write, delete: vi.fn() },
    });
    models.setProvider(provider);
    return { provider, write, stored, force: () => models.refresh({ force: true }) };
  }
  it("persists and selects a smaller well-formed catalog on explicit force", async () => {
    const { provider, force, write } = await forcedRefreshFixture();
    const remaining = { ...entry, id: "remaining" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [remaining] })));
    expect((await force()).errors.size).toBe(0);
    expect(provider.getModels()).toEqual(catalogModels([remaining]));
    expect(write).toHaveBeenCalledExactlyOnceWith("refuseless", {
      models: catalogModels([remaining]), checkedAt: expect.any(Number),
    }, expect.anything());
  });
  it.each([
    ["transport error", () => Promise.reject(new Error("offline"))],
    ["503 with a valid-looking smaller list", () => Promise.resolve(response({ data: [{ ...entry, id: "remaining" }] }, 503))],
    ["invalid row alongside a valid row", () => Promise.resolve(response({ data: [{ ...entry, id: "remaining" }, { id: "bad" }] }))],
    ["empty list", () => Promise.resolve(response({ data: [] }))],
  ] as const)("retains the last good catalog on forced %s", async (_case, fetch) => {
    const { provider, force, write, stored } = await forcedRefreshFixture();
    vi.stubGlobal("fetch", vi.fn(fetch));
    expect((await force()).errors.has("refuseless")).toBe(true);
    expect(provider.getModels()).toEqual(stored.models);
    expect(write).not.toHaveBeenCalled();
  });
  it("retains models when a forced replacement cannot be persisted", async () => {
    const { provider, force, write, stored } = await forcedRefreshFixture();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ data: [{ ...entry, id: "remaining" }] })));
    write.mockRejectedValue(Object.assign(new Error("read-only store"), { code: "EROFS" }));
    expect((await force()).errors.get("refuseless")?.message).toBe("read-only store");
    expect(provider.getModels()).toEqual(stored.models);
  });
  it("retains restored models after a thrown fetch, then publishes a complete expansion", async () => {
    const p = await refuselessProvider();
    const stored = { models: catalogModels([entry]), checkedAt: 1 };
    const write = vi.fn().mockResolvedValue(undefined);
    const models = createModels({
      credentials: {
        read: async () => ({ type: "api_key", key: "test-value" }),
        list: async () => [], modify: vi.fn(), delete: vi.fn(),
      },
      modelsStore: { read: async () => stored, write, delete: vi.fn() },
    });
    models.setProvider(p);
    const fetch = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", fetch);
    const failed = await models.refresh();
    expect(failed.errors.get("refuseless")?.message).toBe("offline");
    expect(p.getModels()).toEqual(stored.models);
    expect(write).not.toHaveBeenCalled();

    const added = { ...entry, id: "new-model" };
    fetch.mockResolvedValue(response({ data: [entry, added] }));
    const recovered = await models.refresh();
    expect(recovered.errors.size).toBe(0);
    expect(p.getModels()).toEqual(catalogModels([entry, added]));
    expect(write).toHaveBeenCalledExactlyOnceWith("refuseless", {
      models: catalogModels([entry, added]), checkedAt: expect.any(Number),
    }, expect.anything());
  });
});
