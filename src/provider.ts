import { createProvider, hasApi, type ApiKeyAuth, type Model, type RefreshModelsContext } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { BASE_URL, USER_AGENT, getJson } from "./api.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { catalogModels, type Entry } from "./catalog.ts";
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
async function fetchCatalog(key: string, signal?: AbortSignal, baseUrl = BASE_URL) {
  const body = (await getJson("/models", key, signal, baseUrl)) as { data?: Entry[] } | undefined;
  if (!Array.isArray(body?.data))
    throw new Error("Refuseless catalog response has no data array.");
  const models = catalogModels(body.data);
  const ids = new Set(models.map(({ id }) => id));
  if (!models.length || ids.size !== body.data.length)
    throw new Error("Refuseless catalog response is empty, malformed or has duplicate model IDs.");
  return { models, ids, checkedAt: Date.now() };
}

const providerId = "refuseless";

function ownModels(models: NonNullable<RefreshModelsContext["stored"]>["models"]) {
  return models.filter((model): model is Model<"openai-completions"> =>
    model?.provider === providerId && typeof model.id === "string" && hasApi(model, "openai-completions"),
  );
}

async function readStartupModels(agentDir: string) {
  try {
    // Pi can reach model selection without invoking refreshModels. Seed selection
    // from its existing snapshot; a concurrent in-place write can make this read
    // fail, so Pi's locked restore still runs normally. Never write this file here.
    const file = await readFile(join(agentDir, "models-store.json"), "utf8");
    const entry = JSON.parse(file.replace(/^\uFEFF/, ""))?.[providerId];
    return Array.isArray(entry?.models) ? ownModels(entry.models) : [];
  } catch {
    return [];
  }
}

export async function refuselessProvider() {
  const agentDir = getAgentDir();
  const startupModels = await readStartupModels(agentDir);
  // Stage discovery in the awaited factory, with only the selected directory's
  // credential or environment fallback. Pi still owns publication and storage.
  let key = process.env.REFUSELESS_API_KEY?.trim();
  try {
    const stored = JSON.parse(
      await readFile(join(agentDir, "auth.json"), "utf8"),
    ).refuseless;
    if (stored?.type === "api_key" && typeof stored.key === "string")
      key = stored.key.trim() || key;
  } catch {
    /* Pi reports credential-store errors; an explicit env fallback still works. */
  }
  let primed: Awaited<ReturnType<typeof fetchCatalog>> | undefined;
  if (
    key &&
    !["1", "true", "yes"].includes(
      (process.env.PI_OFFLINE ?? "").toLowerCase(),
    ) &&
    !process.argv.includes("--offline")
  ) {
    try {
      primed = await fetchCatalog(key);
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
  let selected: ReturnType<typeof provider.getModels> = startupModels.length ? startupModels : primed?.models ?? [];
  provider.getModels = provider.getAllModels = () => selected;
  provider.refreshModels = async (context) => {
    const { stored, publish, signal, allowNetwork, credential } = context;
    if (signal.aborted) return;
    if (stored) {
      // A later restore must not shrink a catalog already in use in this process.
      const known = new Map(selected.map((model) => [model.id, model]));
      for (const model of ownModels(stored.models)) known.set(model.id, model);
      if (!(await publish({ update: () => { selected = [...known.values()]; } })))
        return;
    }

    const fromPrime = !allowNetwork;
    const key = credential?.type === "api_key" ? credential.key : undefined;
    const candidate = fromPrime
      ? primed
      : key ? await fetchCatalog(key, signal, context.baseUrl) : undefined;
    if (!candidate || signal.aborted) return;
    if (fromPrime && (stored?.checkedAt ?? 0) > candidate.checkedAt) return;
    // Only an explicit network refresh can treat a validated smaller list as authoritative.
    const forced = allowNetwork && context.force === true;
    if (!forced && selected.some(({ id }) => !candidate.ids.has(id))) {
      if (fromPrime) {
        primed = undefined;
        return;
      }
      throw new Error("Refuseless catalog response is missing previously known models.");
    }

    const { models, checkedAt } = candidate;
    if (fromPrime && stored && isDeepStrictEqual(stored.models, models)) {
      // Warm starts do not contend for a write just to advance the timestamp.
      primed = undefined;
      return;
    }
    const update = () => { selected = models; };
    let accepted: boolean;
    try {
      accepted = await publish({ persist: { models, checkedAt }, update });
    } catch (error) {
      // A forced replacement must stay replaced on the next restore. If Pi
      // cannot write it, leave both catalogs alone and surface the error.
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (forced || (code !== "EACCES" && code !== "EPERM" && code !== "EROFS")) throw error;
      accepted = await publish({ update });
    }
    if (accepted) primed = undefined;
  };
  return provider;
}
