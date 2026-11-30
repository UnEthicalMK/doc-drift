// Confluence REST v2 client.
// Spike finding: asApp() can get 404 for pages in spaces the app cannot see,
// while asUser() works. getPage reports that as { inaccessible: true } so the
// caller can retry as the user where a user context exists.
import { readJson, enc, httpError } from '../http.js';

const PAGE_LIMIT = 250; // max page size for v2 list endpoints

/** Pulls the cursor out of a v2 `_links.next` relative URL. */
export function cursorFromNext(next) {
  if (typeof next !== 'string' || !next) return null;
  const q = next.indexOf('?');
  if (q < 0) return null;
  return new URLSearchParams(next.slice(q + 1)).get('cursor');
}

const hasOp = (body, operation, targetType) =>
  (body?.operations ?? []).some((o) => o?.operation === operation && o?.targetType === targetType);

/**
 * @param {{request: import('../http.js').Requester}} deps
 */
export function createConfluenceClient({ request }) {
  const client = {
    /**
     * Page with storage body, version and labels.
     * @returns {Promise<{inaccessible: true, status: number} | {inaccessible: false, page: object}>}
     */
    async getPage(pageId, { as = 'app' } = {}) {
      const path = `/wiki/api/v2/pages/${enc(pageId)}?body-format=storage&include-labels=true&include-version=true`;
      const res = await request({ product: 'confluence', as, path });
      if (res.status === 403 || res.status === 404) return { inaccessible: true, status: res.status };
      if (!res.ok) throw httpError(res, `Confluence getPage ${pageId}`);
      return { inaccessible: false, page: await readJson(res) };
    },

    /**
     * Current versions of many pages in one call (no bodies), as the app.
     * Pages the app cannot see are simply absent from the result.
     * @returns {Promise<{id: string, spaceId: string, version?: {createdAt: string}}[]>}
     */
    async getPageVersions(pageIds, { as = 'app' } = {}) {
      const ids = [...new Set((pageIds ?? []).map(String))].filter((id) => /^\d+$/.test(id));
      const out = [];
      // `id` accepts at most 250 values (verified: 251 gives HTTP 400 "max allowed: 250");
      // ids the caller cannot see are simply left out of the results.
      for (let i = 0; i < ids.length; i += PAGE_LIMIT) {
        const chunk = ids.slice(i, i + PAGE_LIMIT);
        const path = `/wiki/api/v2/pages?id=${chunk.map(enc).join(',')}&limit=${PAGE_LIMIT}`;
        const res = await request({ product: 'confluence', as, path });
        if (!res.ok) throw httpError(res, 'Confluence getPageVersions');
        const body = (await readJson(res)) ?? {};
        for (const p of body.results ?? []) out.push({ id: String(p.id), spaceId: p.spaceId, title: p.title ?? null, version: p.version });
      }
      return out;
    },

    /**
     * Leak guard: which of these page ids the CALLING USER can read, using one
     * as-user bulk GET per 250 ids. Fails closed (empty set) on errors.
     * @returns {Promise<Set<string>>}
     */
    /** Map of page id -> title for the pages the CALLING USER can read (unknown or hidden ids are left out). */
    async readablePageTitles(pageIds) {
      try {
        return new Map((await client.getPageVersions(pageIds, { as: 'user' })).map((p) => [String(p.id), p.title ?? null]));
      } catch {
        return new Map();
      }
    },

    async readablePageIds(pageIds) {
      try {
        return new Set((await client.getPageVersions(pageIds, { as: 'user' })).map((p) => String(p.id)));
      } catch {
        return new Set();
      }
    },

    /**
     * accountStatus per account id, via POST /wiki/api/v2/users-bulk (as the app,
     * scope read:user:confluence). Only the status is returned; names and emails
     * in the response are dropped here and never stored.
     * @returns {Promise<Map<string, string>>}
     */
    async getUserStatuses(accountIds) {
      const ids = [...new Set((accountIds ?? []).map(String).filter(Boolean))];
      const out = new Map();
      for (let i = 0; i < ids.length; i += 50) {
        const res = await request({ product: 'confluence', method: 'POST', path: '/wiki/api/v2/users-bulk', body: { accountIds: ids.slice(i, i + 50) } });
        if (!res.ok) throw httpError(res, 'Confluence users-bulk');
        for (const u of (await readJson(res))?.results ?? []) if (u?.accountId) out.set(String(u.accountId), String(u.accountStatus ?? 'unknown'));
      }
      return out;
    },

    /**
     * Does a page with this title exist in this space (for the reader)?
     * true / false, or null when the space itself can't be read.
     */
    async pageTitleExists(spaceId, title, { as = 'app' } = {}) {
      if (!spaceId || !title) return null;
      const path = `/wiki/api/v2/pages?space-id=${enc(spaceId)}&title=${enc(title)}&status=current&limit=1`;
      const res = await request({ product: 'confluence', as, path });
      if (res.status === 403 || res.status === 404) return null;
      if (!res.ok) throw httpError(res, 'Confluence page title lookup');
      return ((await readJson(res))?.results ?? []).length > 0;
    },

    // ---- demo data (all writes run as the clicking site admin) ----

    /**
     * True when the CALLING USER is a Confluence (site) admin: v1
     * GET /wiki/rest/api/user/current?expand=operations lists
     * { operation: 'administer', targetType: 'application' } (verified on the dev site).
     * Scope read:confluence-user.
     */
    async isSiteAdmin() {
      const res = await request({ product: 'confluence', as: 'user', path: '/wiki/rest/api/user/current?expand=operations' });
      if (!res.ok) return false;
      return hasOp(await readJson(res), 'administer', 'application');
    },

    /** A space by key, or null (as the user). */
    async getSpaceByKey(key) {
      const res = await request({ product: 'confluence', as: 'user', path: `/wiki/api/v2/spaces?keys=${enc(key)}&limit=1` });
      if (!res.ok) throw httpError(res, 'Confluence get space');
      const s = ((await readJson(res))?.results ?? [])[0];
      return s ? { id: String(s.id), key: s.key, homepageId: s.homepageId ? String(s.homepageId) : null } : null;
    },

    /** POST /wiki/api/v2/spaces (scope write:space:confluence), as the user. */
    async createSpace({ name, key, description }) {
      const body = { name, key, description: { value: description, representation: 'plain' } };
      const res = await request({ product: 'confluence', as: 'user', method: 'POST', path: '/wiki/api/v2/spaces', body });
      if (!res.ok) throw httpError(res, 'Confluence create space');
      const s = await readJson(res);
      return { id: String(s.id), key: s.key, homepageId: s.homepageId ? String(s.homepageId) : null };
    },

    /** POST /wiki/api/v2/pages (scope write:page:confluence), as the user. */
    async createPage({ spaceId, parentId, title, storage }) {
      const body = { spaceId: String(spaceId), status: 'current', title, body: { representation: 'storage', value: storage } };
      if (parentId) body.parentId = String(parentId);
      const res = await request({ product: 'confluence', as: 'user', method: 'POST', path: '/wiki/api/v2/pages', body });
      if (!res.ok) throw httpError(res, 'Confluence create page');
      const p = await readJson(res);
      const url = p?._links?.base && p?._links?.webui ? `${p._links.base}${p._links.webui}` : null;
      return { id: String(p.id), title: p.title, url };
    },

    /** DELETE /wiki/api/v2/pages/{id} (to trash; scope delete:page:confluence), as the user. 404 counts as done. */
    async deletePage(pageId) {
      const res = await request({ product: 'confluence', as: 'user', method: 'DELETE', path: `/wiki/api/v2/pages/${enc(pageId)}` });
      if (!res.ok && res.status !== 404) throw httpError(res, `Confluence delete page ${pageId}`);
      return true;
    },

    /**
     * v1 DELETE /wiki/rest/api/space/{key} (v2 has no delete; runs as a long
     * task; scope delete:space:confluence), as the user. 404 counts as done.
     */
    async deleteSpace(key) {
      const res = await request({ product: 'confluence', as: 'user', method: 'DELETE', path: `/wiki/rest/api/space/${enc(key)}` });
      if (!res.ok && res.status !== 404) throw httpError(res, `Confluence delete space ${key}`);
      return true;
    },

    /** One page of spaces, as the app. */
    async listSpacesPage(cursor) {
      const path = `/wiki/api/v2/spaces?status=current&limit=${PAGE_LIMIT}` + (cursor ? `&cursor=${enc(cursor)}` : '');
      const res = await request({ product: 'confluence', path });
      if (!res.ok) throw httpError(res, 'Confluence listSpaces');
      const body = (await readJson(res)) ?? {};
      return {
        spaces: (body.results ?? []).map((s) => ({ id: String(s.id), key: s.key })),
        nextCursor: cursorFromNext(body._links?.next),
      };
    },

    /** One page of current pages in a space (no bodies). */
    async listPagesPage(spaceId, cursor, { as = 'app', limit = PAGE_LIMIT } = {}) {
      const n = Math.max(1, Math.min(PAGE_LIMIT, Number(limit) || PAGE_LIMIT));
      const path = `/wiki/api/v2/spaces/${enc(spaceId)}/pages?status=current&limit=${n}` + (cursor ? `&cursor=${enc(cursor)}` : '');
      const res = await request({ product: 'confluence', as, path });
      if (res.status === 403 || res.status === 404) return { inaccessible: true, pages: [], nextCursor: null };
      if (!res.ok) throw httpError(res, `Confluence listPages ${spaceId}`);
      const body = (await readJson(res)) ?? {};
      return {
        inaccessible: false,
        pages: (body.results ?? []).map((p) => ({ id: String(p.id), title: p.title, spaceId: String(p.spaceId ?? spaceId), version: p.version })),
        nextCursor: cursorFromNext(body._links?.next),
      };
    },

    /** All current pages in a space, following cursor paging (capped). */
    async listPagesInSpace(spaceId, { as = 'app', maxPages = 2000 } = {}) {
      const pages = [];
      let cursor = null;
      do {
        const r = await client.listPagesPage(spaceId, cursor, { as });
        pages.push(...r.pages);
        cursor = r.nextCursor;
      } while (cursor && pages.length < maxPages);
      return pages.slice(0, maxPages);
    },

    /**
     * True when the CALLING USER may edit the page. Uses
     * GET /wiki/api/v2/pages/{id}/operations as the user; editing is
     * { operation: 'update', targetType: 'page' }.
     * Docs: https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-operation/
     */
    async canEditPage(pageId) {
      const res = await request({ product: 'confluence', as: 'user', path: `/wiki/api/v2/pages/${enc(pageId)}/operations` });
      if (!res.ok) return false;
      return hasOp(await readJson(res), 'update', 'page');
    },

    /**
     * True when the CALLING USER is a space admin. Uses
     * GET /wiki/api/v2/spaces/{id}/operations as the user; admin is
     * { operation: 'administer', targetType: 'space' } (verified on the dev site).
     * Docs: https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-operation/
     */
    async canAdministerSpace(spaceId) {
      const res = await request({ product: 'confluence', as: 'user', path: `/wiki/api/v2/spaces/${enc(spaceId)}/operations` });
      if (!res.ok) return false;
      return hasOp(await readJson(res), 'administer', 'space');
    },
  };
  return client;
}
