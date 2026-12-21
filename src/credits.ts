import type { Model } from "@earendil-works/pi-ai";
import { priceKnown } from "pi-tether-core/catalog";
/** GET /v1/credits (docs.refuseless.com/api/credits.md). Amounts are USD. */
export interface Credits {
  /** Paid credits on the account, shared by all its keys, including in-flight holds. */
  balance: number;
  /** Held right now by in-flight requests. */
  reserved: number;
  /** What a new request on this key can reserve: balance minus reserved, capped by key_limit. */
  available: number;
  /** What this key's (or its workspace's) spending budget still allows; null when it has none. */
  key_limit: number | null;
  /** Billed to this key for finished requests; excludes plan allowance and promo credits. */
  key_spent: number;
  /** The `since` the spend counts from (Unix seconds), or null for all time. */
  key_spent_since?: number | null;
  /** Unix seconds when the balance was read; absent on older responses. */
  updated_at?: number;
}
export function validateCredits(value: unknown): Credits {
  const c = value as Credits | undefined;
  if (
    !c ||
    ![c.available, c.balance, c.reserved, c.key_spent].every(Number.isFinite) ||
    !(c.key_limit === null || Number.isFinite(c.key_limit))
  )
    throw new Error(
      "Invalid Refuseless credits response; expected credit balances, not a gateway page.",
    );
  return c;
}
export function pricingText(model?: Model<any>): string {
  if (model?.provider !== "refuseless")
    return "Current model is not Refuseless.";
  if (!priceKnown({ cost: model.cost })) return `${model.name}\nUSD rates unavailable; hold unknown.`;
  const c = model.cost;
  return (
    `${model.name}\nUSD / 1M tokens: input ${c.input}, cached input ${c.cacheRead}, output ${c.output}; cache write ${c.cacheWrite}` +
    (c.tiers
      ?.map(
        (t) =>
          `\nAbove ${t.inputTokensAbove} prompt tokens (whole request): input ${t.input}, cached ${t.cacheRead}, output ${t.output}`,
      )
      .join("") ?? "")
  );
}
export function estimateHold(
  payload: Record<string, unknown>,
  model: Model<any>,
): number | undefined {
  if (!priceKnown(model)) return undefined;
  return holdFor(promptBytes(payload), payload, model);
}

/**
 * Deliberately conservative text estimate: UTF-8 bytes, one token per byte, includes tool
 * schemas. Not a tokenizer; image token counts are unknown.
 */
export function promptBytes(payload: Record<string, unknown>): number {
  return new TextEncoder().encode(
    JSON.stringify(
      { messages: payload.messages, tools: payload.tools },
      (key, value) => (key === "image_url" ? "[image tokens unknown]" : value),
    ),
  ).length;
}

/** The worst-case hold for `prompt` input tokens plus the request's whole output limit. */
export function holdFor(prompt: number, payload: Record<string, unknown>, model: Model<any>): number {
  const output = Number(
    payload.max_tokens ?? payload.max_completion_tokens ?? model.maxTokens,
  );
  let rates = model.cost;
  for (const tier of [...(model.cost.tiers ?? [])].sort(
    (a, b) => a.inputTokensAbove - b.inputTokensAbove,
  ))
    if (prompt > tier.inputTokensAbove) rates = tier;
  return (prompt * rates.input + output * rates.output) / 1e6;
}
