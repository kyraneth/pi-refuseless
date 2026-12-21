import type {
  Model,
  ModelThinkingLevel,
  ThinkingLevelMap,
  ModelCost,
} from "@earendil-works/pi-ai";

import { priceKnown, validDisplayTitle, validModelId, type CatalogCost } from "pi-tether-core/catalog";
import { BASE_URL } from "./api.ts";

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
export type RefuselessModel = Model<"refuseless"> & {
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
function costRates(r: Rates): ModelCost {
  return {
    input: r.input_per_m,
    cacheRead: r.cached_input_per_m,
    output: r.output_per_m,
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
          (Object.hasOwn(names, w) ? names[w] : undefined) ??
          (/^v?\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)),
      )
      .join(" ") + (abliterated ? " (refusal-removed weights)" : "")
  );
}
function validEntry(e: Entry): boolean {
  if (
    !e ||
    !validModelId(e.id) ||
    (e.vision !== undefined && typeof e.vision !== "boolean") ||
    // A present limit must be usable; only an absent one takes the documented fallback.
    (e.max_output_tokens !== undefined &&
      !(Number.isSafeInteger(e.max_output_tokens) && e.max_output_tokens > 0 && e.max_output_tokens <= e.context_length!)) ||
    !Number.isSafeInteger(e.context_length) ||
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
    e.pricing !== undefined &&
    (!rates(e.pricing) || (e.pricing.currency !== undefined && e.pricing.currency !== "USD"))
  )
    return false;
  const t = e.pricing?.long_context;
  return t === undefined || (rates(t) && Number.isSafeInteger(t.threshold) && t.threshold >= 0);
}
export function catalogModels(entries: Entry[]): RefuselessModel[] {
  if (!Array.isArray(entries))
    throw new Error("Refuseless catalog response has no data array.");
  const ids = new Set<string>();
  return entries.map((e) => {
    if (!validEntry(e) || ids.has(e.id)) throw new Error("Invalid or duplicate Refuseless model.");
    ids.add(e.id);
    // Every vendor-offered level Pi can express is mapped to itself; the rest stay null.
    const offered = new Set<string>(
      (e.reasoning_efforts ?? []).filter((v) =>
        (LEVELS as readonly string[]).includes(v),
      ),
    );
    const thinkingLevelMap = Object.fromEntries(
      LEVELS.map((level) => [level, offered.has(level) ? level : null]),
    ) as ThinkingLevelMap;
    const cost: CatalogCost = e.pricing ? costRates(e.pricing)
      : { input: null, output: null, cacheRead: null, cacheWrite: null };
    if (e.pricing?.long_context && cost.input !== null)
      cost.tiers = [
        {
          ...costRates(e.pricing.long_context),
          inputTokensAbove: e.pricing.long_context.threshold,
        },
      ];
    // Core projects only standard fields. Put qualifiers in the picker name, not label.
    const name = displayName(e.id, e.abliterated)
      + (e.max_output_tokens === undefined ? " (output limit fallback)" : "")
      + (priceKnown({ cost }) ? "" : " (pricing unknown)");
    if (!validDisplayTitle(name)) throw new Error("Invalid Refuseless model title.");
    return {
      type: "chat",
      provider: "refuseless",
      api: "refuseless",
      baseUrl: BASE_URL,
      id: e.id,
      name,
      abliterated: e.abliterated,
      input: e.vision === true ? ["text", "image"] : ["text"],
      contextWindow: e.context_length!,
      // Pi types even unpriced models as numeric. Keep core’s four nulls at runtime.
      cost: cost as ModelCost,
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
    };
  });
}
