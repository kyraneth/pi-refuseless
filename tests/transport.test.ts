import { afterEach, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, normalizeContext, type AssistantMessage } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { isProviderFact } from "pi-tether-core/allowance";
import { withRetryAfter, type Recorder, type RequestHandle, type Terminal } from "../src/retry.ts";
import { catalogModels } from "../src/catalog.ts";
import { errorText, getJson } from "../src/api.ts";

const model = catalogModels([{ id: "test", abliterated: false, context_length: 1048576 }])[0];
const context = normalizeContext({ messages: [{ role: "user", content: "OK", timestamp: 0 }] });
const ok = () =>
  new Response('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
    headers: { "content-type": "text/event-stream" },
  });
const refusal = (status: number, code: string, retryAfter?: string) =>
  new Response(JSON.stringify({ error: { code, message: "sensitive server text" } }), {
    status,
    headers: { "content-type": "application/json", ...(retryAfter ? { "retry-after": retryAfter } : {}) },
  });

/** A recorder like pi-tether-core's: one handle per request, keeping what it was given. */
function recorder() {
  const requests: { model: string; records: [string, unknown][]; finish?: any; ran: number }[] = [];
  const rec: Recorder = {
    beginRequest({ model }) {
      const r = { model, records: [] as [string, unknown][], finish: undefined as any, ran: 0 };
      requests.push(r);
      const handle: RequestHandle = {
        sourceRequestRef: `req-${requests.length}`,
        run: (fn) => { r.ran++; return fn(); },
        record: (event, data) => { r.records.push([event, data]); return {}; },
        finish: (input) => { r.finish = input; return {}; },
      };
      return handle;
    },
  };
  return { rec, requests };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("a 429's retry-after delays only the same route and key, never another key", async () => {
  vi.useFakeTimers();
  const api = withRetryAfter(openAICompletionsApi());
  const fetch = vi.fn().mockResolvedValueOnce(refusal(429, "rate_limit_exceeded", "15")).mockImplementation(async () => ok());
  await api.streamSimple(model, context, { apiKey: "key-a", fetch }).result();
  // Another key goes straight out.
  expect((await api.streamSimple(model, context, { apiKey: "key-b", fetch }).result()).stopReason).toBe("stop");
  expect(fetch).toHaveBeenCalledTimes(2);
  // The throttled key waits for the server's time.
  const again = api.streamSimple(model, context, { apiKey: "key-a", fetch }).result();
  await vi.advanceTimersByTimeAsync(14_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1_000);
  expect((await again).stopReason).toBe("stop");
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("journals a throttle notice and a typed terminal error, and joins the reply to them", async () => {
  const { rec, requests } = recorder();
  const terminals: Terminal[] = [];
  const api = withRetryAfter(openAICompletionsApi(), () => rec, (_m, t) => terminals.push(t));
  const fetch = vi.fn().mockResolvedValueOnce(refusal(429, "rate_limit_exceeded", "2"));
  const reply = await api.streamSimple(model, context, { apiKey: "key-a", fetch }).result();
  expect(reply.stopReason).toBe("error");
  const [r] = requests;
  expect(r.ran).toBe(1);
  const [[event, notice]] = r.records;
  expect(event).toBe("pi.provider.retry");
  expect(isProviderFact("pi.provider.retry", notice)).toBe(true);
  expect(notice).toMatchObject({ layer: "transport", phase: "notice", httpStatus: 429, category: "throttle", evidenceClass: "typed" });
  expect((notice as any).delayMs).toBeGreaterThan(1000);
  expect(r.finish.outcome).toBe("error");
  expect(isProviderFact("pi.provider.error", r.finish.terminal)).toBe(true);
  expect(r.finish.terminal).toMatchObject({ category: "throttle", quota: false, httpStatus: 429, evidenceClass: "typed", confidence: "confirmed", phase: "submission", model: "test" });
  expect((reply as any).piProviderFact).toEqual({ requestRef: "req-1", terminalObservationId: r.finish.terminal.observationId });
  expect(terminals[0]).toMatchObject({ requestRef: "req-1", status: 429, code: "rate_limit_exceeded" });
  expect(JSON.stringify(requests) + JSON.stringify(terminals)).not.toContain("sensitive server text");
  expect(JSON.stringify(requests)).not.toContain("key-a");
});

it("tells each 402 apart: a key budget isn't 'top up', and a daily budget carries its reset but no wait", async () => {
  vi.useFakeTimers();
  const { rec, requests } = recorder();
  const terminals: Terminal[] = [];
  const api = withRetryAfter(openAICompletionsApi(), () => rec, (_m, t) => terminals.push(t));
  const fetch = vi.fn()
    .mockResolvedValueOnce(refusal(402, "key_budget_exceeded"))
    .mockResolvedValueOnce(refusal(402, "key_daily_budget_exceeded", "3600"))
    .mockResolvedValueOnce(refusal(402, "insufficient_credits"))
    .mockImplementation(async () => ok());
  for (let i = 0; i < 3; i++) await api.streamSimple(model, context, { apiKey: "key-a", fetch }).result();
  expect(requests.map((r) => r.finish.terminal.category)).toEqual(["credit", "credit", "credit"]);
  expect(requests.every((r) => r.finish.terminal.quota === true)).toBe(true);
  expect(terminals[0].help).toContain("raise it in the Refuseless console");
  expect(terminals[0].help).not.toContain("top up");
  expect(terminals[1].code).toBe("key_daily_budget_exceeded");
  expect(terminals[1].resetsAt! - Date.now()).toBe(3_600_000);
  expect(requests[1].finish.terminal.resetsAt).toBe(terminals[1].resetsAt);
  expect(terminals[2].help).toContain("top up");
  // A daily-budget refusal never makes the next request sleep for hours.
  expect((await api.streamSimple(model, context, { apiKey: "key-a", fetch }).result()).stopReason).toBe("stop");
  expect(requests[3].finish).toMatchObject({ outcome: "success", terminal: undefined });
  expect((requests[3].finish.response as any).httpStatus).toBe(200);
});

it("a status without Refuseless's code (a gateway HTML challenge) is recorded as uncertain", async () => {
  const { rec, requests } = recorder();
  const api = withRetryAfter(openAICompletionsApi(), () => rec);
  const fetch = vi.fn(async () => new Response("<!DOCTYPE html><title>Just a moment...</title>", { status: 403, headers: { "content-type": "text/html" } }));
  await api.streamSimple(model, context, { apiKey: "key-a", fetch }).result();
  expect(requests[0].finish.terminal).toMatchObject({ httpStatus: 403, category: "permission", evidenceClass: "http-status", confidence: "uncertain" });
});

it("metadata errors give the same per-code advice", () => {
  expect(errorText(402, "key_budget_exceeded", "x")).toContain("raise it in the Refuseless console");
  expect(errorText(402, "key_budget_exceeded", "x")).not.toContain("top up");
  expect(errorText(401, "invalid_key", "x")).toContain("/login");
});

it("without a recorder, the reply stream is Pi's own", async () => {
  const api = withRetryAfter(openAICompletionsApi());
  const reply = await api.streamSimple(model, context, { apiKey: "key-a", fetch: vi.fn(async () => ok()) }).result();
  expect(reply.stopReason).toBe("stop");
  expect((reply as any).piProviderFact).toBeUndefined();
});

// Reproductions from independent review of #10 items 2-3 (synthetic responses only).

it("a code Refuseless doesn't document is never echoed or trusted, even a credential or an inherited name", async () => {
  const apiKey = "SYNTH-fake_key123";
  for (const code of [apiKey, "constructor", "toString", "unexpected_code"]) {
    const { rec, requests } = recorder();
    const terminals: Terminal[] = [];
    const api = withRetryAfter(openAICompletionsApi(), () => rec, (_m, t) => terminals.push(t));
    const reply = await api.streamSimple(model, context, { apiKey, fetch: async () => refusal(402, code) }).result();
    const t = requests[0].finish.terminal;
    expect(isProviderFact("pi.provider.error", t)).toBe(true);
    expect(t).toMatchObject({ httpStatus: 402, evidenceClass: "http-status", confidence: "uncertain", category: "credit", quota: null });
    expect(terminals[0].code).toBeNull();
    expect((reply as any).piProviderFact.terminalObservationId).toBe(t.observationId);
    expect(JSON.stringify(requests) + JSON.stringify(terminals)).not.toContain(apiKey);
    // Metadata reads (login, catalog, credits) keep only documented codes too.
    vi.stubGlobal("fetch", async () => refusal(402, code));
    const error: any = await getJson("/credits", apiKey).catch((e) => e);
    expect(error).toMatchObject({ status: 402, code: "request_failed" });
    expect(error.message).not.toContain(code);
  }
});

it("a 429 without Refuseless's code records an uncertain notice", async () => {
  const { rec, requests } = recorder();
  const api = withRetryAfter(openAICompletionsApi(), () => rec);
  await api.streamSimple(model, context, { apiKey: "k", fetch: async () => new Response("blocked", { status: 429, headers: { "retry-after": "3" } }) }).result();
  const [[, notice]] = requests[0].records;
  expect(isProviderFact("pi.provider.retry", notice)).toBe(true);
  expect(notice).toMatchObject({ evidenceClass: "http-status", confidence: "uncertain" });
  expect(requests[0].finish.terminal).toMatchObject({ evidenceClass: "http-status", confidence: "uncertain" });
});

it("the terminal error describes the last attempt, not an earlier one Pi's SDK retried", async () => {
  const { rec, requests } = recorder();
  const fetch = vi.fn().mockResolvedValueOnce(refusal(429, "model_busy", "0")).mockRejectedValueOnce(new Error("network unavailable"));
  const api = withRetryAfter(openAICompletionsApi(), () => rec);
  await api.streamSimple(model, context, { apiKey: "k", fetch, maxRetries: 1 }).result();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(requests[0].finish.terminal).toMatchObject({ httpStatus: null, phase: "submission", confidence: "uncertain" });
  expect(requests[0].finish.terminal.category).not.toBe("capacity");
});

it("a request waiting on one 429 also waits for a later, longer one on the same key", async () => {
  vi.useFakeTimers();
  const t0 = Date.now();
  const api = withRetryAfter(openAICompletionsApi());
  let a!: (r: Response) => void, b!: (r: Response) => void;
  const starts: number[] = [];
  const fetch = vi.fn()
    .mockImplementationOnce(() => new Promise((r) => { a = r; }))
    .mockImplementationOnce(() => new Promise((r) => { b = r; }))
    .mockImplementation(async () => { starts.push(Date.now() - t0); return ok(); });
  const p = api.streamSimple(model, context, { apiKey: "k", fetch }).result();
  const q = api.streamSimple(model, context, { apiKey: "k", fetch }).result();
  await vi.advanceTimersByTimeAsync(0);
  a(refusal(429, "model_busy", "5"));
  await p;
  const next = api.streamSimple(model, context, { apiKey: "k", fetch }).result();
  await vi.advanceTimersByTimeAsync(1000);
  b(refusal(429, "model_busy", "15"));
  await q;
  await vi.advanceTimersByTimeAsync(4000);
  expect(starts).toEqual([]);
  await vi.advanceTimersByTimeAsync(11000);
  expect((await next).stopReason).toBe("stop");
  expect(starts[0]).toBeGreaterThanOrEqual(16000);
});

it("the reply stream is Pi's own: end(result) without a final event resolves and finishes the request", async () => {
  const inner = createAssistantMessageEventStream();
  const { rec, requests } = recorder();
  const api = withRetryAfter({ stream: () => inner, streamSimple: () => inner } as any, () => rec);
  const stream = api.streamSimple(model, context);
  expect(stream).toBe(inner);
  const message = { role: "assistant", timestamp: Date.now(), stopReason: "stop", content: [], usage: {} } as unknown as AssistantMessage;
  inner.end(message);
  expect(await stream.result()).toBe(message);
  expect(requests[0].finish.outcome).toBe("success");
  expect((message as any).piProviderFact).toEqual({ requestRef: "req-1", terminalObservationId: null });
});

it("a reply Pi completes before returning the stream is still finished before anyone reads it", async () => {
  const { rec, requests } = recorder();
  const api = withRetryAfter({
    streamSimple: () => {
      const s = createAssistantMessageEventStream();
      const error = { role: "assistant", timestamp: Date.now(), stopReason: "error", errorMessage: "No API key", content: [], usage: {} } as unknown as AssistantMessage;
      s.push({ type: "error", reason: "error", error });
      s.end();
      return s;
    },
  } as any, () => rec);
  const reply = await api.streamSimple(model, context).result();
  expect(requests[0].finish.terminal).toMatchObject({ phase: "preflight", httpStatus: null, confidence: "uncertain" });
  expect((reply as any).piProviderFact.terminalObservationId).toBe(requests[0].finish.terminal.observationId);
});

// Second review round (gpt-6.3-astra, run 8029e4d7).

it("an undocumented code on an HTTP error never falls back to reading Pi's error text", async () => {
  for (const [status, code] of [[503, "not-insufficient_credits"], [503, "unexpected"]] as const) {
    const { rec, requests } = recorder();
    const terminals: Terminal[] = [];
    const api = withRetryAfter(openAICompletionsApi(), () => rec, (_m, t) => terminals.push(t));
    const fetch = async () => new Response(JSON.stringify({ error: { code, message: "not insufficient_credits" } }), { status, headers: { "content-type": "application/json" } });
    await api.streamSimple(model, context, { apiKey: "k", fetch }).result();
    expect(requests[0].finish.terminal).toMatchObject({ category: "server", quota: false, evidenceClass: "http-status", confidence: "uncertain" });
    expect(terminals[0].code).toBeNull();
    expect(terminals[0].help).not.toContain("top up");
  }
});

it("a documented code on a status Refuseless doesn't document for it is uncertain", async () => {
  const { rec, requests } = recorder();
  const api = withRetryAfter(openAICompletionsApi(), () => rec);
  await api.streamSimple(model, context, { apiKey: "k", fetch: async () => refusal(503, "invalid_key") }).result();
  expect(requests[0].finish.terminal).toMatchObject({ category: "auth", evidenceClass: "typed", confidence: "uncertain" });
  await api.streamSimple(model, context, { apiKey: "k", fetch: async () => refusal(401, "invalid_key") }).result();
  expect(requests[1].finish.terminal).toMatchObject({ category: "auth", evidenceClass: "typed", confidence: "confirmed" });
});

it("an SDK retry that times out while waiting on another request's longer 429 doesn't report its own old 429", async () => {
  vi.useFakeTimers();
  const { rec, requests } = recorder();
  const api = withRetryAfter(openAICompletionsApi(), () => rec);
  let answerA!: (r: Response) => void, answerB!: (r: Response) => void;
  const fetchA = vi.fn().mockImplementationOnce(() => new Promise((r) => { answerA = r; })).mockImplementation(async () => ok());
  const a = api.streamSimple(model, context, { apiKey: "k", fetch: fetchA, maxRetries: 1, timeoutMs: 2_000 }).result();
  const b = api.streamSimple(model, context, { apiKey: "k", fetch: () => new Promise((r) => { answerB = r; }) }).result();
  await vi.advanceTimersByTimeAsync(0);
  answerA(refusal(429, "model_busy", "5"));
  await vi.advanceTimersByTimeAsync(1_000);
  // B, on the same route and key, is told to wait 16 s while A's SDK sleeps its 5 s.
  answerB(refusal(429, "model_busy", "16"));
  await b;
  await vi.advanceTimersByTimeAsync(30_000);
  expect((await a).stopReason).toBe("error");
  expect(fetchA).toHaveBeenCalledTimes(1); // A's retry never reached the network
  expect(requests[0].finish.terminal).toMatchObject({ httpStatus: null, phase: "preflight", confidence: "uncertain" });
  expect(requests[0].finish.terminal.category).not.toBe("capacity");
});

it("a final event pushed before return and end() in a microtask still joins the reply", async () => {
  const { rec, requests } = recorder();
  const message = { role: "assistant", timestamp: Date.now(), stopReason: "stop", content: [], usage: {} } as unknown as AssistantMessage;
  const api = withRetryAfter({
    streamSimple: () => {
      const s = createAssistantMessageEventStream();
      s.push({ type: "done", reason: "stop", message });
      queueMicrotask(() => s.end());
      return s;
    },
  } as any, () => rec);
  expect(await api.streamSimple(model, context).result()).toBe(message);
  await Promise.resolve();
  expect(requests[0].finish.outcome).toBe("success");
  expect((message as any).piProviderFact.requestRef).toBe("req-1");
});

it("identifies itself to Refuseless with the package's own version", async () => {
  const { USER_AGENT } = await import("../src/api.ts");
  const { readFileSync } = await import("node:fs");
  const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  expect(USER_AGENT).toBe(`pi-refuseless/${version}`);
});
