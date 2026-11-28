// Gathers the extra data for the "Incident cited it", "Owner gone" and
// "Broken references" signals, once per batch of pages (queue batch, user
// scan step or a single "Rescan now"). Everything is bounded and batched.
//
// Verified on the dev site (2026-11-25, read-only):
// - incident issue types are named "[System] Incident" and "Security Incident"
//   (`issuetype = Incident` matches nothing);
// - JQL `issue in issuesWithRemoteLinksByGlobalId("appId=…&pageId=…")` finds
//   issues remote-linked to pages;
// - GET /rest/api/3/project/search?keys=… returns only projects the caller can
//   see (unknown keys are dropped);
// - POST /wiki/api/v2/users-bulk returns accountStatus (scope read:user:confluence,
//   https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-user/).
//   It also returns names and emails, which we never keep.
import { extractStorageLinks } from '../parsers/storageLinks.js';
import { pageIdFromGlobalId } from './snapshot.js';
import { isRateLimited } from '../http.js';

const MAX_TITLE_CHECKS_PER_PAGE = 10;

/** Short stable hash for page-title link ids (FNV-1a, hex). */
export function titleHash(s) {
  let h = 0x811c9dc5;
  for (const ch of String(s)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const projectOf = (key) => String(key).split('-')[0];

/** accountStatus -> ownerActive: true for active, false for inactive/closed, null if unknown. */
export function ownerActiveFrom(status) {
  if (status === 'active') return true;
  if (status === 'inactive' || status === 'closed') return false;
  return null;
}

/** Confluence's appId inside remote-link globalIds, learned from any Confluence remote link. */
export function appIdFromRemoteLinks(links, pageIds = null) {
  const want = pageIds ? new Set([...pageIds].map(String)) : null;
  for (const l of links ?? []) {
    if (l?.application?.type !== 'com.atlassian.confluence') continue;
    const m = /(?:^|&)appId=([0-9a-f-]{8,64})(?:&|$)/i.exec(l.globalId ?? '');
    if (!m) continue;
    // Only trust a link that points at a page we just read: older issues can carry
    // links from a previous Confluence app link with a different (dead) appId.
    if (want && !want.has(pageIdFromGlobalId(l.globalId))) continue;
    return m[1];
  }
  return null;
}

export const APP_IDS_KEY = 'confluence_app_ids';
const MAX_APP_IDS = 3;

/** Confluence app-link ids learned from verified remote links, newest first. */
export async function knownAppIds(store) {
  const ids = await store.getState(APP_IDS_KEY);
  return Array.isArray(ids) ? ids : [];
}

/** Remember a verified Confluence app-link id (newest first, at most 3). */
export async function rememberAppId(store, id) {
  const ids = [id, ...(await knownAppIds(store)).filter((x) => x !== id)].slice(0, MAX_APP_IDS);
  await store.setState(APP_IDS_KEY, ids);
  return ids;
}

/**
 * @param {object[]} pages Confluence pages (with storage body) in this batch
 * @param {{confluence, jira, store}} deps
 * @param {{as?: 'app'|'user'}} opts who reads Confluence (background = app, user scans = user)
 * @returns {Promise<{jiraIssues: object[]|null, visibleProjects: Set<string>|null,
 *   incidents: object[], ownerStatus: Map<string,string>, brokenPagesById: Map<string, object[]>, notes: string[]}>}
 */
export async function gatherSignals(pages, deps, { as = 'app' } = {}) {
  const { confluence, jira, store } = deps;
  const notes = [];
  const linksById = new Map(pages.map((p) => [String(p.id), extractStorageLinks(p.body?.storage?.value ?? '')]));
  const allKeys = [...new Set([...linksById.values()].flatMap((l) => l.issueKeys))];

  // 1. Issues (one bounded lookup) + which of their projects the app can see.
  let jiraIssues = [];
  let visibleProjects = null;
  let jiraQueries = 0;
  if (allKeys.length) {
    if (!jira) jiraIssues = null;
    else {
      try {
        const r = await jira.fetchIssuesByKeys(allKeys);
        jiraIssues = r.issues;
        jiraQueries = r.queries ?? 0;
      } catch (e) {
        if (isRateLimited(e)) throw e;
        notes.push(`jira-error:${e.status ?? 'unknown'}`);
        jiraIssues = null;
      }
      if (jiraIssues) {
        const returned = new Set(jiraIssues.map((i) => String(i.key).toUpperCase()));
        const missing = allKeys.filter((k) => !returned.has(k));
        if (missing.length) {
          try {
            visibleProjects = await jira.visibleProjectKeys([...new Set(missing.map(projectOf))]);
          } catch (e) {
            if (isRateLimited(e)) throw e;
            visibleProjects = new Set(); // unknown -> never call anything broken
          }
        }
      }
    }
  }

  // 2. Incidents linking these pages, created after the oldest last edit in the batch.
  let incidents = [];
  if (jira && pages.length) {
    try {
      const typeIds = await cached(store, 'incident_issue_type_ids', () => jira.incidentIssueTypeIds());
      if (typeIds.length) {
        let appIds = await knownAppIds(store);
        if (!appIds.length) {
          const pageIds = pages.map((p) => String(p.id));
          for (const key of allKeys.slice(0, 3)) {
            const id = appIdFromRemoteLinks(await jira.getRemoteLinks(key), pageIds);
            if (id) {
              appIds = await rememberAppId(store, id);
              break;
            }
          }
        }
        const edits = pages.map((p) => Date.parse(p.version?.createdAt ?? '')).filter(Number.isFinite);
        const createdAfter = edits.length ? new Date(Math.min(...edits)).toISOString() : null;
        incidents = await jira.incidentsForPages({ pageIds: pages.map((p) => String(p.id)), appIds, typeIds, createdAfter });
        console.log(`doc-drift incident lookup: pages=${pages.length} types=${typeIds.length} appIds=${appIds.length} found=${incidents.length}`);
      }
    } catch (e) {
      if (isRateLimited(e)) throw e;
      notes.push(`incidents-error:${e.status ?? e.message}`);
    }
  }

  // 3. Owner status (one bulk call; only the status is kept).
  let ownerStatus = new Map();
  const owners = [...new Set(pages.map((p) => p.ownerId ?? p.authorId).filter(Boolean))];
  if (owners.length) {
    try {
      ownerStatus = await confluence.getUserStatuses(owners);
    } catch (e) {
      if (isRateLimited(e)) throw e;
      notes.push(`owner-status-error:${e.status ?? 'unknown'}`);
    }
  }

  // 4. Links to page titles in the same space that no longer resolve.
  const brokenPagesById = new Map();
  for (const p of pages) {
    const titles = (linksById.get(String(p.id))?.pages ?? []).filter((l) => l.title && !l.spaceKey).slice(0, MAX_TITLE_CHECKS_PER_PAGE);
    const broken = [];
    for (const l of titles) {
      try {
        const found = await confluence.pageTitleExists(p.spaceId, l.title, { as });
        if (found === false) broken.push({ kind: 'page', id: `t-${titleHash(`${p.spaceId}:${l.title.toLowerCase()}`)}`, title: l.title });
      } catch (e) {
        if (isRateLimited(e)) throw e;
      }
    }
    if (broken.length) brokenPagesById.set(String(p.id), broken);
  }

  return { jiraIssues, visibleProjects, incidents, ownerStatus, brokenPagesById, notes, jiraQueries };
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const EMPTY_CACHE_TTL_MS = 10 * 60 * 1000;

/**
 * Cached lookup in app_state as {value, at}. A non-empty value is reused for a day;
 * an empty one only for 10 minutes (e.g. incident types on a site with no JSM project
 * yet must be found once the admin creates one). Old raw values count as stale.
 */
export async function cached(store, key, load, { now = Date.now } = {}) {
  const hit = await store.getState(key);
  if (hit && typeof hit === 'object' && !Array.isArray(hit) && 'at' in hit) {
    const empty = Array.isArray(hit.value) ? hit.value.length === 0 : hit.value == null;
    const age = now() - Date.parse(hit.at);
    if (Number.isFinite(age) && age >= 0 && age < (empty ? EMPTY_CACHE_TTL_MS : CACHE_TTL_MS)) return hit.value;
  }
  const value = await load();
  await store.setState(key, { value, at: new Date(now()).toISOString() });
  return value;
}

/** The per-page slice of gathered signals, in the shape scoreAndStorePage takes. */
export function signalsForPage(page, g) {
  const owner = page.ownerId ?? page.authorId ?? null;
  return {
    jiraIssues: g.jiraIssues,
    visibleProjects: g.visibleProjects,
    incidents: g.incidents,
    owner: { accountId: owner, active: owner ? ownerActiveFrom(g.ownerStatus.get(owner)) : null },
    missingPageRefs: g.brokenPagesById.get(String(page.id)) ?? [],
  };
}

export { pageIdFromGlobalId };
