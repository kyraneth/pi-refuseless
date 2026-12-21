import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { envApiKeyAuth, type ApiKeyAuth, type AssistantMessage, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import {
  CatalogAdmissionError, createCatalogProvider, validModelId, type CatalogAdmission, type CatalogAuthority, type CatalogCredentialReply, type CatalogModel,
  type CatalogProviderOptions,
} from "pi-tether-core/catalog";
import { BASE_URL, USER_AGENT, getJson } from "./api.ts";
import { catalogModels, LEVELS, type Entry, type RefuselessModel } from "./catalog.ts";
import { validateCredits } from "./credits.ts";
import { confirms, knownCode } from "./errors.ts";
import { withRetryAfter, type Admission, type Recorder, type Terminal } from "./retry.ts";

const envApiKeyVars = ["REFUSELESS_API_KEY"];
const auth = envApiKeyAuth("Refuseless API key", envApiKeyVars);
export const apiKeyAuth: ApiKeyAuth = {
  ...auth,
  async login(interaction) {
    const key = (
      await interaction.prompt({
        type: "secret",
        message: "Refuseless API key",
        signal: interaction.signal,
      })
    ).trim();
    if (!key) throw new Error("Refuseless API key cannot be empty.");
    validateCredits(await getJson("/credits", key, interaction.signal));
    return { type: "api_key", key };
  },
  async check(input) {
    const found = await auth.resolve(input);
    return found ? { type: "api_key", source: found.source } : undefined;
  },
};

type Options = CatalogProviderOptions<"refuseless">;
type Answer = { reply: CatalogCredentialReply<"refuseless">; authority?: CatalogAuthority };
type Dependencies = Pick<Options, "readback" | "onNotice"> & {
  onSendMismatch(): void;
  warn(text: string): void;
  recorder?: () => Recorder | undefined;
  onTerminal?: (message: AssistantMessage, terminal: Terminal) => void;
};

function project(body: unknown, warn: Dependencies["warn"]): Answer {
  const page = body as { data?: Entry[]; has_more?: boolean; next?: unknown; next_cursor?: unknown };
  const invalid = { reply: { kind: "failed", reason: "invalidReply" } } as const;
  if (!Array.isArray(page?.data) || page.has_more || page.next || page.next_cursor) return invalid;
  const entries = page.data;
  if (entries.some(row => !validModelId(row?.id))) {
    warn("Unidentified model in the reply; the whole list was rejected.");
    return invalid;
  }
  let rows: RefuselessModel[];
  try { rows = catalogModels(entries); }
  catch { return invalid; }
  // docs.refuseless.com/api/models.md: only the billing-outage list omits vision.
  // Core's partial merge replaces known fields and can propose removals, so
  // even a well-formed fallback is unavailable, not a source of updates.
  if (entries.some(row => row.vision === undefined)) {
    warn("Refuseless sent its billing fallback list. No models were added, replaced or retired.");
    return { reply: { kind: "failed", reason: "unavailable" } };
  }
  const authority: Record<string, CatalogAuthority[string]> = Object.create(null);
  for (const entry of entries) {
    // An explicit list is exhaustive for Pi levels; an absent field is not.
    authority[entry.id] = Array.isArray(entry.reasoning_efforts)
      ? { input: true, reasoning: true, efforts: LEVELS } : { input: true };
  }
  return { reply: { kind: "ok", complete: true, rows }, authority };
}

/** A free read, shared by registry discovery and request-local admission. */
async function discover(key: string, signal: AbortSignal, admitted: () => boolean, warn: Dependencies["warn"]): Promise<Answer> {
  const url = `${BASE_URL}/models`;
  const send = globalThis.fetch;
  try {
    const headers = new Headers({ Authorization: `Bearer ${key}`, "User-Agent": USER_AGENT });
    const init: RequestInit = { method: "GET", headers, signal, redirect: "error" };
    if (signal.aborted || !admitted()) return { reply: { kind: "failed", reason: "conflictingScope" } };
    const response = await send(url, init);
    if (!response.ok) {
      if (response.status === 401) {
        const error = await response.json().catch(() => undefined);
        const code = knownCode(error?.error?.code);
        // A missing header does not prove that the configured key is invalid.
        if (code !== "missing_api_key" && confirms(401, code)) return { reply: { kind: "signed_out", reason: "signedOut" } };
      }
      return { reply: { kind: "failed", reason: "unavailable" } };
    }
    if (response.status !== 200 || response.headers.has("content-range")) return { reply: { kind: "failed", reason: "invalidReply" } };
    return project(await response.json(), warn);
  } catch (error) {
    return { reply: { kind: "failed", reason: signal.aborted || (error instanceof Error && error.name === "TimeoutError")
      ? "timeout" : error instanceof SyntaxError ? "invalidReply" : "unavailable" } };
  }
}

const refusals: Record<CatalogAdmissionError["reason"], string> = {
  scopeMismatch: "The Refuseless key changed; the catalog is being re-checked. Send again once it finishes.",
  overlay: "Refuseless provider overlay refused. Remove the Refuseless overrides from models.json.",
  pending: "The Refuseless catalog is not ready. Run /refuseless refresh.",
  unverified: "The Refuseless catalog could not be verified. Run /refuseless refresh.",
  selectionMismatch: "The selection does not match the Refuseless provider. Select a Refuseless model again.",
};

// Translate only core's synchronous guard failure, before Pi converts it to a stream error.
function explainAdmission<Args extends unknown[], Result>(stream: (...args: Args) => Result) {
  return (...args: Args): Result => {
    try { return stream(...args); }
    catch (error) {
      if (error instanceof CatalogAdmissionError) throw new Error(refusals[error.reason]);
      throw error;
    }
  };
}

export function refuselessProvider(deps: Dependencies) {
  let generation = 0;
  // Distinguish concurrent refusals: a listing that began before a newer
  // 404 cannot release that newer refusal.
  const missing = new Map<string, symbol>();
  // Core does not project the vendor's picker hint. Stage it only within
  // the owning refresh and attach it to the published row on success.
  type Hints = Map<string, ModelThinkingLevel | undefined>;
  const staging = new AsyncLocalStorage<Hints>();
  const defaults = new WeakMap<object, ModelThinkingLevel>();
  type Catalogue = ReturnType<typeof createCatalogProvider<"refuseless">>;
  let catalogue: Catalogue;
  const query: Options["query"] = async input => {
    const { signal, baseUrl } = input;
    const started = generation;
    if (baseUrl !== BASE_URL) return { reply: { kind: "failed", reason: "conflictingScope" } };
    // Core refuses scopeUnavailable before query if Pi has no bound key.
    const key = input.credential;
    if (!key) return { reply: { kind: "failed", reason: "unavailable" } };
    const answer = await discover(key, signal,
      () => catalogue.checkAdmission({ baseUrl, discovery: true, credential: key }).admitted
        && generation === started, deps.warn);
    if (signal.aborted || generation !== started) return { reply: { kind: "failed", reason: "conflictingScope" } };
    const hints = staging.getStore();
    if (hints && answer.reply.kind === "ok") {
      for (const row of answer.reply.rows as RefuselessModel[]) {
        hints.set(row.id, row.reasoningDefault);
      }
    }
    return answer;
  };

  async function withPickerHints<T>(refresh: () => Promise<T>, accepted: (result: T) => boolean) {
    const hints: Hints = new Map();
    const result = await staging.run(hints, refresh);
    if (accepted(result) && catalogue.activeBinding()) {
      for (const row of catalogue.provider.getModels()) {
        const level = hints.get(row.id);
        if (level && row.thinkingLevelMap?.[level] === level) defaults.set(row, level);
        else if (hints.has(row.id)) defaults.delete(row);
      }
    }
    return result;
  }

  const needsLiveCheck = (admission: Extract<CatalogAdmission, { admitted: true }>, id: string) =>
    admission.liveCheck !== undefined || missing.has(id);

  // A new verification can publish a binding without retiring a previous
  // one. Check the handle as well as retirements during asynchronous work.
  function bindingFence(started = generation) {
    const binding = catalogue.activeBinding();
    return () => generation === started && catalogue.activeBinding() === binding;
  }

  const admission: Admission = (model, context, options) => {
    const started = generation;
    const current = bindingFence(started);
    const id = model.id;
    const key = options.apiKey;
    const effort = options.reasoning ?? options.reasoningEffort;
    const image = context.messages.some(m => "content" in m && Array.isArray(m.content)
      && m.content.some(block => block.type === "image"));
    const check = () => {
      const result = catalogue.checkAdmission({ baseUrl: BASE_URL, model, options, credential: key });
      return result.admitted && current() ? result : undefined;
    };
    const selected = () => catalogue.provider.getModels().find(row => row.id === id);
    const row = selected();
    let checkedLive = false;
    return {
      async prepare(url, headers, body, signal) {
        if (!row || !key || model.headers || model.compat || url !== `${BASE_URL}/chat/completions`
            || signal.aborted) return false;
        // Use the same credential snapshot for core admission and the prepared transport.
        headers.set("Authorization", `Bearer ${key}`);
        const admitted = check();
        if (!admitted || signal.aborted) return false;
        checkedLive = false;
        let live: CatalogModel<"refuseless"> | undefined = row;
        if (needsLiveCheck(admitted, id)) {
          const refusal = missing.get(id);
          const { reply } = await discover(key, signal, () => !!check(), deps.warn);
          if (reply.kind !== "ok" || signal.aborted || !check()) return false;
          live = reply.rows.find(candidate => candidate.id === id);
          if (!live) return false;
          if (missing.get(id) === refusal) missing.delete(id);
          checkedLive = true;
        }
        if (!isDeepStrictEqual(live.cost, row.cost) || !isDeepStrictEqual(model.cost, row.cost)
            || model.contextWindow !== row.contextWindow || model.contextWindow > live.contextWindow
            || model.maxTokens !== row.maxTokens || model.maxTokens > live.maxTokens) return false;
        const payload = body as { model?: unknown; messages?: { content?: unknown }[]; reasoning_effort?: unknown;
          max_tokens?: number; max_completion_tokens?: number };
        if (payload?.model !== id || !Array.isArray(payload.messages)) return false;
        let needsVision = image;
        for (const message of payload.messages) {
          if (!Array.isArray(message.content)) continue;
          for (const block of message.content) {
            if (block?.type === "image_url") needsVision = true;
            else if (block?.type !== "text") return false;
          }
        }
        if (needsVision && (!model.input.includes("image") || !row.input.includes("image") || !live.input.includes("image"))) return false;
        const wire = payload.reasoning_effort;
        if (effort !== undefined && effort !== wire) return false;
        if (wire !== undefined) {
          const level = LEVELS.find(level => level === wire);
          if (!level || live.thinkingLevelMap?.[level] !== level || row.thinkingLevelMap?.[level] !== level) return false;
        } else if (live.reasoning) return false;
        return [options.maxTokens, payload.max_tokens, payload.max_completion_tokens].every(limit =>
          limit === undefined || (Number.isSafeInteger(limit) && limit > 0 && limit <= model.maxTokens));
      },
      check() {
        if (!row || model.id !== id || row !== selected()) return false;
        const admitted = check();
        return !!admitted && !missing.has(id) && (checkedLive || !needsLiveCheck(admitted, id));
      },
      missing() { if (generation === started) missing.set(id, Symbol()); },
    };
  };
  const streams = withRetryAfter(openAICompletionsApi(), deps.recorder, deps.onTerminal, admission);
  catalogue = createCatalogProvider<"refuseless">({
    id: "refuseless", name: "Refuseless", api: "refuseless", baseUrl: BASE_URL,
    auth: { apiKey: apiKeyAuth },
    credentialScope: { vendorAttestsIdentity: false, envApiKeyVars },
    stream: streams.stream, streamSimple: streams.streamSimple,
    query, readback: deps.readback,
    onNotice(notice) {
      if (notice.reason === "conflict") staging.getStore()?.clear();
      deps.onNotice?.(notice);
    },
    onBindingChange({ origin }) {
      generation++;
      if (origin === "send") deps.onSendMismatch();
    },
  });
  const provider: typeof catalogue.provider = {
    ...catalogue.provider,
    stream: explainAdmission(catalogue.provider.stream),
    streamSimple: explainAdmission(catalogue.provider.streamSimple),
  };
  return {
    catalogue, provider, withPickerHints, bindingFence,
    endSession() { generation++; },
    defaultLevel(id: string) {
      const row = catalogue.activeBinding() && catalogue.provider.getModels().find(m => m.id === id);
      return row ? defaults.get(row) : undefined;
    },
  };
}
