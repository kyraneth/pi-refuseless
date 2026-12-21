import { afterEach, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createCatalogProvider } from "pi-tether-core/catalog";
import { changeText, confirmOmissions } from "../src/index.ts";
import { createModels } from "@earendil-works/pi-ai";
import { BASE_URL } from "../src/api.ts";
import { catalogModels } from "../src/catalog.ts";
import { registryFixture, scratch, row, message, ok, target } from "./registry.ts";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("does not prime or self-compare before session_start and uses Pi’s operation-scoped key", async () => {
  const h = await registryFixture(await scratch(), () => "test-a");
  await h.registry.refresh({ ...target, allowNetwork: true });
  expect(h.fetch).not.toHaveBeenCalled();
  await h.start();
  expect(h.pi.registerProvider).toHaveBeenCalledTimes(1);
  expect(h.fetch).toHaveBeenCalledWith(`${BASE_URL}/models`, expect.objectContaining({
    method: "GET", headers: expect.any(Headers), signal: expect.any(AbortSignal), redirect: "error",
  }));
  expect((h.fetch.mock.calls[0][1].headers as Headers).get("authorization")).toBe("Bearer test-a");
  expect(h.ids()).toEqual(["old"]);
  await h.command();
  expect(h.notes()).toContain("refresh: success; storage unchanged");
  expect(h.notes()).not.toContain("test-a");
});

it("rejects an untagged legacy store and refuses a configured URL before discovery", async () => {
  const dir = await scratch();
  await writeFile(join(dir, "models-store.json"), JSON.stringify({ refuseless: { models: catalogModels([row("legacy")]) } }));
  const h = await registryFixture(dir, () => "test-a");
  expect(h.ids()).toEqual([]);
  expect(h.provider.refreshModelsAuth).toBe("configured");
  await h.overlay({ baseUrl: "https://override.invalid/v1" });
  await h.start();
  await h.command();
  expect(h.fetch).not.toHaveBeenCalled();
  expect(h.notes()).toContain("override refused");
  expect(h.notes()).not.toContain("override.invalid");
});

it("restores verified rows with Pi's phase key before any new discovery", async () => {
  const dir = await scratch();
  const first = await registryFixture(dir, () => "test-a");
  await first.start();
  vi.stubEnv("PI_OFFLINE", "1");
  const h = await registryFixture(dir, () => "test-a");
  await h.start();
  const restored = h.registry.find("refuseless", "old")!;
  expect(restored.label).toBeUndefined();
  vi.stubEnv("PI_OFFLINE", undefined);
  const send = vi.fn(async () => ok());
  const reply = await h.registry.streamSimple(restored, { messages: [message] }, { fetch: send }).result();
  expect(reply.stopReason).toBe("stop");
  expect(send).toHaveBeenCalledTimes(1);
  expect(h.fetch).not.toHaveBeenCalled();
});

it.each(["test-b", undefined])("a stale selection without live confirmation never grants spend (%s)", async key => {
  const dir = await scratch();
  const first = await registryFixture(dir, () => "test-a");
  await first.start();
  await first.registry.refresh({ ...target, allowNetwork: true });
  expect(first.ids()).toEqual(["old"]);
  vi.stubEnv("PI_OFFLINE", "1");
  const h = await registryFixture(dir, () => key);
  await h.start();
  // A stale Pi selection can outlive the provider's list. Whether or not
  // restored rows are visible, they must never be treated as verified.
  const restored = h.registry.find("refuseless", "old");
  if (key) expect(restored).toBeUndefined();
  else expect(restored?.label).toContain("unverified; live check required");
  const model = restored ?? first.registry.find("refuseless", "old")!;
  h.vendor.answer = () => Response.json({ data: [] });
  const send = vi.fn(async () => Response.json({}, { status: 403 }));
  // Pi converts a synchronous credential refusal by the provider's guard to
  // a terminal stream error before the adapter transport can be called.
  const result = await h.registry.streamSimple(model, { messages: [message] }, {
    apiKey: key ?? "test-b", fetch: send,
  }).result();
  expect(send).not.toHaveBeenCalled();
  expect(result.stopReason).toBe("error");
  expect(h.fetch).not.toHaveBeenCalled();
  h.ctx.model = model;
  await h.command("");
  expect(h.notes()).toContain(restored ? "binding provisional" : "binding unverified");
  expect(h.notes()).not.toContain("USD / 1M");
  expect(h.notes()).not.toContain("binding verified");
});

it("resolves env-only discovery through Pi and persists no credential", async () => {
  const dir = await scratch();
  vi.stubEnv("REFUSELESS_API_KEY", "synthetic-env");
  const h = await registryFixture(dir, () => undefined);
  await h.start();
  expect(h.ids()).toEqual(["old"]);
  expect(JSON.stringify(await h.stored())).not.toContain("synthetic-env");
  expect(h.fetch.mock.calls[0][1].headers).toBeInstanceOf(Headers);
  expect(new Headers(h.fetch.mock.calls[0][1].headers).get("authorization") === "Bearer synthetic-env").toBe(true);
});

it.each([true, false])("asks once for a partial receipt; Pi phase key available at confirmation: %s", async witnessed => {
  // Refuseless has no safe partial source yet. Generate the receipt through
  // real core and Pi, without making a vendor fallback eligible for consent.
  await scratch();
  let key: string | undefined = "test-a";
  const models = createModels({ credentials: {
    read: async () => key ? { type: "api_key", key } : undefined, list: async () => [], modify: vi.fn(), delete: vi.fn(),
  } });
  let partial = false;
  const query = vi.fn(async () => ({
    reply: { kind: "ok" as const, complete: !partial, rows: catalogModels([row(partial ? "new" : "old")]) },
  }));
  const catalogue = createCatalogProvider<"refuseless">({
    id: "refuseless", api: "refuseless", baseUrl: BASE_URL,
    auth: { apiKey: { name: "test", check: async () => ({ type: "api_key" }), resolve: async () => undefined } },
    credentialScope: { vendorAttestsIdentity: false }, stream: vi.fn(), streamSimple: vi.fn(),
    readback: () => ({ rows: models.getModels(), baseUrl: BASE_URL }), query,
  });
  models.setProvider(catalogue.provider);
  const online = () => models.refresh({ ...target, allowNetwork: true, force: true });
  await online();
  partial = true;
  const { receipt } = await catalogue.runCommand({ kind: "refresh" }, online);
  expect(receipt.omittedUnconfirmed).toEqual(["old"]);
  const confirm = vi.fn().mockResolvedValue(true);
  if (!witnessed) key = undefined;
  const retire = vi.fn(async () => {
    const { receipt: result } = await catalogue.runCommand({ kind: "confirmRetirement", receipt },
      () => models.refresh({ ...target, allowNetwork: false }));
    if (witnessed) {
      expect(result.status).toBe("success");
      expect(result.reason).toBe("confirmed");
      expect(result.removedIds).toEqual(["old"]);
      expect(changeText(result)).toContain("Removed (no longer offered to this key): old");
      return;
    }
    expect(result.reason).toBe("scopeUnavailable");
    expect(changeText(result)).not.toContain("Removed");
    expect(changeText(result)).toContain("key could not be verified");
  });
  await confirmOmissions({ hasUI: false, ui: { confirm } } as any, receipt, retire);
  expect(confirm).not.toHaveBeenCalled();
  await confirmOmissions({ hasUI: true, ui: { confirm } } as any, receipt, retire);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(confirm.mock.calls[0][1]).toContain("old");
  expect(retire).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledTimes(2);
  expect(models.getModels().map(m => m.id)).toEqual(witnessed ? ["new"] : ["new", "old"]);
});

it("an unsafe catalog store is reported once at startup, not once per refresh phase", async () => {
  // Live finding (2026-12-20): with core's private root under group-writable folders, startup
  // showed "Unsafe local catalog storage" four times.
  const dir = await scratch();
  const { chmod, mkdir } = await import("node:fs/promises");
  const unsafe = join(dir, "shared");
  await mkdir(unsafe, { mode: 0o775 });
  await chmod(unsafe, 0o775);
  vi.stubEnv("XDG_DATA_HOME", unsafe);
  const h = await registryFixture(dir, () => "test-a");
  await h.start();
  await h.registry.refresh({ ...target, allowNetwork: true });
  const warnings = h.notes().split("Unsafe local catalog storage").length - 1;
  expect(warnings).toBe(1);
  expect(h.ids()).toEqual([]);
});

it("says saved only for a success; a failed or skipped key change names the withdrawn catalog", () => {
  // Live (2026-12-20, core 4b2ef01): a failed key change read "key change: failed; saved."
  const base = { kind: "authChange", reason: "unavailable", removedIds: [], omittedUnconfirmed: [] } as const;
  const failed = changeText({ ...base, status: "failed", durability: "committed", clear: "committed" } as any);
  expect(failed).toContain("key change: failed; previous key's catalog withdrawn until a successful re-check.");
  expect(failed).not.toContain("saved");
  const skipped = changeText({ ...base, status: "skipped", durability: "committed", clear: "committed" } as any);
  expect(skipped).toContain("key change: not re-checked (no key, or offline); previous key's catalog withdrawn");
  expect(changeText({ ...base, kind: "refresh", status: "success", durability: "committed" } as any)).toContain("refresh: success; saved.");
});
