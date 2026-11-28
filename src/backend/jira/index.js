// Jira REST v3 client.
// Spike findings: /rest/api/3/search/jql rejects unbounded JQL (HTTP 400), so
// every query here is bounded by keys, projects or dates. Remote links carry
// globalId "appId=...&pageId=<id>" for Confluence pages.
import { readJson, enc, httpError } from '../http.js';
import { buildKeyJql, normaliseKeys } from '../scan/snapshot.js';

export const ISSUE_FIELDS = ['status', 'statuscategorychangedate'];
const KEYS_PER_QUERY = 50;
const BULKFETCH_MAX = 100;
const GLOBALS_PER_QUERY = 100;
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]+$/;

/**
 * Timezone-free JQL lower bound for a timestamp: a relative "-Nm" (minutes before now).
 * Absolute JQL dates ("yyyy/MM/dd HH:mm") are read in the caller's Jira timezone, so a
 * UTC literal on a site in UTC-5 lands five hours late and silently drops results.
 * Rounded up by a minute, so it can include up to ~2 minutes more than asked; callers
 * compare exact timestamps afterwards (the scorer does, per page).
 */
export function jqlDate(iso, nowMs = Date.now()) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error('jqlDate needs a valid timestamp');
  const minutes = Math.max(1, Math.ceil((nowMs - ms) / 60000) + 1);
  return `-${minutes}m`;
}

/**
 * @param {{request: import('../http.js').Requester, now?: () => number}} deps
 */
export function createJiraClient({ request, now = () => Date.now() }) {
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
      const since = jqlDate(sinceIso, now());
      const out = [];
      for (const q of buildKeyJql(keys, { chunkSize: KEYS_PER_QUERY })) {
        const jql = q.replace(' ORDER BY key', ` AND statusCategoryChangedDate >= ${since} ORDER BY key`);
        try {
          out.push(...(await searchAll(jql, ['statuscategorychangedate'])).map((i) => i.key));
        } catch (e) {
          if (e.status !== 400) throw e; // a deleted key in this chunk: skip it, the page scan will catch it
        }
      }
      return out;
    },

    /** Ids of incident issue types ("[System] Incident", "Security Incident", …; not post-incident reviews or requests). */
    async incidentIssueTypeIds() {
      const res = await request({ product: 'jira', path: '/rest/api/3/issuetype' });
      if (!res.ok) throw httpError(res, 'Jira issuetype');
      const types = (await readJson(res)) ?? [];
      // "[System] Incident", "Incident", "Security Incident" — not "Submit a request or incident"
      // or "[System] Post-incident review".
      const isIncident = (name) => /^(\[system\]\s*)?([a-z]+\s+)?incident$/i.test(name) && !/request|review/i.test(name);
      return types.filter((t) => isIncident(String(t?.name ?? '').trim())).map((t) => String(t.id)).filter((id) => /^\d+$/.test(id));
    },

    /**
     * Which of these project keys the app can see (GET /rest/api/3/project/search?keys=…
     * returns only visible projects; unknown keys are dropped — verified on the dev site).
     * @returns {Promise<Set<string>>}
     */
    async visibleProjectKeys(projectKeys) {
      const keys = [...new Set((projectKeys ?? []).map((k) => String(k).toUpperCase()).filter((k) => PROJECT_KEY_RE.test(k)))];
      const visible = new Set();
      for (let i = 0; i < keys.length; i += 50) {
        const chunk = keys.slice(i, i + 50);
        const res = await request({ product: 'jira', path: `/rest/api/3/project/search?maxResults=50&${chunk.map((k) => `keys=${enc(k)}`).join('&')}` });
        if (!res.ok) throw httpError(res, 'Jira project search');
        for (const p of (await readJson(res))?.values ?? []) visible.add(String(p.key).toUpperCase());
      }
      return visible;
    },

    /**
     * Incidents that cite any of these pages, created at/after `createdAfter`:
     *  a) remote-linked to a page: issuesWithRemoteLinksByGlobalId (needs Confluence's app-link ids;
     *     a site can have more than one, so every known id is tried);
     *  b) mentioning the page id in text (verified against the description).
     * Bounded by incident issue types (and the date for text search); at most `maxIssues`.
     * @returns {Promise<{key: string, fields: {created: string}, remoteLinks: object[], descriptionPageIds: string[]}[]>}
     */
    async incidentsForPages({ pageIds, appIds, appId, typeIds, createdAfter, maxIssues = 50 }) {
      const ids = [...new Set((pageIds ?? []).map(String))].filter((id) => /^\d+$/.test(id)).slice(0, 100);
      const types = (typeIds ?? []).map(String).filter((t) => /^\d+$/.test(t));
      if (!ids.length || !types.length) return [];
      const typeClause = `issuetype in (${types.join(', ')})`;
      const since = createdAfter ? ` AND created >= ${jqlDate(createdAfter, now())}` : '';
      const found = new Map();

      const apps = [...new Set([...(appIds ?? []), ...(appId ? [appId] : [])])].filter((a) => /^[0-9a-f-]{8,64}$/i.test(String(a)));
      const globals = apps.flatMap((a) => ids.map((id) => `"appId=${a}&pageId=${id}"`));
      for (let i = 0; i < globals.length && found.size < maxIssues; i += GLOBALS_PER_QUERY) {
        const chunk = globals.slice(i, i + GLOBALS_PER_QUERY).join(', ');
        const hits = await searchAll(`issue in issuesWithRemoteLinksByGlobalId(${chunk}) AND ${typeClause}${since} ORDER BY created DESC`, ['created'], { maxIssues });
        for (const h of hits) found.set(h.key, { key: h.key, fields: { created: h.fields?.created ?? null }, remoteLinks: [], descriptionPageIds: [] });
      }
      for (const inc of [...found.values()].slice(0, maxIssues)) inc.remoteLinks = await this.getRemoteLinks(inc.key);

      if (since) {
        const text = ids.map((id) => `text ~ "\\"${id}\\""`).join(' OR ');
        const hits = await searchAll(`${typeClause}${since} AND (${text}) ORDER BY created DESC`, ['created', 'description'], { maxIssues });
        for (const i of hits) {
          const desc = JSON.stringify(i.fields?.description ?? '');
          const mentioned = ids.filter((id) => new RegExp(`(pageId=|/pages/)${id}(?!\\d)`).test(desc));
          if (!mentioned.length) continue;
          const inc = found.get(i.key) ?? { key: i.key, fields: { created: i.fields?.created ?? null }, remoteLinks: [], descriptionPageIds: [] };
          inc.descriptionPageIds = [...new Set([...inc.descriptionPageIds, ...mentioned])];
          found.set(i.key, inc);
        }
      }
      return [...found.values()].slice(0, maxIssues);
    },

    // ---- settings + demo data ----

    /** Is Jira connected to this installation? (GET /rest/api/3/serverInfo as the app) */
    async isConnected() {
      try {
        const res = await request({ product: 'jira', path: '/rest/api/3/serverInfo' });
        return res.ok;
      } catch {
        return false;
      }
    },

    /** Projects the user can see (for the demo project picker). */
    async listProjects() {
      const res = await request({ product: 'jira', as: 'user', path: '/rest/api/3/project/search?maxResults=50&orderBy=key' });
      if (!res.ok) throw httpError(res, 'Jira project list');
      return ((await readJson(res))?.values ?? []).map((p) => ({ key: p.key, name: p.name, type: p.projectTypeKey }));
    },

    /** Issue types the user can create in a project: [{id, name}]. */
    async projectIssueTypes(projectKey) {
      const res = await request({ product: 'jira', as: 'user', path: `/rest/api/3/issue/createmeta/${enc(projectKey)}/issuetypes` });
      if (!res.ok) throw httpError(res, `Jira createmeta ${projectKey}`);
      const body = (await readJson(res)) ?? {};
      return (body.issueTypes ?? body.values ?? []).filter((t) => !t.subtask).map((t) => ({ id: String(t.id), name: t.name }));
    },

    /** POST /rest/api/3/issue as the user (write:jira-work). */
    async createIssue({ projectKey, issueTypeId, summary, text }) {
      const fields = { project: { key: projectKey }, issuetype: { id: String(issueTypeId) }, summary };
      if (text) fields.description = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
      const res = await request({ product: 'jira', as: 'user', method: 'POST', path: '/rest/api/3/issue', body: { fields } });
      if (!res.ok) throw httpError(res, `Jira create issue in ${projectKey}`);
      const j = await readJson(res);
      return { id: String(j.id), key: j.key };
    },

    /** Moves an issue to the first transition whose target status category is Done. */
    async transitionToDone(issueKey) {
      const res = await request({ product: 'jira', as: 'user', path: `/rest/api/3/issue/${enc(issueKey)}/transitions` });
      if (!res.ok) throw httpError(res, `Jira transitions ${issueKey}`);
      const t = ((await readJson(res))?.transitions ?? []).find((x) => x?.to?.statusCategory?.key === 'done');
      if (!t) throw new Error(`No transition to Done for ${issueKey}`);
      const r2 = await request({ product: 'jira', as: 'user', method: 'POST', path: `/rest/api/3/issue/${enc(issueKey)}/transitions`, body: { transition: { id: String(t.id) } } });
      if (!r2.ok) throw httpError(r2, `Jira transition ${issueKey}`);
      return true;
    },

    /** POST /rest/api/3/issue/{key}/remotelink as the user (write:jira-work). */
    async createRemoteLink(issueKey, { globalId, url, title, relationship = 'mentioned in' }) {
      const body = { relationship, object: { url, title } };
      if (globalId) {
        body.globalId = globalId;
        body.application = { type: 'com.atlassian.confluence', name: 'Confluence' };
      }
      const res = await request({ product: 'jira', as: 'user', method: 'POST', path: `/rest/api/3/issue/${enc(issueKey)}/remotelink`, body });
      if (!res.ok) throw httpError(res, `Jira remote link ${issueKey}`);
      return true;
    },

    /** DELETE /rest/api/3/issue/{key} as the user (write:jira-work). 404 counts as done. */
    async deleteIssue(issueKey) {
      const res = await request({ product: 'jira', as: 'user', method: 'DELETE', path: `/rest/api/3/issue/${enc(issueKey)}` });
      if (!res.ok && res.status !== 404) throw httpError(res, `Jira delete issue ${issueKey}`);
      return true;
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
