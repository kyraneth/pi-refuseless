import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  calculateCost,
  clampThinkingLevel,
  getSupportedThinkingLevels,
  createModels, createProvider,
} from "@earendil-works/pi-ai";
import { catalogModels, displayName, type Entry } from "../src/catalog.ts";
import { apiKeyAuth } from "../src/provider.ts";
import { estimateHold } from "../src/credits.ts";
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
    expect(m.name).toBe("DeepSeek v4.1 Flash (refusal-removed weights) (output limit fallback)");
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
    expect(() => catalogModels([{ ...entry, max_output_tokens: value as any }])).toThrow();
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
  it("distinguishes unknown prices from known zero and rejects mixed-invalid entries", () => {
    expect(
      catalogModels([{ ...entry, pricing: undefined, vision: false }])[0].cost,
    ).toEqual({ input: null, output: null, cacheRead: null, cacheWrite: null });
    const [unknown, free] = catalogModels([{ ...entry, pricing: undefined }, {
      ...entry, id: "free", pricing: { input_per_m: 0, output_per_m: 0, cached_input_per_m: 0 },
    }]);
    expect(unknown.name).toContain("(pricing unknown)");
    expect(estimateHold({}, unknown)).toBeUndefined();
    expect(estimateHold({}, free)).toBe(0);
    expect(free.name).not.toContain("unknown");
    for (const bad of [
      { context_length: undefined }, { pricing: { ...entry.pricing!, input_per_m: NaN } },
      { reasoning_efforts: "low" }, { vision: "false" }, { id: "../invalid" }, { max_output_tokens: 1048577 },
    ]) expect(() => catalogModels([entry, { ...entry, id: "another", ...bad } as Entry])).toThrow();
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
    models.setProvider(createProvider({ id: "refuseless", auth: { apiKey: apiKeyAuth }, models: [], api: { stream: vi.fn(), streamSimple: vi.fn() } }));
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
  it("estimates a nonblocking worst-case hold", () => {
    const m = catalogModels([entry])[0];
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
