import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { CatalogReceipt } from "pi-tether-core/catalog";
import { BASE_URL } from "./api.ts";
import { refuselessProvider } from "./provider.ts";
import { estimateHold, holdFor } from "./credits.ts";
import { countTokens, hasImages } from "./count.ts";
import { registerAllowanceSurfaces } from "pi-tether-core/allowance";
import {
  PROVIDER,
  createRefuselessAllowance,
  creditsText,
  creditsView,
  footerText,
  preflightText,
  comparable,
  unlessAborted,
  type CreditsView,
} from "./allowance.ts";
import { registerThinking } from "./thinking.ts";
import { registerTetherUsage } from "pi-tether-core/usage";
import { codeIn, meaningOf } from "./errors.ts";
import type { Terminal } from "./retry.ts";

/** Whether input tokens cost anything on this model, so a count could change its hold. */
const pricedInput = (model: { cost: { input: number; tiers?: { input: number }[] } }) =>
  model.cost.input > 0 || (model.cost.tiers ?? []).some((tier) => tier.input > 0);

export default function refuseless(pi: ExtensionAPI) {
  // Journal each request's throttle notices and terminal error (pi-tether-core), and turn usage.
  const usage = registerTetherUsage(pi, PROVIDER);
  /**
   * A failed reply's typed advice, keyed by the reply itself: Pi hands message_end the same
   * object, and a reply that never reaches message_end (a direct complete() call) is collected
   * with it.
   */
  const advice = new WeakMap<object, Terminal>();
  // Pi's registry and UI from the latest event or command, so the reader can find the key Pi
  // uses whichever model is selected (the shared /tether-usage and provider_allowance need it too).
  let registry: ExtensionContext["modelRegistry"] | undefined;
  let lastCtx: ExtensionContext | undefined;
  const bind = (ctx: ExtensionContext) => { registry = ctx.modelRegistry; lastCtx = ctx; };
  let session: { registry: ExtensionContext["modelRegistry"] } | undefined;
  const key = () => registry?.getApiKeyForProvider(PROVIDER);
  // A background warning is shown once, not once per refresh phase or retry; it shows again
  // after something changes (another warning, a session start or a command's own receipt).
  let lastWarning: string | undefined;
  function warn(text: string) {
    if (text === lastWarning) return;
    lastWarning = text;
    try { lastCtx?.ui.notify(`Refuseless catalog: ${text}`, "warning"); } catch { /* UI may have closed */ }
  }
  const { catalogue, provider, defaultLevel, endSession, withPickerHints, bindingFence } = refuselessProvider({
    warn, recorder: () => usage,
    onSendMismatch: () => requestRebind(true),
    onTerminal: (message, terminal) => advice.set(message, terminal),
    readback: () => session && ({
      rows: session.registry.getAll(), baseUrl: session.registry.getProvider(PROVIDER)?.baseUrl,
    }),
    onNotice({ reason, failure }) {
      const text = explanations[reason] ?? (failure && failures[failure]);
      if (text) warn(text);
    },
  });
  pi.registerProvider(provider);
  // Pi supersedes any refresh already running for this provider. All adapter
  // refreshes (including a confirmation) therefore share one serial queue.
  let tail = Promise.resolve();
  let draining = false;
  let rebindRequests = 0;
  const allowance = createRefuselessAllowance(pi, key, (credential, change) => {
    // Pi can bind a different key between watcher reads. The allowance tag
    // tracks credits, not which key the catalog currently belongs to.
    const admission = catalogue.checkAdmission({ baseUrl: BASE_URL, credential });
    if (!admission.admitted && admission.reason === "scopeMismatch" && (catalogue.activeBinding() || change)) {
      catalogue.invalidate(credential ? "switch" : "logout");
      requestRebind();
    } else if (change && lastCtx) {
      // Even if Pi already bound this key, the old credits no longer apply.
      paint(lastCtx, undefined);
    }
  }, bindingFence);

  function requestRebind(clear = false) {
    rebindRequests++;
    const ctx = lastCtx;
    if (ctx) paint(ctx, undefined, clear || draining);
    if (!draining && ctx?.modelRegistry.refresh) void enqueue(ctx);
  }

  async function reconcile(ctx: ExtensionContext, current: () => boolean) {
    draining = true;
    try {
      await cached();
      while (current() && catalogue.pendingInvalidation() !== "none") {
        const version = allowance.version();
        const requests = rebindRequests;
        const receipt = await run(ctx, { kind: "authChange" }, allowance.keyed() && !offline());
        if (!current()) return;
        // Pi may have completed the old request and bound another key.
        // Rechecking can invalidate it even with an unchanged credits tag.
        await withCurrent(view => { if (current()) paint(ctx, view); });
        if (requests !== rebindRequests || version !== allowance.version()) continue;
        // A failed discovery or offline clear can stay pending for a later
        // refresh. Don't spin on the same error or an aborted session.
        if (ctx.signal?.aborted || (receipt.status !== "success" &&
            receipt.status !== "superseded" && receipt.status !== "cancelled")) return;
      }
    } finally { draining = false; }
  }

  function enqueue(ctx: ExtensionContext, work?: (current: () => boolean) => Promise<void>) {
    const owner = session;
    const current = () => owner === session && owner?.registry === ctx.modelRegistry;
    const task = tail.then(async () => {
      if (!current()) return;
      await reconcile(ctx, current);
      if (!work || !current()) return;
      try { await work(current); }
      finally { if (current()) await reconcile(ctx, current); }
    });
    tail = task.catch(() => { if (current()) warn("Could not verify the catalog change."); });
    return task;
  }
  const target = { provider: PROVIDER };
  /** Shows a reading for the key in use, only while a Refuseless model is selected (read live). */
  function paint(ctx: ExtensionContext, view: CreditsView | undefined, clear = false) {
    try {
      const shown = !clear && ctx.model?.provider === PROVIDER && allowance.keyed();
      ctx.ui.setStatus(PROVIDER, shown ? footerText(view) : undefined);
    } catch {
      // A context from a replaced session can no longer paint; the new session paints its own.
    }
  }
  /**
   * Hands `use` the reader's newest reading for the key in use, in the same synchronous step
   * as checking that no other key (or a logout) was observed during the cache read; otherwise
   * reads the cache again. Cache reads make no vendor request.
   */
  async function withCurrent<T>(use: (view: CreditsView | undefined) => T): Promise<T> {
    for (;;) {
      const before = allowance.version();
      const view = creditsView(await allowance.reader.read(target, false));
      if (allowance.version() === before) return use(view);
    }
  }
  /** Reconciles the reader with the key in use (a changed key clears the footer). */
  const cached = () => withCurrent(() => undefined);
  /** Updates the footer in the background, so a slow read never holds a turn hook. */
  function footer(ctx: ExtensionContext): Promise<void> {
    bind(ctx);
    if (ctx.model?.provider !== PROVIDER) {
      ctx.ui.setStatus(PROVIDER, undefined);
      return Promise.resolve();
    }
    return (async () => {
      // Turns can end faster than Refuseless allows reads; between slots the cache is shown.
      if (allowance.due()) await allowance.reader.read(target, true);
      await withCurrent((view) => paint(ctx, view));
    })().catch(() => {});
  }
  pi.on("session_start", async (_e, ctx) => {
    lastWarning = undefined;
    session = { registry: ctx.modelRegistry };
    void footer(ctx);
    // Registration and Pi's early cache pass precede usable registry readback.
    // Reconcile through Pi after binding; this is never a retirement command.
    if (!ctx.modelRegistry.refresh) return;
    try {
      await enqueue(ctx, async current => {
        const result = await withPickerHints(() => ctx.modelRegistry.refresh({
          providers: [PROVIDER], allowNetwork: !offline(), signal: ctx.signal,
        }), result => !result.aborted && !result.errors.has(PROVIDER));
        if (current() && result.errors.has(PROVIDER)) warn("Pi could not refresh this provider.");
      });
    } catch { warn("Pi could not read this provider."); }
  });
  pi.on("session_shutdown", () => {
    endSession();
    session = registry = lastCtx = undefined;
  });
  registerThinking(pi, defaultLevel);
  pi.on("model_select", (_e, ctx) => {
    void footer(ctx);
  });
  pi.on("turn_end", (_e, ctx) => {
    void footer(ctx);
  });
  pi.on("agent_start", (_e, ctx) => {
    warned = false;
    void footer(ctx);
  });
  let warned = false;
  async function run(ctx: ExtensionContext, intent: Parameters<typeof catalogue.runCommand>[0], online: boolean) {
    const owner = session;
    const { receipt, result } = await withPickerHints(
      () => catalogue.runCommand(intent, () => ctx.modelRegistry.refresh({
        providers: [PROVIDER], signal: ctx.signal, allowNetwork: online, force: online,
      })),
      ({ receipt, result }) => receipt.status === "success" && !result?.errors.has(PROVIDER),
    );
    // An explicit command still reports its own outcome to the caller on
    // shutdown. A background reconcile belongs only to its original session.
    if (owner !== session && intent.kind === "authChange") return receipt;
    if (receipt.status === "skipped" && receipt.reason === "nothingPending") return receipt;
    const failed = result?.errors.has(PROVIDER);
    lastWarning = undefined; // the receipt states the current outcome itself
    try {
      ctx.ui.notify(changeText(receipt, !!failed),
        failed || receipt.status !== "success" || receipt.removedIds.length ? "warning" : "info");
    } catch { /* UI may have closed; the receipt is still returned */ }
    return receipt;
  }
  function loggedOut(ctx: ExtensionContext) {
    ctx.ui.setStatus(PROVIDER, undefined);
    ctx.ui.notify(`Refuseless: /login → Refuseless API key first.\n${state()}`, "warning");
  }
  async function forceRefresh(ctx: ExtensionContext, current: () => boolean) {
    if (!allowance.keyed()) return loggedOut(ctx);
    if (offline()) {
      ctx.ui.notify("Refuseless: catalog refresh requires an online session.", "warning");
      return;
    }
    const receipt = await run(ctx, { kind: "refresh" }, true);
    // Core may have used this refresh to resume an interrupted auth change.
    // Its receipt already describes the rebind, not a retirement proposal.
    if (!current() || receipt.resumed) return;
    await confirmOmissions(ctx, receipt, async () => {
      await cached();
      if (current() && catalogue.pendingInvalidation() === "none")
        await run(ctx, { kind: "confirmRetirement", receipt }, false);
    });
  }
  // A retained selection can belong to a different key or price list.
  function verifiedRow(id: string) {
    return catalogue.activeBinding() ? catalogue.provider.getModels().find(m => m.id === id) : undefined;
  }
  function state() {
    const overlay = catalogue.overlay();
    const rows = catalogue.provider.getModels();
    const binding = catalogue.activeBinding() ? "verified" : rows.length ? "provisional" : "unverified";
    const cause = overlay.status === "refused" && overlay.cause === "readback" ? " (readback unavailable)" : "";
    return `Catalog: ${rows.length} models; binding ${binding}; overlay ${overlay.status}${cause}.`;
  }
  pi.registerCommand("refuseless", {
    description: "Show Refuseless credits and prices; /refuseless refresh checks for model changes",
    async handler(args, ctx) {
      bind(ctx);
      if (args.trim() === "refresh") return enqueue(ctx, current => forceRefresh(ctx, current));
      await cached();
      await tail;
      if (!allowance.keyed()) return loggedOut(ctx);
      const result = await allowance.reader.read(target, true, ctx.signal);
      // Show only what is still the reading for the key in use after the read: the footer and
      // this message use the same revalidated view, in the same step as the check.
      await withCurrent((view) => {
        paint(ctx, view);
        if (view) {
          const plain = view.current && !view.refreshFailed && view.uncertainty.length === 0;
          const status = state();
          const selected = ctx.model;
          const current = selected?.provider !== PROVIDER ? selected : verifiedRow(selected.id) ?? null;
          ctx.ui.notify(`${creditsText(view, current)}\n${status}`, plain ? "info" : "warning");
        } else {
          const reason = creditsView(result)
            ? "the key changed during the read; run /refuseless again"
            : (result.lastAttempt?.reason ?? "unknown").replace(/_/g, " ");
          ctx.ui.notify(`Refuseless credits unavailable (${reason}).\n${state()}`, "warning");
        }
      });
    },
  });
  pi.on("before_provider_request", async (event, ctx) => {
    const model = ctx.model;
    if (model?.provider !== PROVIDER || warned) return;
    bind(ctx);
    // This request's own cancel, captured once: Pi's live ctx.signal can move on to the next turn.
    const signal = ctx.signal;
    const payload = event.payload as Record<string, unknown>;
    if (signal?.aborted || (payload.model !== undefined && payload.model !== model.id)) return;
    // The selection identifies a row, not a price. Keep this request on the
    // same verified binding and publication through the count and warning.
    const stillBound = bindingFence();
    const quote = await unlessAborted(withCurrent(view => {
      if (!comparable(view) || !stillBound()) return;
      const row = verifiedRow(model.id);
      if (!row) return;
      const estimate = estimateHold(payload, row);
      if (estimate === undefined) return;
      const canCount = pricedInput(row);
      if (!preflightText(view, estimate) && !(canCount && hasImages(payload))) return;
      return { row, estimate, canCount };
    }), signal);
    if (!quote) return;
    const { row, estimate, canCount } = quote;
    const current = () => !warned && !signal?.aborted && stillBound() && verifiedRow(model.id) === row;
    if (!current()) return;
    // A refused lookup is not a failed count: neither send the prompt nor
    // warn from the estimate. Only the watcher can initiate reconciliation.
    const result = await allowance.send(async credential => {
      if (!current() || !catalogue.checkAdmission({ baseUrl: BASE_URL, credential }).admitted) return;
      return { tokens: canCount ? await countTokens(payload, credential, signal) : undefined };
    }, signal);
    if (!result || !current()) return;
    const hold = result.tokens === undefined ? estimate : holdFor(result.tokens, payload, row);
    await unlessAborted(withCurrent(view => {
      if (!current()) return;
      const text = preflightText(view, hold, result.tokens !== undefined);
      if (text) {
        warned = true;
        ctx.ui.notify(text, "warning");
      }
    }), signal);
  });
  pi.on("message_end", (event, ctx) => {
    const m = event.message;
    if (m.role !== "assistant" || m.provider !== PROVIDER || m.stopReason !== "error") return;
    // Another extension may have replaced the reply; then only Pi's error text is left to read.
    const terminal = advice.get(m);
    if (terminal?.status === 404 && terminal.code === "model_not_found") return; // already on the reply
    // Pi already shows the HTTP status and error; add the advice for Refuseless's actual code.
    // A recorded terminal's code is final (null when Refuseless sent none it documents).
    const code = terminal ? terminal.code : codeIn(m.errorMessage);
    const help = terminal?.help || (code ? meaningOf(null, code).help : "");
    if (!help || !code) return;
    const resets = terminal?.resetsAt ? ` Resets ${new Date(terminal.resetsAt).toISOString()}.` : "";
    ctx.ui.notify(`Refuseless ${code}: ${help}${resets}`, "error");
  });
  // Shared /tether-usage command and provider_allowance tool (pi-tether-core), last in the factory.
  registerAllowanceSurfaces(pi);
}

const offline = () => process.env.PI_OFFLINE !== undefined || process.argv.includes("--offline");
type Receipt = CatalogReceipt<"refuseless">;
const explanations: Partial<Record<Receipt["reason"], string>> = {
  writeDenied: "Pi denied the store write.", storeFailed: "Pi could not save the catalog.",
  memoryOnly: "Changes are in memory only.", unknownDurability: "The store write could not be verified.",
  retirementPending: "Omitted models retained pending confirmation.",
  overlay: "Provider overrides refused. Remove the Refuseless entry from models.json.",
  readbackFailed: "Pi registry readback unavailable.", unsafeStorage: "Unsafe local catalog storage.",
  scopeUnavailable: "The catalog key could not be verified. No spend authorized.",
  rejectedEntry: "Pi's stored catalog was rejected.", preHookFailed: "Pi failed before the provider could refresh.",
  signedOut: "The key was rejected.", conflict: "The stored catalog changed.", invalidConsent: "Confirmation is stale.",
  mismatch: "The key changed.", unverified: "Key not verified.",
};
const failures: Record<string, string> = {
  invalidReply: "Catalog reply or key evidence rejected.", unavailable: "Discovery unavailable.",
  timeout: "Discovery timed out.", conflictingScope: "Provider route refused.",
};

/** Confirmation is a separate, one-use offline operation, never a retry. */
export async function confirmOmissions(ctx: ExtensionContext, receipt: Receipt, confirm: () => Promise<void>) {
  if (receipt.status !== "success" || !receipt.omittedUnconfirmed.length || !ctx.hasUI || ctx.signal?.aborted) return;
  const accepted = await ctx.ui.confirm("Retire omitted Refuseless models?",
    `Not in the latest list: ${receipt.omittedUnconfirmed.join(", ")}. Remove them?`, { signal: ctx.signal });
  if (accepted && !ctx.signal?.aborted) await confirm();
}

export function changeText(r: Receipt, providerError = false): string {
  const operation = { refresh: "refresh", authChange: "key change", confirmRetirement: "retirement" }[r.kind];
  const status = r.status === "readbackFailed" ? "readback unavailable" : r.status === "overlay" ? "override refused"
    : r.status === "skipped" ? "not re-checked (no key, or offline)" : r.status;
  // Durability is what this attempt persisted. "Saved" only for a success; after a failed or
  // skipped key change, a committed clear means the previous key's catalog was withdrawn.
  const withdrawn = r.status !== "success" && r.clear === "committed";
  const durability = withdrawn ? "previous key's catalog withdrawn until a successful re-check"
    : { committed: r.status === "success" ? "saved" : "storage updated", unchanged: "storage unchanged",
      "memory-only": "in memory only", unknown: "save unverified" }[r.durability];
  const lines = [`Refuseless catalog ${operation}: ${status}; ${durability}.`];
  if (r.clear && !withdrawn) lines.push(`Old catalog clear: ${r.clear === "notStarted" ? "not started" : r.clear}.`);
  if (providerError) lines.push("Pi reported a provider error.");
  if (explanations[r.reason]) lines.push(explanations[r.reason]!);
  if (r.status === "success") {
    const rows = r.candidate?.rows ?? [];
    const old = new Set(r.baseline?.rows.map(row => row.id));
    const added = rows.map(row => row.id).filter(id => !old.has(id));
    lines.push(`${rows.length} model${rows.length === 1 ? "" : "s"}.`);
    if (added.length && r.kind !== "confirmRetirement") lines.push(`Added: ${added.join(", ")}`);
    if (r.removedIds.length) lines.push(`Removed (no longer offered to this key): ${r.removedIds.join(", ")}`);
    if (r.omittedUnconfirmed.length) lines.push(`Omitted but retained: ${r.omittedUnconfirmed.join(", ")}`);
  }
  return lines.join("\n");
}
