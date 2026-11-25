// Jira REST v3 client.
// Spike findings: /rest/api/3/search/jql rejects unbounded JQL (HTTP 400), so
// every query here is bounded by keys, projects or dates. Remote links carry
// globalId "appId=...&pageId=<id>" for Confluence pages.
import { readJson, enc } from '../http.js';
import { buildKeyJql, normaliseKeys } from '../scan/snapshot.js';

export const ISSUE_FIELDS = ['status', 'statuscategorychangedate'];
const KEYS_PER_QUERY = 50;
const BULKFETCH_MAX = 100;
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]+$/;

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
        const err = new Error(`Jira search failed: HTTP ${res.status}`);
        err.status = res.status;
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
      if (!res.ok) throw new Error(`Jira bulkfetch failed: HTTP ${res.status}`);
      const page = (await readJson(res)) ?? {};
      issues.push(...(page.issues ?? []));
      errors.push(...(page.issueErrors ?? []));
    }
    return { issues, errors };
  };

  return {
    /**
     * Status data for the given issue keys. Uses bounded JQL in chunks and
     * falls back to bulkfetch for a chunk Jira rejects with HTTP 400 (for
     * example because one key was deleted).
     * @returns {Promise<{issues: object[], fallbackChunks: number}>}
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
      return { issues, fallbackChunks };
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
