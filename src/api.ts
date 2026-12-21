import { createRequire } from "node:module";
import { knownCode, meaningOf } from "./errors.ts";

export const BASE_URL = "https://api.refuseless.com/v1";
// Read from the shipped package.json so the header can never lag a release (it said 0.1.3 until 0.2.0).
export const USER_AGENT = `pi-refuseless/${(createRequire(import.meta.url)("../package.json") as { version: string }).version}`;

export function errorText(
  status: number,
  code: string,
  message: string,
): string {
  const help = meaningOf(status, code).help;
  return `Refuseless HTTP ${status} ${code}: ${message}${help ? ` ${help}` : ""}`;
}

/** A Refuseless HTTP error: sanitized code and status, never the server's prose. */
export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

export function getJson(
  path: string,
  key: string,
  signal?: AbortSignal,
): Promise<unknown> {
  return requestJson(path, key, undefined, signal);
}

/** A free metadata POST (e.g. /messages/count_tokens), with getJson's sanitized errors. */
export function postJson(path: string, key: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
  return requestJson(path, key, body, signal);
}

async function requestJson(
  path: string,
  key: string,
  payload: unknown,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const response = await fetch(`${BASE_URL}${path}`, {
    redirect: "error",
    ...(payload === undefined ? {} : { method: "POST", body: JSON.stringify(payload) }),
    headers: {
      authorization: `Bearer ${key}`,
      "User-Agent": USER_AGENT,
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    signal,
  });
  const body = await response.json().catch(() => undefined);
  if (!response.ok) {
    // Do not echo arbitrary server messages: an auth gateway could echo credentials.
    const code = knownCode(body?.error?.code) ?? "request_failed";
    throw new ApiError(
      response.status,
      code,
      errorText(
        response.status,
        code,
        response.status === 401
          ? "Invalid, expired or revoked API key."
          : "API request failed.",
      ),
    );
  }
  return body;
}
