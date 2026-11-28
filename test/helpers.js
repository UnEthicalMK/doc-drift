// Shared fakes for the pipeline tests.

export const jsonResponse = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});

/**
 * A fake requester: `routes` maps "METHOD product path" (or a function) to a
 * response. Records every call in `calls`.
 */
export function fakeRequester(handler) {
  const calls = [];
  const request = async (req) => {
    const full = { as: 'app', method: 'GET', ...req };
    calls.push(full);
    const res = await handler(full);
    if (!res) throw new Error(`unexpected request ${full.method} ${full.product} ${full.path}`);
    return res;
  };
  request.calls = calls;
  return request;
}

/** In-memory stand-in for the store, same interface as createStore(). */
export function memoryStore() {
  const pages = new Map();
  const confirmations = new Map();
  const links = new Map();
  return {
    saved: [],
    async ensureSchema() {
      return [];
    },
    async savePageResult(page, result, pageLinks) {
      this.saved.push({ page, result, links: pageLinks });
      pages.set(String(page.id), { ...page, ...result, scannedAt: '2026-11-25T00:00:00.000Z' });
      links.set(String(page.id), pageLinks);
    },
    async getPageResult(pageId) {
      return pages.get(String(pageId)) ?? null;
    },
    async listSpaceResults() {
      return [...pages.values()];
    },
    async addConfirmation(pageId, ids) {
      const set = confirmations.get(String(pageId)) ?? new Set();
      for (const id of ids) set.add(id);
      confirmations.set(String(pageId), set);
    },
    async getConfirmations(pageId) {
      return [...(confirmations.get(String(pageId)) ?? [])];
    },
    async countInboundLinks(pageId, title) {
      let n = 0;
      for (const [from, l] of links) {
        if (from === String(pageId)) continue;
        if ((l?.pages ?? []).some((p) => String(p.id) === String(pageId) || (title && p.title?.toLowerCase() === title.toLowerCase()))) n++;
      }
      return n;
    },
  };
}
