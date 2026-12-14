import { createProvider, hasApi, type ApiKeyAuth, type Model, type RefreshModelsContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { BASE_URL, USER_AGENT, getJson } from "./api.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { catalogModels, validId, type Entry, type RefuselessModel } from "./catalog.ts";
import { validateCredits } from "./credits.ts";
import { withRetryAfter } from "./retry.ts";

export const apiKeyAuth: ApiKeyAuth = {
  name: "Refuseless API key",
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
  async resolve({ ctx, credential }) {
    const key = (
      credential?.key ?? (await ctx.env("REFUSELESS_API_KEY"))
    )?.trim();
    return key
      ? {
          auth: { apiKey: key },
          source: credential?.key ? "API key" : "REFUSELESS_API_KEY",
        }
      : undefined;
  },
};
/**
 * Identifies whose catalog a snapshot is. Refuseless exposes no account ID, so the
 * catalog belongs to the key that fetched it. Only this one-way digest is kept, in
 * Pi's own model store (`etag`, which Pi does not interpret for native providers).
 */
export function catalogScope(key: string, baseUrl = BASE_URL): string {
  return `refuseless-key:v1:${createHash("sha256").update(`${baseUrl}\n${key}`).digest("hex")}`;
}

type Catalog = {
  scope: string;
  checkedAt: number;
  /** IDs in vendor order, including rows this version cannot read. */
  listed: string[];
  models: Map<string, RefuselessModel>;
  /** Listed IDs whose rows could not be read; their last known row is kept. */
  unreadable: string[];
  /** Rows without a usable ID: nothing can be retired, since they may be known models. */
  unidentified: number;
  /** The vendor's documented fallback list, served only while billing is unreachable. */
  fallback: boolean;
  /** Whether the answer can retire models: a live list with every row identified. */
  complete: boolean;
};

async function fetchCatalog(key: string, scope: string, signal?: AbortSignal, baseUrl = BASE_URL): Promise<Catalog> {
  const body = (await getJson("/models", key, signal, baseUrl)) as { data?: Entry[] } | undefined;
  if (!Array.isArray(body?.data))
    throw new Error("Refuseless catalog response has no data array.");
  const rows = body.data;
  const listed = rows.map((e) => e?.id).filter((id): id is string => validId(id));
  if (new Set(listed).size !== listed.length)
    throw new Error("Refuseless catalog response has duplicate model IDs.");
  const models = new Map(catalogModels(rows).map((m) => [m.id, m]));
  // docs.refuseless.com/api/models.md: `vision` is "Omitted only by the local fallback
  // list", which "only applies when the billing service is unreachable"; "a live empty
  // catalog is the catalog".
  // Only identified rows are evidence of the fallback list; an unidentified row blocks
  // retirement (below) without discarding the valid rows beside it.
  const fallback = rows.some((e) => validId(e?.id) && e.vision === undefined);
  const unidentified = rows.length - listed.length;
  return {
    scope,
    checkedAt: Date.now(),
    listed,
    models,
    unreadable: listed.filter((id) => !models.has(id)),
    unidentified,
    fallback,
    complete: !fallback && unidentified === 0,
  };
}

export type CatalogChange = {
  removed: string[];
  added: string[];
  unreadable: string[];
  unidentified: number;
  fallback: boolean;
  count: number;
};

/**
 * Applies a vendor answer to the catalog already shown for the same key. Rows the vendor
 * lists replace known rows, except that the degraded fallback list never overwrites a
 * known row. Unlisted models are removed only when `retire` is set.
 */
function combine(previous: readonly RefuselessModel[], next: Catalog, retire: boolean) {
  // Known models keep their place (Map.set keeps insertion order); new ones follow in vendor order.
  const result = new Map(previous.map((m) => [m.id, m]));
  if (retire) {
    const listed = new Set(next.listed);
    for (const id of result.keys()) if (!listed.has(id)) result.delete(id);
  }
  for (const [id, model] of next.models)
    if (!(next.fallback && result.has(id))) result.set(id, model);
  const models = [...result.values()];
  const change: CatalogChange = {
    removed: previous.filter(({ id }) => !result.has(id)).map(({ id }) => id),
    added: models.filter(({ id }) => !previous.some((m) => m.id === id)).map(({ id }) => id),
    unreadable: next.unreadable,
    unidentified: next.unidentified,
    fallback: next.fallback,
    count: models.length,
  };
  return { models, change };
}

const providerId = "refuseless";

function ownModels(models: NonNullable<RefreshModelsContext["stored"]>["models"]) {
  return models.filter((model): model is RefuselessModel =>
    model?.provider === providerId && typeof model.id === "string" && hasApi(model, "openai-completions"),
  );
}

async function readStartupModels(agentDir: string, scope: string | undefined): Promise<{ models: RefuselessModel[]; checkedAt: number }> {
  const none = { models: [], checkedAt: 0 };
  if (!scope) return none;
  try {
    // Pi can reach model selection without invoking refreshModels. Seed selection
    // from its existing snapshot of this key's catalog; a concurrent in-place write can
    // make this read fail, so Pi's locked restore still runs normally. Never write here.
    const file = await readFile(join(agentDir, "models-store.json"), "utf8");
    const entry = JSON.parse(file.replace(/^\uFEFF/, ""))?.[providerId];
    return entry?.etag === scope && Array.isArray(entry?.models)
      ? { models: ownModels(entry.models), checkedAt: entry.checkedAt ?? 0 }
      : none;
  } catch {
    return none;
  }
}

const envKey = () => process.env.REFUSELESS_API_KEY?.trim() || undefined;
/** The key Pi uses: its credential (stored or runtime `--api-key`), else the environment fallback. */
const effectiveKey = (credential: RefreshModelsContext["credential"]) =>
  (credential?.type === "api_key" ? credential.key?.trim() : undefined) || envKey();

export async function refuselessProvider(onForcedRefresh?: (change: CatalogChange) => void) {
  const agentDir = getAgentDir();
  // Stage discovery in the awaited factory, with only the selected directory's
  // credential or environment fallback. Pi still owns publication and storage.
  let key = envKey();
  try {
    const stored = JSON.parse(
      await readFile(join(agentDir, "auth.json"), "utf8"),
    ).refuseless;
    if (stored?.type === "api_key" && typeof stored.key === "string")
      key = stored.key.trim() || key;
  } catch {
    /* Pi reports credential-store errors; an explicit env fallback still works. */
  }
  const startupScope = key ? catalogScope(key) : undefined;
  const startup = await readStartupModels(agentDir, startupScope);
  let primed: Catalog | undefined;
  if (
    key &&
    startupScope &&
    !["1", "true", "yes"].includes(
      (process.env.PI_OFFLINE ?? "").toLowerCase(),
    ) &&
    !process.argv.includes("--offline")
  ) {
    try {
      primed = await fetchCatalog(key, startupScope);
    } catch {
      /* Native stored catalog remains usable when the service is unreachable. */
    }
  }
  const provider = createProvider<"openai-completions">({
    id: providerId,
    name: "Refuseless",
    baseUrl: BASE_URL,
    headers: { "User-Agent": USER_AGENT },
    auth: { apiKey: apiKeyAuth },
    models: [],
    api: withRetryAfter(openAICompletionsApi()),
  });
  // `selected` always belongs to `selectedScope`: one key's catalog is never shown
  // to, merged with or compared against another key. `selectedAt` is the checkedAt of
  // the answer it came from, so a newer answer stored by another Pi process wins.
  let selectedScope = startupScope;
  let selectedBaseUrl = BASE_URL;
  let selected: RefuselessModel[] = startup.models.length
    ? startup.models
    : primed ? combine([], primed, false).models : [];
  let selectedAt = startup.models.length ? startup.checkedAt : 0;
  provider.getModels = provider.getAllModels = () => selected;
  // Pi's availability reads (model picker, --list-models) pass the credential in effect.
  // Hide the catalog whenever it belongs to another key, including after a credential
  // change Pi could not synchronize.
  provider.filterModels = (models, credential) => {
    const key = effectiveKey(credential);
    return key && catalogScope(key, selectedBaseUrl) === selectedScope ? models : [];
  };
  provider.refreshModels = async (context) => {
    const { stored, publish, signal, allowNetwork, credential } = context;
    if (signal.aborted) return;
    const baseUrl = context.baseUrl ?? BASE_URL;
    // The cache-only phase gets Pi's stored or runtime credential; the environment
    // fallback mirrors apiKeyAuth.resolve. The network phase gets the credential Pi resolved.
    const key = effectiveKey(credential);
    const scope = key ? catalogScope(key, baseUrl) : undefined;
    const own = scope && stored?.etag === scope ? ownModels(stored.models) : undefined;
    const storedAt = stored?.checkedAt ?? 0;
    if (scope !== selectedScope || (own && storedAt > selectedAt)) {
      // Another key (or none): show only this key's stored catalog, never the last one's.
      // Same key: a newer stored answer (another Pi process, possibly a forced retirement)
      // replaces this process's view; an older snapshot never overwrites newer rows here.
      const update = () => {
        selected = own ?? [];
        selectedScope = scope;
        selectedBaseUrl = baseUrl;
        selectedAt = own ? storedAt : 0;
      };
      if (!(await publish({ update }))) return;
    }
    if (!key || !scope || selectedScope !== scope) return;

    const fromPrime = !allowNetwork;
    const candidate = fromPrime
      ? primed?.scope === scope ? primed : undefined
      : await fetchCatalog(key, scope, signal, baseUrl);
    if (!candidate || signal.aborted) return;
    const sameStore = stored?.etag === scope;
    if (fromPrime && sameStore && (stored?.checkedAt ?? 0) > candidate.checkedAt) return;
    // Background refresh never shrinks a key's catalog. Only `/refuseless refresh` follows
    // a complete live answer exactly, including retiring the last model.
    const forced = allowNetwork && context.force === true;
    const { models, change } = combine(selected, candidate, forced && candidate.complete);
    const update = () => { selected = models; selectedAt = candidate.checkedAt; };
    if (sameStore && isDeepStrictEqual(stored?.models, models)) {
      // An unchanged catalog is not rewritten just to advance the timestamp.
      if (!(await publish({ update: () => { selected = models; } }))) return;
      primed = undefined;
      if (forced) onForcedRefresh?.(change);
      return;
    }
    const persist = { models, checkedAt: candidate.checkedAt, etag: scope };
    let accepted: boolean;
    try {
      accepted = await publish({ persist, update });
    } catch (error) {
      // A forced replacement must stay replaced on the next restore. If Pi
      // cannot write it, leave both catalogs alone and surface the error.
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (forced || (code !== "EACCES" && code !== "EPERM" && code !== "EROFS")) throw error;
      accepted = await publish({ update });
    }
    if (!accepted) return;
    primed = undefined;
    if (forced) onForcedRefresh?.(change);
  };
  return provider;
}
