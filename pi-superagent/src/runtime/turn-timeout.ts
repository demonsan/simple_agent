const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

export class TransientSessionError extends Error {}

export class TurnTimeoutError extends TransientSessionError {
  constructor(timeoutMs: number) {
    super(`Agent turn timed out after ${timeoutMs} ms`);
    this.name = "TurnTimeoutError";
  }
}

export function isTransientSessionError(error: unknown): boolean {
  if (error instanceof TransientSessionError) return true;
  const err = error as { name?: string; code?: string; status?: number; statusCode?: number; cause?: { code?: string } } | undefined;
  if (err?.name === "TimeoutError" || TRANSIENT_HTTP_STATUSES.has(err?.status ?? err?.statusCode ?? 0)) return true;
  if (/^(?:ETIMEDOUT|ECONNRESET|EAI_AGAIN|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(err?.code ?? err?.cause?.code ?? "")) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/\b(?:malformed server-sent event|server-sent event JSON|error reading response|unexpected end of JSON)\b/i.test(message)) return true;
  return /\b(?:timed?\s*out|timeout|bad gateway|gateway error|service unavailable|rate limit(?:ed| exceeded)?|overloaded|ECONNRESET|ETIMEDOUT|HTTP\s+(?:408|429|500|502|503|504|529))\b/i.test(message);
}

/** Stop waiting even when an adapter ignores cancellation. Observe late rejection as well. */
export function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
