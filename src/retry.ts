import { createHash, randomUUID } from "node:crypto";
import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  type FetchFunction,
  type ProviderStreams,
  type StreamOptions,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ErrorFact, Lane, Retry } from "pi-tether-core/allowance";
import { priceKnown } from "pi-tether-core/catalog";
import { USER_AGENT } from "./api.ts";
import { codeIn, confirms, knownCode, meaningOf } from "./errors.ts";

const PROVIDER = "refuseless";
/** Pi authenticates each request with the key; Refuseless exposes no account ID. */
const LANE: Lane = { selector: null, scopeRef: null, binding: "verified", bindingBasis: "request-auth" };

/** The part of pi-tether-core's request handle this transport uses. */
export type RequestHandle = {
  sourceRequestRef: string;
  run<T>(fn: () => T): T;
  record(event: string, data: unknown): unknown;
  finish(input: { outcome: string; response?: unknown; terminal?: unknown }): unknown;
};
export type Recorder = { beginRequest(input: { model: string; owner?: string }): RequestHandle };
/** A failed reply's typed meaning, for the advice shown with that reply. */
export type Terminal = { requestRef: string; status: number | null; code: string | null; help: string; resetsAt: number | null };

/**
 * What the fetch layer saw for the latest attempt of one logical request (Pi's SDK may
 * retry inside it): never a body or header value beyond these.
 */
type Seen = { refusal?: string; sent: boolean; status: number | null; code: string | null; retryAfterMs: number | null };

function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  const at = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : Date.parse(header);
  return Number.isFinite(at) && at > Date.now() ? at - Date.now() : null;
}

/** Refuseless's documented error code from a failed response; the body is read from a clone and never kept. */
async function errorCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.clone().json()) as { error?: { code?: unknown } } | undefined;
    return knownCode(body?.error?.code);
  } catch {
    return null;
  }
}

/** Pinned at stream entry, before the SDK or any payload hook can await. */
export type Admission = (
  model: Parameters<ProviderStreams["stream"]>[0],
  context: Parameters<ProviderStreams["stream"]>[1],
  options: SimpleStreamOptions & { reasoningEffort?: string },
) => {
  prepare(url: string, headers: Headers, body: unknown, signal: AbortSignal): Promise<boolean>;
  check(): boolean;
  missing(): void;
};

/**
 * Pi's OpenAI-compatible transport, plus two things Pi 1.10 doesn't do:
 * - keep the server's 429 not-before time across Pi's agent-level attempts, per route and
 *   key (a throttle on one key never delays another), adding no attempts or retry policy;
 * - with a recorder, journal each request's throttle notices and its terminal error as
 *   portable facts (`pi.provider.retry`, `pi.provider.error`), typed from the HTTP status and
 *   Refuseless's documented error code, never from the server's prose.
 */
export function withRetryAfter(
  api: ProviderStreams,
  recorder?: () => Recorder | undefined,
  onTerminal?: (message: AssistantMessage, terminal: Terminal) => void,
  admission?: Admission,
): ProviderStreams {
  /** route + one-way key digest (kept in memory only) → not-before time. */
  const deadlines = new Map<string, number>();
  const routeKey = (modelId: string, apiKey: string | undefined) =>
    `${modelId}\n${apiKey ? createHash("sha256").update(apiKey).digest("hex") : ""}`;

  function transport(
    route: string,
    seen: Seen,
    request: RequestHandle | undefined,
    fetch: FetchFunction = globalThis.fetch,
    signal?: AbortSignal,
    gate?: ReturnType<Admission>,
  ): FetchFunction {
    return async (input, init) => {
      const requestSignal = init?.signal ?? signal;
      // Evidence describes this attempt only, never an earlier one, even if it ends while waiting.
      Object.assign(seen, { sent: false, status: null, code: null, retryAfterMs: null, refusal: undefined });
      // The SDK treats thrown fetch errors as retryable network failures. Return
      // a local non-retryable refusal, not HTTP evidence or a response callback.
      const refuse = () => {
        if (requestSignal?.aborted || signal?.aborted) throw new DOMException("Request aborted", "AbortError");
        seen.refusal = "Refuseless admission refused. Check the key, model settings and /refuseless refresh.";
        return Response.json({ error: { message: seen.refusal } }, {
          status: 400, headers: { "x-should-retry": "false" },
        });
      };
      let url: string;
      let prepared: RequestInit;
      // The free admission read may itself overlap another request's 429.
      // In that case wait again, then refresh live evidence before spending.
      do {
        // Another request on this route and key may move the deadline while we sleep: wake, recheck.
        for (let delay = (deadlines.get(route) ?? 0) - Date.now(); delay > 0; delay = (deadlines.get(route) ?? 0) - Date.now())
          await new Promise<void>((resolve, reject) => {
            const abort = () => {
              clearTimeout(timer);
              reject(new DOMException("Request aborted", "AbortError"));
            };
            const timer = setTimeout(() => {
              requestSignal?.removeEventListener("abort", abort);
              resolve();
            }, delay);
            if (requestSignal?.aborted) abort();
            else requestSignal?.addEventListener("abort", abort, { once: true });
          });
        deadlines.delete(route);
        try {
          url = String(input);
          const headers = new Headers(init?.headers);
          headers.set("User-Agent", USER_AGENT);
          const body = init?.body;
          const method = init?.method;
          prepared = { method, headers, body, signal: requestSignal, redirect: "error" };
          if (gate) {
            const active = requestSignal ?? new AbortController().signal;
            if (method !== "POST" || typeof body !== "string" ||
                !await gate.prepare(url, headers, JSON.parse(body), active)) return refuse();
          }
        } catch { return refuse(); }
      } while ((deadlines.get(route) ?? 0) > Date.now());
      if (gate && (requestSignal?.aborted || signal?.aborted || !gate.check())) return refuse();
      seen.sent = true;
      const response = await fetch(url, prepared);
      seen.status = response.status;
      if (response.ok) return response;
      seen.code = await errorCode(response);
      if (response.status === 404 && confirms(404, seen.code)) {
        gate?.missing();
        // Pi honors this header even on 404. A documented missing ID is
        // terminal, regardless of an intermediary's retry suggestion.
        if (response.headers.get("x-should-retry") === "true") {
          const headers = new Headers(response.headers);
          headers.set("x-should-retry", "false");
          return new Response(response.body, { status: 404, headers });
        }
        return response;
      }
      seen.retryAfterMs = retryAfterMs(response.headers.get("retry-after"));
      if (response.status === 429 && seen.retryAfterMs !== null) {
        // Concurrent 429s keep the latest not-before time.
        deadlines.set(route, Math.max(deadlines.get(route) ?? 0, Date.now() + seen.retryAfterMs));
        const meaning = meaningOf(429, seen.code);
        const notice: Retry = {
          schema: "pi-provider-retry/v1", observationId: randomUUID(), provider: PROVIDER, lane: LANE,
          receivedAt: Date.now(), uncertainty: [], layer: "transport", phase: "notice", chainRef: null,
          failedAttempt: null, nextAttempt: null, maxAttempts: null, delayMs: seen.retryAfterMs, httpStatus: 429,
          category: meaning.category, evidenceClass: seen.code ? "typed" : "http-status",
          confidence: confirms(429, seen.code) ? "confirmed" : "uncertain", outcome: null,
        };
        try { request?.record("pi.provider.retry", notice); } catch { /* recording never fails a request */ }
      }
      return response;
    };
  }

  /** The terminal error fact for a failed reply, typed as far as the evidence allows. */
  function terminal(message: AssistantMessage, seen: Seen, model: string): { fact: ErrorFact; code: string | null; help: string } {
    const status = seen.status !== null && seen.status >= 400 ? seen.status : null;
    const typed = status !== null ? seen.code : null;
    // With an HTTP error in hand, its body's code is the only code: Pi's error text then
    // repeats server prose and is never read for one.
    const recognized = status !== null ? typed : codeIn(message.errorMessage);
    const meaning = meaningOf(status, recognized);
    const resetsAt = recognized === "key_daily_budget_exceeded" && seen.retryAfterMs !== null
      ? Date.now() + seen.retryAfterMs : null;
    const fact: ErrorFact = {
      schema: "pi-provider-error/v1", observationId: randomUUID(), provider: PROVIDER, lane: LANE,
      receivedAt: Date.now(), uncertainty: [],
      category: seen.refusal ? "protocol" : meaning.category, quota: meaning.quota,
      // Refused on submission, failed after a 2xx (stream), or a send that threw (submission, no status).
      phase: !seen.sent ? "preflight" : seen.status !== null && seen.status < 400 ? "stream" : "submission",
      httpStatus: status,
      evidenceClass: typed ? "typed" : status !== null ? "http-status" : recognized ? "recognized-text" : "pi-terminal",
      // Only Refuseless's own code on its documented status confirms the category. A bare status
      // (e.g. a gateway's HTML 403 challenge, seen live for a rejected key), recognized text, or a
      // code on a status Refuseless doesn't document for it is a best reading.
      confidence: confirms(status, typed) ? "confirmed" : "uncertain",
      windowRef: null, resetsAt, terminalForEpisode: true, applicability: "applies", model,
    };
    return { fact, code: recognized, help: meaning.help };
  }

  function wrap<O extends StreamOptions | SimpleStreamOptions>(
    run: (m: Parameters<ProviderStreams["stream"]>[0], c: Parameters<ProviderStreams["stream"]>[1], o: O) => AssistantMessageEventStream,
  ) {
    return (m: Parameters<ProviderStreams["stream"]>[0], c: Parameters<ProviderStreams["stream"]>[1], o?: O) => {
      const seen: Seen = { sent: false, status: null, code: null, retryAfterMs: null };
      let request: RequestHandle | undefined;
      try { request = recorder?.()?.beginRequest({ model: m.id, owner: "turn" }); } catch { request = undefined; }
      const options = { ...o } as O;
      const gate = admission?.(m, c, o ?? {});
      options.fetch = transport(routeKey(m.id, options.apiKey), seen, request, options.fetch, options.signal, gate);
      const onResponse = options.onResponse;
      if (onResponse) options.onResponse = (response, model) => {
        if (!seen.refusal) return onResponse(response, model);
      };
      // The private API has no other dispatcher. Core deliberately strips compat;
      // supply our fixed wire contract only to Pi's native completions adapter.
      const wireModel = { ...m, compat: {
        supportsDeveloperRole: false, supportsStore: false, supportsUsageInStreaming: true,
        supportsReasoningEffort: true, thinkingFormat: "openai" as const, maxTokensField: "max_tokens" as const,
      } };
      const priced = priceKnown(m);
      const stream = request ? request.run(() => run(wireModel, c, options)) : run(wireModel, c, options);
      if (!request && priced && !gate) return stream;
      const handle = request;
      let finished = false;
      const finish = (message: AssistantMessage | undefined) => {
        if (finished) return;
        finished = true;
        if (!message) {
          try { handle?.finish({ outcome: "unknown" }); } catch { /* recording never changes the reply */ }
          return;
        }
        if (seen.refusal && message.stopReason !== "aborted") message.errorMessage = seen.refusal;
        else if (seen.status === 404 && confirms(404, seen.code))
          message.errorMessage = `Refuseless no longer offers ${m.id}; run /refuseless refresh`;
        // Pi's native completions adapter can coerce null rates to a zero
        // estimate. Keep observed counters, never pass that estimate to the journal.
        if (!priced && message.usage) Object.assign(message.usage, {
          cost: { basis: "unavailable", input: null, output: null, cacheRead: null, cacheWrite: null, total: null },
        });
        // Refuseless bills prompt, cached prompt and output only. Do not
        // manufacture even a zero cache-write amount for an unpriced route.
        if (priced && message.usage) Object.assign(message.usage, { zeroRated: ["cacheWrite"] });
        if (!handle) return;
        const outcome = message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "success";
        const failed = outcome === "error" ? terminal(message, seen, m.id) : undefined;
        const fact = failed?.fact;
        try {
          // Observed responder fields only; core keeps just the names it knows.
          const observed = message as AssistantMessage & { responseModel?: string; durationMs?: number };
          handle.finish({
            outcome,
            response: { responseModel: observed.responseModel, rawStopReason: message.stopReason, durationMs: observed.durationMs, httpStatus: seen.status, usage: message.usage },
            terminal: fact,
          });
          // The public join key the journal and trace use; nothing private.
          (message as AssistantMessage & { piProviderFact?: unknown }).piProviderFact = {
            requestRef: handle.sourceRequestRef, terminalObservationId: fact?.observationId ?? null,
          };
        } catch { /* recording never changes the reply */ }
        if (failed && fact) {
          try {
            onTerminal?.(message, { requestRef: handle.sourceRequestRef, status: fact.httpStatus, code: failed.code, help: failed.help, resetsAt: fact.resetsAt });
          } catch { /* advice never changes the reply */ }
        }
      };
      // Finish just before Pi delivers the final event or result, on Pi's own stream, so its
      // ordering, result(), end() and failure behaviour stay exactly Pi's.
      const push = stream.push.bind(stream);
      const end = stream.end.bind(stream);
      stream.push = (event) => {
        if (event.type === "done") finish(event.message);
        else if (event.type === "error") finish(event.error);
        push(event);
      };
      stream.end = (result) => {
        if (result) finish(result);
        end(result);
        // end() without a result after a final event Pi pushed before we hooked it: that event's
        // message is the result, and a stream that never had one finishes as unknown.
        void Promise.race([stream.result(), Promise.resolve(undefined)]).then(finish);
      };
      // A reply completed before Pi returned the stream (e.g. an early failure): this callback
      // was registered before any consumer's, so it still runs first.
      void stream.result().then(finish, () => finish(undefined));
      return stream;
    };
  }

  return {
    stream: wrap<StreamOptions>((m, c, o) => api.stream(m, c, o)),
    streamSimple: wrap<SimpleStreamOptions>((m, c, o) => api.streamSimple(m, c, o)),
  };
}
