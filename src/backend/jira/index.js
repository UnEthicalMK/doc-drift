// Jira REST v3 client.
// Spike findings: /rest/api/3/search/jql rejects unbounded JQL (HTTP 400), so
// every query here is bounded by keys, projects or dates. Remote links carry
// globalId "appId=...&pageId=<id>" for Confluence pages.
import { readJson, enc, httpError } from '../http.js';
import { buildKeyJql, normaliseKeys } from '../scan/snapshot.js';

export const ISSUE_FIELDS = ['status', 'statuscategorychangedate'];
const KEYS_PER_QUERY = 50;
const BULKFETCH_MAX = 100;
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]+$/;

/** JQL date literal "yyyy/MM/dd HH:mm" (UTC) from an ISO timestamp. */
export function jqlDate(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error('jqlDate needs a valid timestamp');
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/**
 * @param {{request: import('../http.js').Requester}} deps
 */
export function createJiraClient({ request }) {
  const searchAll = async (jql, fields, { maxIssues = 1000 } = {}) => {
    const issues = [];
    let nextPageToken;
    do {
      const body = { jql, fields, maxResults: 100 };
      if (nextPageToken) body.nextPageToken = nextPageToken;
      const res = await request({ product: 'jira', method: 'POST', path: '/rest/api/3/search/jql', body });
      if (!res.ok) {
        const err = httpError(res, 'Jira search');
        err.body = await readJson(res);
        throw err;
      }
      const page = (await readJson(res)) ?? {};
      issues.push(...(page.issues ?? []));
      nextPageToken = page.isLast === true ? undefined : page.nextPageToken;
    } while (nextPageToken && issues.length < maxIssues);
    return issues;
  };

  const bulkFetch = async (keys) => {
    const issues = [];
    const errors = [];
    for (let i = 0; i < keys.length; i += BULKFETCH_MAX) {
      const body = { issueIdsOrKeys: keys.slice(i, i + BULKFETCH_MAX), fields: ISSUE_FIELDS };
      const res = await request({ product: 'jira', method: 'POST', path: '/rest/api/3/issue/bulkfetch', body });
      if (!res.ok) throw httpError(res, 'Jira bulkfetch');
      const page = (await readJson(res)) ?? {};
      issues.push(...(page.issues ?? []));
      errors.push(...(page.issueErrors ?? []));
    }
    return { issues, errors };
  };

  return {
    /**
     * Status data for the given issue keys. Uses bounded JQL in chunks of 50
     * and falls back to bulkfetch for a chunk Jira rejects with HTTP 400.
     * Other errors (e.g. 429) are thrown with .status and .retryAfter.
     * @returns {Promise<{issues: object[], fallbackChunks: number, queries: number}>}
     */
    async fetchIssuesByKeys(keys) {
      const valid = normaliseKeys(keys);
      const queries = buildKeyJql(valid, { chunkSize: KEYS_PER_QUERY });
      const issues = [];
      let fallbackChunks = 0;
      for (let i = 0; i < queries.length; i++) {
        try {
          issues.push(...(await searchAll(queries[i], ISSUE_FIELDS)));
        } catch (e) {
          if (e.status !== 400) throw e;
          fallbackChunks++;
          const r = await bulkFetch(valid.slice(i * KEYS_PER_QUERY, (i + 1) * KEYS_PER_QUERY));
          issues.push(...r.issues);
        }
      }
      return { issues, fallbackChunks, queries: queries.length };
    },

    /**
     * Of the given tracked keys, those whose status category changed at or
     * after `sinceIso`. JQL field statusCategoryChangedDate (verified on the
     * dev site), bounded by key lists of 50.
     * @returns {Promise<string[]>}
     */
    async keysWithStatusChangeSince(keys, sinceIso) {
      const since = jqlDate(sinceIso);
      const out = [];
      for (const q of buildKeyJql(keys, { chunkSize: KEYS_PER_QUERY })) {
        const jql = q.replace(' ORDER BY key', ` AND statusCategoryChangedDate >= "${since}" ORDER BY key`);
        try {
          out.push(...(await searchAll(jql, ['statuscategorychangedate'])).map((i) => i.key));
        } catch (e) {
          if (e.status !== 400) throw e; // a deleted key in this chunk: skip it, the page scan will catch it
        }
      }
      return out;
    },

    /** Remote links of one issue (empty on 403/404). */
    async getRemoteLinks(issueKey) {
      const res = await request({ product: 'jira', path: `/rest/api/3/issue/${enc(issueKey)}/remotelink` });
      if (res.status === 403 || res.status === 404) return [];
      if (!res.ok) throw httpError(res, `Jira remotelink ${issueKey}`);
      const links = await readJson(res);
      return Array.isArray(links) ? links : links ? [links] : [];
    },

    /**
     * Incidents in the given projects created on or after `createdAfter`,
     * each with its remote links, so the snapshot builder can match them to
     * pages.
     * @param {{projectKeys: string[], createdAfter?: string, maxIssues?: number}} opts
     */
    async fetchIncidents({ projectKeys, createdAfter, maxIssues = 200 } = {}) {
      const projects = (projectKeys ?? []).map((p) => String(p).toUpperCase()).filter((p) => PROJECT_KEY_RE.test(p));
      if (projects.length === 0) return [];
      let since = '';
      if (createdAfter) {
        const day = String(createdAfter).slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('createdAfter must start with a YYYY-MM-DD date');
        since = ` AND created >= "${day}"`;
      }
      const jql = `project in (${projects.join(', ')})${since} ORDER BY created DESC`;
      const issues = (await searchAll(jql, ['created'], { maxIssues })).slice(0, maxIssues);
      const out = [];
      for (const issue of issues) {
        const res = await request({ product: 'jira', path: `/rest/api/3/issue/${enc(issue.key)}/remotelink` });
        const links = res.ok ? await readJson(res) : null;
        out.push({
          key: issue.key,
          fields: { created: issue.fields?.created ?? null },
          remoteLinks: Array.isArray(links) ? links : links ? [links] : [],
        });
      }
      return out;
    },
  };
}
