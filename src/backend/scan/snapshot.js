// Page snapshot builder: turns raw Confluence / Jira data into the snapshot
// shape that signals/score.js expects. Pure functions only: callers fetch the
// data, these functions only reshape it.

const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;
const PAGE_LINK_RELATIONSHIPS = ['mentioned in', 'wiki page'];

/** Upper-cases, validates and de-duplicates issue keys, keeping first-seen order. */
export function normaliseKeys(keys) {
  const out = [];
  const seen = new Set();
  for (const k of keys ?? []) {
    const key = String(k ?? '').trim().toUpperCase();
    if (!ISSUE_KEY_RE.test(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * Builds bounded JQL queries for a list of issue keys, in chunks, because
 * /rest/api/3/search/jql rejects unbounded queries.
 *
 * To verify once the platform is reachable: Jira may answer HTTP 400 for the
 * whole query when one key in `key in (...)` was deleted or is not visible.
 * If so, the caller should fall back to POST /rest/api/3/issue/bulkfetch
 * (which reports missing keys separately) or retry the chunk key by key.
 * @returns {string[]} e.g. ['key in (PLAT-1, PLAT-2) ORDER BY key']
 */
export function buildKeyJql(keys, { chunkSize = 50 } = {}) {
  if (!Number.isInteger(chunkSize) || chunkSize < 1) throw new RangeError('chunkSize must be a positive integer');
  const valid = normaliseKeys(keys);
  const out = [];
  for (let i = 0; i < valid.length; i += chunkSize) {
    out.push(`key in (${valid.slice(i, i + chunkSize).join(', ')}) ORDER BY key`);
  }
  return out;
}

/** Collects issues from one search response, several (chunked) responses, or a plain array. */
export function collectIssues(results) {
  const list = Array.isArray(results) ? results : results ? [results] : [];
  const issues = [];
  for (const r of list) {
    if (Array.isArray(r?.issues)) issues.push(...r.issues);
    else if (r?.key) issues.push(r);
  }
  return issues;
}

const statusCategoryOf = (issue) => {
  const sc = issue?.fields?.status?.statusCategory;
  if (!sc) return null;
  return { key: sc.key ?? null, name: sc.name ?? null };
};

/**
 * Pulls the page id out of a Confluence remote-link globalId, e.g.
 * "appId=8b97f84e-...&pageId=3801089" -> "3801089".
 */
export function pageIdFromGlobalId(globalId) {
  if (typeof globalId !== 'string') return null;
  for (const part of globalId.split('&')) {
    const [k, v] = part.split('=');
    if (k === 'pageId' && /^\d+$/.test(v ?? '')) return v;
  }
  return null;
}

/** True when a Jira remote link points at the given Confluence page. */
export function remoteLinkTargetsPage(link, pageId) {
  if (!link || pageId == null) return false;
  if (pageIdFromGlobalId(link.globalId) !== String(pageId)) return false;
  const rel = String(link.relationship ?? '').trim().toLowerCase();
  return PAGE_LINK_RELATIONSHIPS.includes(rel);
}

const labelNames = (labels) => {
  const raw = Array.isArray(labels) ? labels : Array.isArray(labels?.results) ? labels.results : [];
  return raw.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean);
};

/**
 * Builds the snapshot score.js expects.
 *
 * @param {object} input
 * @param {object} input.page          Confluence page: { id, version: { createdAt }, ownerId, labels }
 * @param {object} input.links         storageLinks output: { issueKeys, pages }
 * @param {object|object[]} input.jiraResults  search/jql response(s) for the mentioned keys
 *                                     (fields status, statuscategorychangedate). A key with
 *                                     no matching issue counts as deleted or inaccessible.
 * @param {object[]} input.incidents   incident issues: { key, fields: { created }, remoteLinks: [...] }
 * @param {object} input.owner         { accountId?, active?, inSpaceTeam? } (unknown = null)
 * @param {number} input.inboundLinkCount
 * @param {string[]} input.missingPageRefs  ids/titles of linked pages that no longer exist
 * @param {string[]} input.confirmations    evidence ids confirmed "Still accurate"
 */
export function buildPageSnapshot(input = {}) {
  const page = input.page ?? {};
  const pageId = page.id != null ? String(page.id) : null;

  const found = new Map();
  for (const issue of collectIssues(input.jiraResults)) {
    if (issue?.key) found.set(String(issue.key).toUpperCase(), issue);
  }

  // A key Jira did not return is "deleted" only when its project is visible to
  // the app; a key from a project the app can't see is unknown (exists: null),
  // never broken. Without project info (older callers) missing means deleted.
  const visible = input.visibleProjects instanceof Set ? input.visibleProjects : null;
  const mentionedIssues = normaliseKeys(input.links?.issueKeys).map((key) => {
    const issue = found.get(key);
    if (!issue) {
      const exists = visible ? (visible.has(key.split('-')[0]) ? false : null) : false;
      return { key, statusCategory: null, statusCategoryChangedAt: null, exists };
    }
    return {
      key,
      statusCategory: statusCategoryOf(issue),
      statusCategoryChangedAt: issue.fields?.statuscategorychangedate ?? null,
      exists: true,
    };
  });

  const incidentLinks = [];
  const seen = new Set();
  for (const inc of input.incidents ?? []) {
    const key = inc?.key ? String(inc.key).toUpperCase() : null;
    if (!key || seen.has(key)) continue;
    const linked = (inc.remoteLinks ?? []).some((l) => remoteLinkTargetsPage(l, pageId));
    const mentioned = (inc.descriptionPageIds ?? []).map(String).includes(pageId);
    if (!linked && !mentioned) continue;
    seen.add(key);
    incidentLinks.push({ key, createdAt: inc.fields?.created ?? inc.createdAt ?? null });
  }

  const owner = input.owner ?? {};
  const brokenRefs = (input.missingPageRefs ?? []).map((r) =>
    typeof r === 'object' && r ? { kind: 'page', id: String(r.id), ...(r.title ? { title: r.title } : {}) } : { kind: 'page', id: String(r) }
  );

  return {
    pageId,
    lastEditedAt: page.version?.createdAt ?? page.lastEditedAt ?? null,
    ownerAccountId: owner.accountId ?? page.ownerId ?? null,
    labels: labelNames(page.labels),
    mentionedIssues,
    incidentLinks,
    ownerActive: typeof owner.active === 'boolean' ? owner.active : null,
    ownerInSpaceTeam: typeof owner.inSpaceTeam === 'boolean' ? owner.inSpaceTeam : null,
    brokenRefs,
    inboundLinkCount: Number.isFinite(input.inboundLinkCount) ? input.inboundLinkCount : 0,
    confirmations: Array.isArray(input.confirmations) ? [...input.confirmations] : [],
  };
}
