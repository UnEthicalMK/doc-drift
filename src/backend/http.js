// Thin adapter over @forge/api so the Confluence and Jira clients can be
// tested with fakes. Clients build complete paths themselves and encode every
// dynamic part with encodeURIComponent, so assumeTrustedRoute is safe here.
import api, { assumeTrustedRoute } from '@forge/api';

/**
 * @typedef {{product: 'confluence'|'jira', as?: 'app'|'user', method?: string, path: string, body?: any}} HttpRequest
 * @typedef {{status: number, ok: boolean, json: () => Promise<any>, text: () => Promise<string>, headers?: {get: (n: string) => string|null}}} HttpResponse
 * @typedef {(req: HttpRequest) => Promise<HttpResponse>} Requester
 */

/** @returns {Requester} */
export function forgeRequester(forgeApi = api) {
  return async ({ product, as = 'app', method = 'GET', path, body }) => {
    const who = as === 'user' ? forgeApi.asUser() : forgeApi.asApp();
    const init = { method, headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const r = assumeTrustedRoute(path);
    return product === 'jira' ? who.requestJira(r, init) : who.requestConfluence(r, init);
  };
}

/** Reads a JSON body without throwing on empty or invalid bodies. */
export async function readJson(res) {
  try {
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** Seconds to wait from a Retry-After header (seconds or HTTP date), or null. */
export function retryAfterSeconds(res, nowMs = Date.now()) {
  const raw = res?.headers?.get?.('Retry-After');
  if (!raw) return null;
  if (/^\d+$/.test(raw.trim())) return Number(raw.trim());
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - nowMs) / 1000)) : null;
}

/** An Error carrying the HTTP status and, for 429, the Retry-After delay. */
export function httpError(res, what) {
  const err = new Error(`${what} failed: HTTP ${res.status}`);
  err.status = res.status;
  err.retryAfter = retryAfterSeconds(res);
  return err;
}

export const isRateLimited = (e) => e?.status === 429;

export const enc = encodeURIComponent;
