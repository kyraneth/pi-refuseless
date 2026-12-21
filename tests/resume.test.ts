import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BASE_URL } from "../src/api.ts";
import * as adapter from "../src/provider.ts";
import { barrier, createRegistry, message, ok, registryFixture, row, scratch, target } from "./registry.ts";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function setup(warm = false) {
  const dir = await scratch();
  const account: { key?: string } = { key: "test-a" };
  if (warm) {
    const prior = await registryFixture(dir, () => account.key);
    await prior.start();
    await prior.emit("session_shutdown");
    vi.stubEnv("REFUSELESS_API_KEY", account.key);
  }
  const factory = vi.spyOn(adapter, "refuselessProvider");
  const h = await registryFixture(dir, () => account.key);
  const { catalogue } = factory.mock.results[0].value as ReturnType<typeof adapter.refuselessProvider>;
  // Core can skip without ever invoking Pi. Observe dispatch as well as the actual store.
  const run = catalogue.runCommand;
  const dispatch = vi.spyOn(catalogue, "runCommand");
  if (!warm) await h.start();
  expect(h.ids()).toEqual(["old"]);
  const send = vi.fn(async () => ok());
  async function mismatch() {
    vi.stubEnv("REFUSELESS_API_KEY", undefined);
    account.key = "test-b";
    h.vendor.answer = () => Response.json({ data: [row("b-only")] });
    const reply = await h.registry.streamSimple(h.registry.find("refuseless", "old")!,
      { messages: [message] }, { fetch: send }).result();
    expect(reply.stopReason).toBe("error");
    expect(send).not.toHaveBeenCalled();
  }
  return { ...h, dir, account, mismatch, catalogue, dispatch, run };
}

it.each(["logout", "return to A"])("background resume binds B before the watcher sees %s", async next => {
  const h = await setup();
  const lookup = barrier();
  const key = h.registry.getApiKeyForProvider.bind(h.registry);
  vi.spyOn(h.registry, "getApiKeyForProvider").mockImplementationOnce(async id => {
    await lookup.wait();
    return key(id);
  });
  await h.mismatch();
  await lookup.entered;
  try {
    await h.registry.refresh({ ...target, allowNetwork: true });
    expect(h.ids()).toEqual(["b-only"]);
    expect(h.catalogue.pendingInvalidation()).toBe("none");
    h.account.key = next === "logout" ? undefined : "test-a";
    h.vendor.answer = () => Response.json({ data: [row("a-fresh")] });
  } finally { lookup.release(); }
  await vi.waitFor(async () => {
    expect(h.ids()).toEqual(next === "logout" ? [] : ["a-fresh"]);
    if (next === "logout") expect(await h.stored()).toBeUndefined();
    else expect((await h.stored()).models.map((m: { id: string }) => m.id)).toEqual(["a-fresh"]);
    expect(h.catalogue.pendingInvalidation()).toBe("none");
  });
});

it.each(["logout", "already observed B", "return to A", "stay on B"])(
  "startup resumes the switch before reconciliation: %s", async next => {
  const h = await setup(true);
  const before = barrier(), published = barrier();
  const refresh = h.registry.refresh.bind(h.registry);
  vi.spyOn(h.registry, "refresh").mockImplementationOnce(async options => {
    await before.wait();
    const result = await refresh(options);
    await published.wait();
    return result;
  });
  const startup = h.start();
  await before.entered;
  let status: Promise<void> | undefined;
  try {
    await h.mismatch();
    if (next === "already observed B") {
      // Let the watcher observe B before Pi takes over. Its second cache
      // lookup proves the first one changed the watcher generation.
      const key = vi.spyOn(h.registry, "getApiKeyForProvider");
      status = h.command("");
      await vi.waitFor(() => expect(key.mock.calls.length).toBeGreaterThan(1));
    }
    before.release();
    await published.entered;
    expect(h.ids()).toEqual(["b-only"]);
    expect(h.catalogue.pendingInvalidation()).toBe("none");
    if (next === "logout") h.account.key = undefined;
    if (next === "return to A") {
      h.account.key = "test-a";
      h.vendor.answer = () => Response.json({ data: [row("a-fresh")] });
    }
    if (next === "stay on B") h.vendor.answer = () => new Response(null, { status: 503 });
  } finally { before.release(); published.release(); }
  await Promise.all([startup, status]);
  if (next === "logout") {
    expect(h.ids()).toEqual([]);
    expect(await h.stored()).toBeUndefined();
  } else if (next === "return to A") {
    expect(h.ids()).toEqual(["a-fresh"]);
  } else {
    expect(h.ids()).toEqual(["b-only"]);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.notes()).not.toMatch(/catalog key change:|save unverified|Old catalog clear: unknown/);
  }
});

it.each(["return to A", "stay on B offline"])("status after Pi independently refreshed B: %s", async next => {
  const h = await setup();
  h.account.key = "test-b";
  h.vendor.answer = () => Response.json({ data: [row("b-only")] });
  await h.registry.refresh({ ...target, allowNetwork: true });
  expect(h.ids()).toEqual(["b-only"]);
  const stored = await h.stored();
  h.ctx.model = h.registry.find("refuseless", "b-only");
  if (next === "return to A") {
    h.account.key = "test-a";
    h.vendor.answer = () => Response.json({ data: [row("a-fresh")] });
  } else vi.stubEnv("PI_OFFLINE", "1");
  await h.command("");
  if (next === "return to A") {
    expect(h.ids()).toEqual(["a-fresh"]);
    expect(h.notes()).not.toContain("b-only");
  } else {
    expect(h.ids()).toEqual(["b-only"]);
    expect(await h.stored()).toEqual(stored);
    expect(h.dispatch).not.toHaveBeenCalled();
  }
});

it("a missing installation secret at status does not establish a key change", async () => {
  const h = await setup();
  const stored = await h.stored();
  const invalidate = vi.spyOn(h.catalogue, "invalidate");
  // Only the isolated fixture's installation secret is removed.
  await unlink(join(h.dir, "pi-tether-core", "catalog-tag.key"));
  h.account.key = "test-b";
  expect(h.catalogue.checkAdmission({ baseUrl: BASE_URL, credential: h.account.key }))
    .toEqual({ admitted: false, reason: "unverified" });
  await h.command("");
  expect(invalidate).not.toHaveBeenCalled();
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.ids()).toEqual(["old"]);
  expect(await h.stored()).toEqual(stored);
  expect(h.notes()).not.toMatch(/key change|key changed/i);
});

it.each(["A", "logout"])("a lookup that captured %s before Pi verified B cannot clear B", async prior => {
  const h = await setup();
  if (prior === "logout") {
    h.account.key = undefined;
    await h.command("");
    expect(h.ids()).toEqual([]);
    expect(await h.stored()).toBeUndefined();
    h.dispatch.mockClear();
  }
  h.ui.notify.mockClear();
  const lookup = barrier();
  const key = h.registry.getApiKeyForProvider.bind(h.registry);
  vi.spyOn(h.registry, "getApiKeyForProvider").mockImplementationOnce(async id => {
    const captured = await key(id);
    await lookup.wait();
    return captured;
  });
  const status = h.command("");
  await lookup.entered;
  let stored;
  try {
    h.account.key = "test-b";
    h.vendor.answer = () => Response.json({ data: [row("b-only")] });
    await h.registry.refresh({ ...target, allowNetwork: true });
    expect(h.ids()).toEqual(["b-only"]);
    expect(h.catalogue.activeBinding()).toBeDefined();
    stored = await h.stored();
    expect(stored).toBeDefined();
    if (prior === "A") vi.stubEnv("PI_OFFLINE", "1");
    else h.vendor.answer = () => new Response(null, { status: 503 });
  } finally { lookup.release(); }
  await status;
  expect(h.ids()).toEqual(["b-only"]);
  expect(await h.stored()).toEqual(stored);
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.notes()).not.toContain("catalog key change:");
});

async function unseenSwitch() {
  const h = await setup();
  // Pi binds B independently. The next watcher read still sees A.
  h.account.key = "test-b";
  h.vendor.answer = () => Response.json({ data: [row("b-only")] });
  await h.registry.refresh({ ...target, allowNetwork: true });
  expect(h.ids()).toEqual(["b-only"]);
  h.account.key = "test-a";
  return h;
}

it("drains a new invalidation after Pi settled the previous one without a watcher tag change", async () => {
  const h = await unseenSwitch();
  const prepass = barrier();
  const refresh = h.registry.refresh.bind(h.registry);
  vi.spyOn(h.registry, "refresh").mockImplementationOnce(async options => {
    await prepass.wait();
    return refresh(options);
  });
  const status = h.command("");
  await prepass.entered;
  try {
    h.account.key = "test-b";
    h.vendor.answer = () => Response.json({ data: [row("b-rebound")] });
    await refresh({ ...target, allowNetwork: true });
    expect(h.ids()).toContain("b-rebound");
    expect(h.catalogue.pendingInvalidation()).toBe("none");
    h.account.key = "test-a";
    h.vendor.answer = () => Response.json({ data: [row("a-fresh")] });
  } finally { prepass.release(); }
  await status;
  expect((await h.dispatch.mock.results[0].value).receipt).toMatchObject({
    status: "skipped", reason: "nothingPending",
  });
  expect(h.catalogue.pendingInvalidation()).toBe("none");
  expect(h.ids()).toEqual(["a-fresh"]);
  expect((await h.stored()).models.map((m: { id: string }) => m.id)).toEqual(["a-fresh"]);
  expect(h.dispatch).toHaveBeenCalledTimes(2);
});

it("does not spin or dispatch again on status after the same rebind failed", async () => {
  const h = await unseenSwitch();
  const invalidate = vi.spyOn(h.catalogue, "invalidate");
  h.vendor.answer = () => new Response(null, { status: 503 });
  await h.command("");
  expect(h.catalogue.pendingInvalidation()).toBe("unowned");
  expect(await h.stored()).toBeUndefined();
  await h.command("");
  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(h.dispatch).toHaveBeenCalledTimes(1);
});

it("does not warn when Pi completes the pending change before the command enters its first hook", async () => {
  const h = await setup();
  const prepass = barrier();
  const refresh = h.registry.refresh.bind(h.registry);
  vi.spyOn(h.registry, "refresh").mockImplementationOnce(async options => {
    await prepass.wait();
    return refresh(options);
  });
  await h.mismatch();
  await prepass.entered;
  try {
    expect(h.catalogue.pendingInvalidation()).toBe("unowned");
    await refresh({ ...target, allowNetwork: true });
    expect(h.catalogue.pendingInvalidation()).toBe("none");
  } finally { prepass.release(); }
  await h.command("");
  const { receipt } = await h.dispatch.mock.results[0].value;
  expect(receipt).toMatchObject({ kind: "authChange", status: "skipped", reason: "nothingPending" });
  expect(h.notes()).not.toContain("catalog key change:");
  expect(h.ids()).toEqual(["b-only"]);
});

it.each(["same key", "new key"])("a forced refresh taking over an invalidation reports one completed change: %s", async scenario => {
  const h = await setup();
  // Invalidate at command entry, after the queue's last read of pending state.
  h.dispatch.mockImplementationOnce((intent, refresh) => {
    if (scenario === "new key") {
      h.account.key = "test-b";
      h.vendor.answer = vi.fn(() => new Response(null, { status: 503 }))
        .mockImplementationOnce(() => Response.json({ data: [row("b-only")] }));
    }
    h.catalogue.invalidate("switch");
    return h.run(intent, refresh);
  });
  await h.command();
  const { receipt } = await h.dispatch.mock.results[0].value;
  expect(receipt).toMatchObject({ kind: "authChange", resumed: true, status: "success" });
  expect(h.notes()).toContain("catalog key change: success");
  expect(h.dispatch).toHaveBeenCalledTimes(1);
  expect(h.ui.confirm).not.toHaveBeenCalled();
  expect(h.ids()).toEqual(scenario === "new key" ? ["b-only"] : ["old"]);
  expect(h.catalogue.pendingInvalidation()).toBe("none");
});

it("does not replay the previous session's reconcile or report its receipt after replacement", async () => {
  const h = await setup();
  const discovery = barrier();
  h.fetch.mockImplementationOnce(async () => {
    await discovery.wait();
    return Response.json({ data: [row("b-only")] });
  });
  await h.mismatch();
  await discovery.entered;
  const replacement = await createRegistry(h.dir, () => h.account.key);
  replacement.registerProvider(h.provider);
  const ui = { ...h.ui, notify: vi.fn(), setStatus: vi.fn() };
  h.ui.notify.mockClear();
  const start = h.emit("session_start", { reason: "new" }, { ...h.ctx, modelRegistry: replacement, ui });
  discovery.release();
  await start;
  expect(h.ids()).toEqual(["b-only"]);
  expect(h.dispatch).toHaveBeenCalledTimes(1);
  expect(h.ui.notify).not.toHaveBeenCalled();
  expect(ui.notify).not.toHaveBeenCalled();
});
