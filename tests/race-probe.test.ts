import { afterEach, expect, it, vi } from "vitest";
import { registryFixture, scratch, row, target } from "./registry.ts";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("binds discovery to Pi's prepass key when the registry changes before the network phase", async () => {
  let key = "synthetic-a";
  const h = await registryFixture(await scratch(), () => key);
  await h.start();
  const before = await h.stored();
  // Pi checks configured auth between its offline phase and the network hook.
  // The operation has A, but any new registry lookup will now get B.
  const auth = h.provider.auth.apiKey!;
  const check = auth.check!;
  let switched = false;
  vi.spyOn(auth as { check: typeof check }, "check").mockImplementationOnce(async input => {
    const result = await check(input);
    switched = input.credential?.key === key;
    key = "synthetic-b";
    return result;
  });
  h.fetch.mockClear();
  h.fetch.mockImplementation(async (_url, init) => {
    const isB = new Headers(init.headers).get("authorization") === "Bearer synthetic-b";
    return Response.json({ data: [row(isB ? "b-only" : "a-only")] });
  });
  const result = await h.registry.refresh({ ...target, allowNetwork: true });
  expect(switched).toBe(true);
  expect(result.errors.size).toBe(0);
  expect(h.fetch).toHaveBeenCalledTimes(1);
  const after = await h.stored();
  const ids = after.models.map((m: { id: string }) => m.id);
  expect(ids.includes("b-only") && before.etag === after.etag).toBe(false);
  expect(ids).toEqual(["a-only", "old"]);
  expect(before.etag === after.etag).toBe(true);
});
