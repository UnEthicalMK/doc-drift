// Confluence REST v2 client.
// Spike finding: asApp() can get 404 for pages in spaces the app cannot see,
// while asUser() works. getPage reports that as { inaccessible: true } so the
// caller can retry as the user where a user context exists.
import { readJson, enc } from '../http.js';

const PAGE_LIMIT = 250; // max page size for /spaces/{id}/pages

/** Pulls the cursor out of a v2 `_links.next` relative URL. */
export function cursorFromNext(next) {
  if (typeof next !== 'string' || !next) return null;
  const q = next.indexOf('?');
  if (q < 0) return null;
  return new URLSearchParams(next.slice(q + 1)).get('cursor');
}

/**
 * @param {{request: import('../http.js').Requester}} deps
 */
export function createConfluenceClient({ request }) {
  return {
    /**
     * Page with storage body, version and labels.
     * @returns {Promise<{inaccessible: true, status: number} | {inaccessible: false, page: object}>}
     */
    async getPage(pageId, { as = 'app' } = {}) {
      const path = `/wiki/api/v2/pages/${enc(pageId)}?body-format=storage&include-labels=true&include-version=true`;
      const res = await request({ product: 'confluence', as, path });
      if (res.status === 403 || res.status === 404) return { inaccessible: true, status: res.status };
      if (!res.ok) throw new Error(`Confluence getPage ${pageId} failed: HTTP ${res.status}`);
      return { inaccessible: false, page: await readJson(res) };
    },

    /**
     * True when the CALLING USER may edit the page. Uses
     * GET /wiki/api/v2/pages/{id}/operations as the user (scope
     * read:page:confluence); editing is { operation: 'update', targetType: 'page' }.
     * Docs: https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-operation/
     * Any error or a 403/404 counts as "not allowed".
     */
    async canEditPage(pageId) {
      const res = await request({ product: 'confluence', as: 'user', path: `/wiki/api/v2/pages/${enc(pageId)}/operations` });
      if (!res.ok) return false;
      const body = (await readJson(res)) ?? {};
      return (body.operations ?? []).some((o) => o?.operation === 'update' && o?.targetType === 'page');
    },

    /**
     * Lists current pages in a space (no bodies), following cursor paging.
     * @returns {Promise<{id: string, title: string, spaceId: string, ownerId?: string, version?: object}[]>}
     */
    async listPagesInSpace(spaceId, { as = 'app', maxPages = 2000 } = {}) {
      const pages = [];
      let cursor = null;
      do {
        const path =
          `/wiki/api/v2/spaces/${enc(spaceId)}/pages?status=current&limit=${PAGE_LIMIT}` +
          (cursor ? `&cursor=${enc(cursor)}` : '');
        const res = await request({ product: 'confluence', as, path });
        if (!res.ok) throw new Error(`Confluence listPagesInSpace ${spaceId} failed: HTTP ${res.status}`);
        const body = (await readJson(res)) ?? {};
        for (const p of body.results ?? []) {
          pages.push({ id: p.id, title: p.title, spaceId: p.spaceId, ownerId: p.ownerId, version: p.version });
        }
        cursor = cursorFromNext(body._links?.next);
      } while (cursor && pages.length < maxPages);
      return pages.slice(0, maxPages);
    },
  };
}
