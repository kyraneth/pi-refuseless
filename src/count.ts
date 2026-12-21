import { postJson } from "./api.ts";

/**
 * Refuseless's free input-token count (POST /v1/messages/count_tokens, "Same body as
 * /v1/messages. Free: nothing is billed and no model runs"). It takes Anthropic's Messages
 * shape, while Pi sends Chat Completions, so the payload is translated block for block.
 *
 * Measured 2026-12-16 with real Pi requests: the hold Refuseless reserves for a chat
 * request equals this count for the translated payload, images included (exactly on
 * kimi-k3.1-pro-abliterated and ergo-1.0, 17 tokens above on glm-5.3-abliterated). The UTF-8
 * byte estimate is about 3.5 times higher for text and leaves images out.
 */

type Block = Record<string, unknown>;
type Part = { type?: unknown; text?: unknown; image_url?: { url?: unknown } };

/** Text and data-URL image blocks, or undefined for a part this translation doesn't know. */
function blocks(content: unknown): Block[] | undefined {
  if (content === null || content === undefined) return [];
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return undefined;
  const out: Block[] = [];
  for (const part of content as Part[]) {
    if (part?.type === "text" && typeof part.text === "string") {
      if (part.text) out.push({ type: "text", text: part.text });
    } else if (part?.type === "image_url" && typeof part.image_url?.url === "string") {
      const data = /^data:([^;,]+);base64,(.*)$/s.exec(part.image_url.url);
      if (!data) return undefined;
      out.push({ type: "image", source: { type: "base64", media_type: data[1], data: data[2] } });
    } else return undefined;
  }
  return out;
}

/** Whether any message carries an image part. */
export function hasImages(payload: Record<string, unknown>): boolean {
  return Array.isArray(payload.messages) && (payload.messages as { content?: unknown }[]).some(
    (m) => Array.isArray(m?.content) && (m.content as Part[]).some((p) => p?.type === "image_url"),
  );
}

/** Chat Completions payload → Messages body, or undefined when it holds anything unknown. */
export function messagesBody(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!Array.isArray(payload.messages)) return undefined;
  const system: string[] = [];
  const messages: { role: "user" | "assistant"; content: Block[] }[] = [];
  const push = (role: "user" | "assistant", content: Block[]) => {
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...content);
    else messages.push({ role, content });
  };
  for (const m of payload.messages as Record<string, unknown>[]) {
    const content = blocks(m?.content);
    if (!content) return undefined;
    if (m.role === "system" || m.role === "developer") {
      for (const b of content) {
        if (b.type !== "text") return undefined;
        system.push(b.text as string);
      }
    } else if (m.role === "user") push("user", content);
    else if (m.role === "assistant") {
      // Anything else the message carries (Pi replays reasoning as `reasoning_content`,
      // structured `reasoning_details` or `reasoning_opaque`) is counted as text, structured
      // values as their JSON: an overcount can only add a warning, an undercount could hide one.
      for (const [key, value] of Object.entries(m)) {
        if (["role", "content", "tool_calls", "name"].includes(key) || value === null || value === undefined || value === "") continue;
        content.push({ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) });
      }
      for (const call of (m.tool_calls ?? []) as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[]) {
        if (typeof call?.function?.name !== "string") return undefined;
        const raw = typeof call.function.arguments === "string" ? call.function.arguments : "";
        let input: unknown;
        try { input = raw ? JSON.parse(raw) : {}; } catch { input = { arguments: raw }; }
        if (typeof input !== "object" || input === null || Array.isArray(input)) input = { arguments: raw };
        content.push({ type: "tool_use", id: String(call.id ?? ""), name: call.function.name, input });
      }
      push("assistant", content);
    } else if (m.role === "tool") {
      push("user", [{ type: "tool_result", tool_use_id: String(m.tool_call_id ?? ""), content }]);
    } else return undefined;
  }
  const tools: Block[] = [];
  for (const tool of (payload.tools ?? []) as { type?: unknown; function?: { name?: unknown; description?: unknown; parameters?: unknown } }[]) {
    if (tool?.type !== "function" || typeof tool.function?.name !== "string") return undefined;
    tools.push({
      name: tool.function.name,
      ...(typeof tool.function.description === "string" ? { description: tool.function.description } : {}),
      input_schema: tool.function.parameters ?? { type: "object", properties: {} },
    });
  }
  return {
    model: payload.model,
    messages,
    ...(system.length ? { system: system.join("\n\n") } : {}),
    ...(tools.length ? { tools } : {}),
  };
}

/** Refuseless's input-token count for a Chat Completions payload, or undefined if it can't be had. */
export async function countTokens(
  payload: Record<string, unknown>,
  key: string,
  signal?: AbortSignal,
): Promise<number | undefined> {
  const body = messagesBody(payload);
  if (!body) return undefined;
  try {
    const reply = (await postJson("/messages/count_tokens", key, body, signal)) as { input_tokens?: unknown } | undefined;
    const tokens = reply?.input_tokens;
    return typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
  } catch {
    return undefined;
  }
}
