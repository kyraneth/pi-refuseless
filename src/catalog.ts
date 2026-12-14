import type {
  Model,
  ModelThinkingLevel,
  ThinkingLevelMap,
  ModelCost,
} from "@earendil-works/pi-ai";

export type Entry = {
  id: string;
  abliterated: boolean;
  vision?: boolean;
  context_length?: number;
  max_output_tokens?: number;
  reasoning_efforts?: string[];
  reasoning_default?: string;
  pricing?: Rates & {
    currency?: string;
    long_context?: Rates & { threshold: number };
  };
};
type Rates = {
  input_per_m: number;
  cached_input_per_m: number;
  output_per_m: number;
};
export type RefuselessModel = Model<"openai-completions"> & {
  reasoningDefault?: ModelThinkingLevel;
  abliterated: boolean;
  maxTokensSource: string;
};
export const LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export function costRates(r?: Rates): ModelCost {
  return {
    input: r?.input_per_m ?? 0,
    cacheRead: r?.cached_input_per_m ?? 0,
    output: r?.output_per_m ?? 0,
    cacheWrite: 0,
  };
}
export function displayName(id: string, abliterated: boolean): string {
  const words = id.replace(/-abliterated(?=-|$)/g, "").split("-");
  const names: Record<string, string> = {
    glm: "GLM",
    deepseek: "DeepSeek",
    minimax: "MiniMax",
    kimi: "Kimi",
  };
  return (
    words
      .map(
        (w) =>
          names[w] ??
          (/^v?\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)),
      )
      .join(" ") + (abliterated ? " (refusal-removed weights)" : "")
  );
}
/** A usable model ID: a nonblank string without surrounding whitespace. */
export function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.trim() === id;
}
function validEntry(e: Entry): boolean {
  if (
    !e ||
    !validId(e.id) ||
    (e.vision !== undefined && typeof e.vision !== "boolean") ||
    // A present limit must be usable; only an absent one takes the documented fallback.
    (e.max_output_tokens !== undefined &&
      !(Number.isInteger(e.max_output_tokens) && e.max_output_tokens > 0)) ||
    !Number.isInteger(e.context_length) ||
    e.context_length! <= 0 ||
    typeof e.abliterated !== "boolean"
  )
    return false;
  // A level outside Pi's vocabulary is ignored below, not a reason to hide the model.
  if (
    e.reasoning_efforts !== undefined &&
    (!Array.isArray(e.reasoning_efforts) ||
      !e.reasoning_efforts.every((v) => typeof v === "string"))
  )
    return false;
  const rates = (r: Rates) =>
    r &&
    [r.input_per_m, r.cached_input_per_m, r.output_per_m].every(
      (n) => typeof n === "number" && Number.isFinite(n) && n >= 0,
    );
  if (
    e.pricing &&
    ((e.pricing.currency && e.pricing.currency !== "USD") || !rates(e.pricing))
  )
    return false;
  const t = e.pricing?.long_context;
  return !t || (rates(t) && Number.isInteger(t.threshold) && t.threshold >= 0);
}
export function catalogModels(entries: Entry[]): RefuselessModel[] {
  if (!Array.isArray(entries))
    throw new Error("Refuseless catalog response has no data array.");
  // An incomplete/new model must not hide the rest of an account's valid catalog.
  return entries.filter(validEntry).map((e) => {
    // Every vendor-offered level Pi can express is mapped to itself; the rest stay null.
    const offered = new Set<string>(
      (e.reasoning_efforts ?? []).filter((v) =>
        (LEVELS as readonly string[]).includes(v),
      ),
    );
    const thinkingLevelMap = Object.fromEntries(
      LEVELS.map((level) => [level, offered.has(level) ? level : null]),
    ) as ThinkingLevelMap;
    const cost = costRates(e.pricing);
    if (e.pricing?.long_context)
      cost.tiers = [
        {
          ...costRates(e.pricing.long_context),
          inputTokensAbove: e.pricing.long_context.threshold,
        },
      ];
    return {
      type: "chat",
      provider: "refuseless",
      api: "openai-completions",
      baseUrl: "https://api.refuseless.com/v1",
      id: e.id,
      name: displayName(e.id, e.abliterated),
      abliterated: e.abliterated,
      input: e.vision === true ? ["text", "image"] : ["text"],
      contextWindow: e.context_length!,
      cost,
      // docs.refuseless.com/api/models.md: `max_output_tokens` is the per-model limit the
      // gateway enforces ("Read it from the API rather than hard-coding it"). Only when a
      // row omits it, use the official Pi example's value (docs.refuseless.com/sdks.md).
      ...(e.max_output_tokens !== undefined
        ? { maxTokens: e.max_output_tokens!, maxTokensSource: "Catalog max_output_tokens" }
        : {
            maxTokens: Math.min(131_072, e.context_length!),
            maxTokensSource:
              "Documented fallback: catalog omitted max_output_tokens; docs.refuseless.com/sdks.md Pi example (131072)",
          }),
      reasoning: [...offered].some((x) => x !== "off"),
      thinkingLevelMap,
      ...(offered.has(e.reasoning_default ?? "")
        ? { reasoningDefault: e.reasoning_default as ModelThinkingLevel }
        : {}),
      // System role is the portable baseline; live system-role, usage, off/high and tool-history checks in evidence.
      compat: {
        supportsDeveloperRole: false,
        supportsStore: false,
        supportsUsageInStreaming: true,
        supportsReasoningEffort: true,
        thinkingFormat: "openai",
        maxTokensField: "max_tokens",
      },
    };
  });
}
