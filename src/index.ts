import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { refuselessProvider, type CatalogChange } from "./provider.ts";
import { CreditsReader, creditsText, estimateHold } from "./credits.ts";
import { registerThinking } from "./thinking.ts";

export default async function refuseless(pi: ExtensionAPI) {
  let forcedChange: CatalogChange | undefined;
  pi.registerProvider(await refuselessProvider((change) => { forcedChange = change; }));
  registerThinking(pi);
  const credits = new CreditsReader();
  let currentKey: string | undefined;
  async function refresh(ctx: ExtensionContext) {
    if (ctx.model?.provider !== "refuseless") {
      ctx.ui.setStatus("refuseless", undefined);
      return;
    }
    const key = await ctx.modelRegistry.getApiKeyForProvider("refuseless");
    if (key !== currentKey) {
      credits.clear();
      currentKey = key;
    }
    if (!key) {
      ctx.ui.setStatus("refuseless", undefined);
      return;
    }
    try {
      const c = await credits.read(key, ctx.signal);
      if (key !== currentKey) return;
      ctx.ui.setStatus(
        "refuseless",
        c
          ? `Refuseless $${c.available.toFixed(2)}`
          : "Refuseless credits unavailable",
      );
    } catch {
      ctx.ui.setStatus(
        "refuseless",
        credits.value
          ? `Refuseless $${credits.value.available.toFixed(2)} (stale)`
          : "Refuseless credits unavailable",
      );
    }
  }
  pi.on("session_start", async (_e, ctx) => {
    await refresh(ctx);
  });
  pi.on("model_select", async (_e, ctx) => {
    await refresh(ctx);
  });
  pi.on("turn_end", async (_e, ctx) => {
    await refresh(ctx);
  });
  pi.on("agent_start", async (_e, ctx) => {
    warned = false;
    await refresh(ctx);
  });
  let warned = false;
  let forcing: Promise<void> = Promise.resolve();
  async function forceRefresh(ctx: ExtensionContext) {
    if (process.env.PI_OFFLINE !== undefined) {
      ctx.ui.notify("Refuseless: catalog refresh requires an online session.", "warning");
      return;
    }
    forcedChange = undefined;
    const result = await ctx.modelRegistry.refresh({
      providers: ["refuseless"], force: true, signal: ctx.signal,
    });
    if (result.aborted) return;
    const error = result.errors.get("refuseless");
    // Set by the provider callback during the awaited refresh.
    const change = forcedChange as CatalogChange | undefined;
    // A JSON parse error can come from Pi's credential file and quote its contents.
    const reason = error && (error.name === "SyntaxError" ? "Pi could not parse a stored file." : error.message);
    if (change) {
      // Applied: report what changed, even if Pi failed a later step (e.g. its availability check).
      const after = error ? `\nPi then reported an error: ${reason}` : "";
      ctx.ui.notify(changeText(change) + after, change.removed.length || error ? "warning" : "info");
    } else if (error) ctx.ui.notify(`Refuseless catalog unchanged: ${reason}`, "error");
    // No change record means Pi superseded this refresh before it was applied.
    else ctx.ui.notify("Refuseless catalog refresh was superseded by another refresh and not applied; run /refuseless refresh again.", "warning");
  }
  pi.registerCommand("refuseless", {
    description: "Show Refuseless credits and prices; /refuseless refresh replaces the model catalog",
    async handler(args, ctx) {
      const key = await ctx.modelRegistry.getApiKeyForProvider("refuseless");
      if (!key) {
        credits.clear();
        currentKey = undefined;
        ctx.ui.setStatus("refuseless", undefined);
        ctx.ui.notify(
          "Refuseless: /login → Refuseless API key first.",
          "warning",
        );
        return;
      }
      if (args.trim() === "refresh") {
        // One forced refresh at a time, so each command reports its own result.
        const run = forcing.then(() => forceRefresh(ctx));
        forcing = run.catch(() => {});
        return run;
      }
      if (key !== currentKey) {
        credits.clear();
        currentKey = key;
      }
      try {
        const c = await credits.read(key, ctx.signal);
        if (key !== currentKey) return;
        if (c) {
          ctx.ui.notify(creditsText(c, ctx.model), "info");
          await refresh(ctx);
        } else
          ctx.ui.notify(
            "Refuseless credits read is rate-limited; try again shortly.",
            "warning",
          );
      } catch (error) {
        ctx.ui.notify((error as Error).message, "error");
      }
    },
  });
  pi.on("before_provider_request", (event, ctx) => {
    if (ctx.model?.provider !== "refuseless" || !credits.value || warned)
      return;
    const hold = estimateHold(
      event.payload as Record<string, unknown>,
      ctx.model,
    );
    if (credits.value.available < hold) {
      warned = true;
      ctx.ui.notify(
        `Refuseless: available $${credits.value.available.toFixed(2)} is below the estimated worst-case hold $${hold.toFixed(2)}. Reply may be cut short; check /refuseless or top up. This is an estimate, not a tokenizer (image tokens are unknown).`,
        "warning",
      );
    }
  });
  pi.on("message_end", (event, ctx) => {
    const m = event.message;
    if (
      m.role === "assistant" &&
      m.provider === "refuseless" &&
      m.stopReason === "error" &&
      /insufficient_credits|\b402\b/.test(m.errorMessage ?? "")
    ) {
      // The adapter already exposes HTTP status/code and SSE errors. Add actionable guidance only.
      ctx.ui.notify(
        "Refuseless insufficient_credits: top up at https://refuseless.com and check /refuseless.",
        "error",
      );
    }
  });
}

/** What a forced refresh did, named on screen so no model disappears silently. */
export function changeText(change: CatalogChange): string {
  const lines = [`Refuseless model catalog refreshed: ${change.count} model${change.count === 1 ? "" : "s"}.`];
  if (change.removed.length) lines.push(`Removed (no longer offered to this key): ${change.removed.join(", ")}`);
  if (change.added.length) lines.push(`Added: ${change.added.join(", ")}`);
  if (change.fallback)
    lines.push("Refuseless answered with its fallback list (its billing service is unreachable), so nothing was removed and known models kept their details.");
  if (change.unidentified)
    lines.push(`${change.unidentified} listed row${change.unidentified === 1 ? " has" : "s have"} no usable model ID, so nothing was removed.`);
  if (change.unreadable.length)
    lines.push(`Listed but unreadable by this version (last known details kept where available): ${change.unreadable.join(", ")}`);
  return lines.join("\n");
}
