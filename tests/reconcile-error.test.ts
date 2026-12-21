import { afterEach, expect, it, vi } from "vitest";
import { message, ok, registryFixture, row, scratch } from "./registry.ts";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

// Neon round 3 (B8a): a reconcile ended by an error must not stop later key changes rebinding.
it("a key change after a reconcile that ended in an error still rebinds", async () => {
  const account: { key?: string } = { key: "test-a" };
  const h = await registryFixture(await scratch(), () => account.key);
  await h.start();
  const send = vi.fn(async () => ok());
  const attempt = (id: string) =>
    h.registry.streamSimple(h.registry.find("refuseless", id)!, { messages: [message] }, { fetch: send }).result();
  const calls = vi.spyOn(h.registry, "refresh");

  h.ui.notify.mockImplementationOnce(() => { throw new Error("UI closed"); });
  account.key = "test-b";
  h.vendor.answer = () => Response.json({ data: [row("b-only")] });
  expect((await attempt("old")).stopReason).toBe("error");
  await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(1));
  // Wait for the rebind to B and its (throwing) receipt notice, not a fixed delay: under a
  // loaded full suite 30 ms was not always enough (seen 2026-12-20).
  await vi.waitFor(() => {
    expect(h.ids()).toEqual(["b-only"]);
    expect(h.ui.notify).toHaveBeenCalled();
  });

  account.key = "test-c";
  h.vendor.answer = () => Response.json({ data: [row("c-only")] });
  expect((await attempt("b-only")).stopReason).toBe("error");
  await vi.waitFor(() => expect(h.ids()).toEqual(["c-only"]));
});
