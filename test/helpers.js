// Shared fakes for the pipeline tests.
import { finaliseEvidence } from '../src/backend/signals/score.js';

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

/**
 * In-memory stand-in for the store, same interface and semantics as
 * createStore(): stores all evidence with base points, splits active and
 * confirmed evidence on read, keeps who/when for confirmations.
 */
export function memoryStore({ now = () => new Date('2026-11-25T19:00:00.000Z') } = {}) {
  const pages = new Map();
  const evidence = new Map();
  const confirmations = new Map(); // pageId -> Map(evidenceId -> {accountId, confirmedAt})
  const links = new Map();
  const ownerIds = new Map();
  const confMap = (pageId) => {
    if (!confirmations.has(String(pageId))) confirmations.set(String(pageId), new Map());
    return confirmations.get(String(pageId));
  };
  return {
    saved: [],
    writes: 0,
    async ensureSchema() {
      return [];
    },
    async savePageResult(page, result, pageLinks) {
      this.saved.push({ page, result, links: pageLinks });
      const { score, colour, label, blastRadius, ignored } = result;
      pages.set(String(page.id), {
        pageId: String(page.id), spaceId: page.spaceId, title: page.title, score, colour, label, blastRadius, ignored,
        lastEditedAt: page.lastEditedAt, scannedAt: now().toISOString(),
      });
      ownerIds.set(String(page.id), page.ownerId ?? page.authorId ?? null);
      evidence.set(String(page.id), (result.allEvidence ?? [...result.evidence, ...result.suppressed]).map((e) => ({ ...e })));
      links.set(String(page.id), pageLinks);
    },
    async getStoredEvidence(pageId) {
      return (evidence.get(String(pageId)) ?? []).map((e) => ({ ...e }));
    },
    async getPageResult(pageId) {
      const p = pages.get(String(pageId));
      if (!p) return null;
      const conf = confMap(pageId);
      const final = finaliseEvidence(await this.getStoredEvidence(pageId), [...conf.keys()]);
      return {
        ...p,
        evidence: final.evidence,
        suppressed: final.suppressed.map((e) => ({ ...e, confirmedBy: conf.get(e.id).accountId, confirmedAt: conf.get(e.id).confirmedAt })),
      };
    },
    async updatePageScore(pageId, { score, colour, label }) {
      this.writes++;
      Object.assign(pages.get(String(pageId)), { score, colour, label });
    },
    async listSpaceResults(spaceId) {
      return [...pages.values()].filter((p) => spaceId == null || String(p.spaceId) === String(spaceId));
    },
    // ---- automatic scanning ----
    unreadable: new Map(),
    runs: new Map(),
    state: new Map(),
    async pagesLinkingIssue(key) {
      return [...links].filter(([, l]) => (l?.issueKeys ?? []).includes(String(key).toUpperCase())).map(([id]) => id);
    },
    async trackedIssueKeys() {
      return [...new Set([...links.values()].flatMap((l) => l?.issueKeys ?? []))].sort();
    },
    async knownPageIds(ids) {
      return new Set((ids ?? []).map(String).filter((id) => pages.has(id)));
    },
    async scannedPages() {
      return [...pages.values()].map((p) => ({ pageId: p.pageId, spaceId: p.spaceId, lastEditedAt: p.lastEditedAt }));
    },
    async recordUnreadable(spaceId, spaceKey) {
      const prev = this.unreadable.get(String(spaceId));
      this.unreadable.set(String(spaceId), { spaceId: String(spaceId), spaceKey: spaceKey ?? prev?.spaceKey ?? null, pagesSeen: (prev?.pagesSeen ?? 0) + 1 });
    },
    async listUnreadableSpaces() {
      return [...this.unreadable.values()];
    },
    async startRun({ runId, kind, spaceId = null }) {
      this.runs.set(runId, { runId, kind, spaceId, startedAt: now().toISOString(), endedAt: null, queued: 0, scanned: 0, skipped: 0, unreadable: 0, failed: 0, requeued: 0 });
    },
    async addRunCounts(runId, counts) {
      const r = this.runs.get(runId);
      if (!r) return;
      for (const [k, v] of Object.entries(counts ?? {})) if (k in r && typeof r[k] === 'number') r[k] += Number(v) || 0;
      r.endedAt = now().toISOString();
    },
    async latestRun({ spaceId = null, kind = null } = {}) {
      const all = [...this.runs.values()].filter((r) => (!spaceId || r.spaceId === String(spaceId)) && (!kind || r.kind === kind));
      return all.at(-1) ?? null;
    },
    async getState(key) {
      return this.state.has(key) ? structuredClone(this.state.get(key)) : null;
    },
    async setState(key, value) {
      this.state.set(key, structuredClone(value));
    },
    async addConfirmation(pageId, ids, accountId) {
      this.writes++;
      for (const id of ids) confMap(pageId).set(id, { accountId: accountId ?? null, confirmedAt: now().toISOString() });
    },
    async removeConfirmation(pageId, evidenceId) {
      this.writes++;
      confMap(pageId).delete(evidenceId);
    },
    async getConfirmations(pageId) {
      return [...confMap(pageId).keys()];
    },
    async getConfirmationDetails(pageId) {
      return [...confMap(pageId)].map(([evidenceId, c]) => ({ evidenceId, ...c }));
    },
    async linkedPageIds(pageId) {
      const id = String(pageId);
      const outbound = (links.get(id)?.pages ?? []).map((p) => String(p.id ?? '')).filter((t) => /^\d+$/.test(t) && t !== id);
      const inbound = [...links].filter(([from, l]) => from !== id && (l?.pages ?? []).some((p) => String(p.id) === id)).map(([from]) => from);
      return { outbound, inbound };
    },
    async pageOwnerId(pageId) {
      return ownerIds.get(String(pageId)) ?? null;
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
