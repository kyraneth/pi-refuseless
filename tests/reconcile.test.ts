import { afterEach, expect, it, vi } from "vitest";
import { barrier, message, ok, registryFixture, row, scratch } from "./registry.ts";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function start() {
  const account: { key?: string } = { key: "test-a" };
  const h = await registryFixture(await scratch(), () => account.key);
  await h.start();
  expect(h.ids()).toEqual(["old"]);
  const send = vi.fn(async () => ok());
  const attempt = (id: string) => h.registry.streamSimple(h.registry.find("refuseless", id)!,
    { messages: [message] }, { fetch: send }).result();
  const refresh = h.registry.refresh.bind(h.registry);
  let active = false, overlap = false;
  const calls = vi.spyOn(h.registry, "refresh").mockImplementation(async options => {
    if (active) overlap = true;
    active = true;
    try { return await refresh(options); }
    finally { active = false; }
  });
  return { ...h, account, send, attempt, calls, overlapped: () => overlap };
}

it("reconciles a send mismatch while the previous key change is unwinding", async () => {
  const h = await start();
  const published = barrier();
  const auth = h.provider.auth.apiKey!;
  const check = auth.check!.bind(auth);
  // Pi checks availability again after the network phase has published B.
  vi.spyOn(auth as { check: typeof check }, "check").mockImplementation(async input => {
    if (h.ids().includes("b-only")) await published.wait();
    return check(input);
  });
  h.account.key = "test-b";
  h.vendor.answer = () => Response.json({ data: [row("b-only")] });
  const status = h.command("");
  await published.entered;
  try {
    h.account.key = "test-c";
    h.vendor.answer = () => Response.json({ data: [row("c-only")] });
    expect((await h.attempt("b-only")).stopReason).toBe("error");
    expect(h.send).not.toHaveBeenCalled();
  } finally { published.release(); }
  await status;
  expect(h.ids()).toEqual(["c-only"]);
  expect(h.calls).toHaveBeenCalledTimes(2);
  expect(h.overlapped()).toBe(false);
  expect((await h.attempt("c-only")).stopReason).toBe("stop");
});

it.each([undefined, "test-c"])("re-observes the credential after send-triggered discovery changes to %s", async next => {
  const h = await start();
  const discovery = barrier();
  h.fetch.mockImplementationOnce(async () => {
    await discovery.wait();
    return Response.json({ data: [row("b-only")] });
  });
  h.account.key = "test-b";
  expect((await h.attempt("old")).stopReason).toBe("error");
  expect(h.send).not.toHaveBeenCalled();
  await discovery.entered;
  h.account.key = next;
  h.vendor.answer = () => Response.json({ data: [row("c-only")] });
  discovery.release();
  // No later command or event should be needed to withdraw B and settle.
  await vi.waitFor(() => expect(h.notes().match(/catalog key change:/g)).toHaveLength(2));
  expect(h.ids()).toEqual(next ? ["c-only"] : []);
  expect(h.calls).toHaveBeenCalledTimes(2);
  expect(h.overlapped()).toBe(false);
  if (!next) {
    expect(await h.stored()).toBeUndefined();
    h.ui.notify.mockClear();
    await h.command("");
    expect(h.notes()).not.toContain("binding verified");
    expect(h.notes()).toContain("/login");
  }
});

it("queues a second forced refresh behind the key change discovered during the first", async () => {
  const h = await start();
  const discovery = barrier();
  h.fetch.mockImplementationOnce(async () => {
    await discovery.wait();
    return Response.json({ data: [row("a-updated")] });
  });
  const first = h.command();
  await discovery.entered;
  const second = h.command();
  h.account.key = "test-b";
  h.vendor.answer = () => Response.json({ data: [row("b-only")] });
  discovery.release();
  await Promise.all([first, second]);
  expect(h.ids()).toEqual(["b-only"]);
  expect(h.overlapped()).toBe(false);
  expect(h.calls).toHaveBeenCalledTimes(3);
  expect(h.notes().match(/catalog (?:refresh|key change): success/g)).toEqual([
    "catalog refresh: success", "catalog key change: success", "catalog refresh: success",
  ]);
});

it("a forced refresh waits for startup discovery to finish", async () => {
  const h = await registryFixture(await scratch(), () => "test-a");
  const discovery = barrier();
  let signal: AbortSignal | undefined;
  h.fetch.mockImplementationOnce(async (_url, init) => {
    signal = init.signal ?? undefined;
    await discovery.wait();
    return Response.json({ data: [row("startup")] });
  });
  const startup = h.start();
  await discovery.entered;
  const force = h.command();
  discovery.release();
  await Promise.all([startup, force]);
  expect(signal?.aborted).toBe(false);
  expect(h.notes()).toContain("Removed (no longer offered to this key): startup");
  expect(h.ids()).toEqual(["old"]);
});

it("a queued refresh rechecks login after an intervening logout", async () => {
  const h = await start();
  const discovery = barrier();
  h.fetch.mockImplementationOnce(async () => {
    await discovery.wait();
    return Response.json({ data: [row("a-updated")] });
  });
  const first = h.command();
  await discovery.entered;
  const second = h.command();
  h.account.key = undefined;
  discovery.release();
  await Promise.all([first, second]);
  expect(h.ids()).toEqual([]);
  expect(h.calls).toHaveBeenCalledTimes(2); // first force, then offline checked clear
  expect(h.calls.mock.calls[1][0]).toMatchObject({ allowNetwork: false });
  expect(h.overlapped()).toBe(false);
  expect(h.notes()).toContain("/login");
});

it("a watcher and a send reporting the same switch cause just one auth change", async () => {
  const h = await start();
  h.account.key = "test-b";
  h.vendor.answer = () => Response.json({ data: [row("b-only")] });
  const lookup = vi.spyOn(h.registry, "getApiKeyForProvider");
  expect((await h.attempt("old")).stopReason).toBe("error");
  await h.command("");
  expect(lookup).toHaveBeenCalled();
  expect(h.ids()).toEqual(["b-only"]);
  expect(h.calls).toHaveBeenCalledTimes(1);
  expect(h.notes().match(/catalog key change: success/g)).toHaveLength(1);
});
