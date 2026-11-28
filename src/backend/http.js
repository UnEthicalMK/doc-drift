// Thin adapter over @forge/api so the Confluence and Jira clients can be
// tested with fakes. Clients build complete paths themselves and encode every
// dynamic part with encodeURIComponent, so assumeTrustedRoute is safe here.
import api, { assumeTrustedRoute } from '@forge/api';

/**
 * @typedef {{product: 'confluence'|'jira', as?: 'app'|'user', method?: string, path: string, body?: any}} HttpRequest
 * @typedef {{status: number, ok: boolean, json: () => Promise<any>, text: () => Promise<string>}} HttpResponse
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

export const enc = encodeURIComponent;
