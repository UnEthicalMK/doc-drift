// Scan pipeline: page -> links (parser) -> Jira data -> snapshot -> score -> store.
// All API clients and the store are injected, so tests use fakes and the
// Forge entry points pass the real ones.
import { extractStorageLinks } from '../parsers/storageLinks.js';
import { buildPageSnapshot } from './snapshot.js';
import { scorePage } from '../signals/score.js';

/**
 * Scores one already-fetched page and stores the result.
 * @param {object} page Confluence v2 page with storage body
 * @param {{jiraIssues: object[]|null, incidents?: object[], warnings?: string[]}} data
 *   jiraIssues === null means Jira data is unavailable (not connected or
 *   failed): mentioned issues are then skipped, not marked as deleted.
 */
export async function scoreAndStorePage(page, { jiraIssues, incidents = [], warnings = [] }, { store, points }) {
  const links = extractStorageLinks(page.body?.storage?.value ?? '');
  const issueKeys = jiraIssues === null ? [] : links.issueKeys;
  const [confirmations, inboundLinkCount] = await Promise.all([
    store.getConfirmations(page.id),
    store.countInboundLinks(page.id, page.title),
  ]);
  const snapshot = buildPageSnapshot({
    page,
    links: { ...links, issueKeys },
    jiraResults: jiraIssues ?? [],
    incidents,
    owner: { accountId: page.ownerId },
    inboundLinkCount,
    confirmations,
  });
  const result = scorePage(snapshot, { points });
  await store.savePageResult(
    { id: String(page.id), spaceId: page.spaceId, title: page.title, ownerAccountId: page.ownerId, lastEditedAt: snapshot.lastEditedAt },
    result,
    links
  );
  return { status: 'scanned', result, warnings };
}

/**
 * Scans one page interactively ("Rescan now") and stores the result.
 *
 * @param {string} pageId
 * @param {{
 *   confluence: ReturnType<import('../confluence/index.js').createConfluenceClient>,
 *   jira?: ReturnType<import('../jira/index.js').createJiraClient> | null,
 *   store: ReturnType<import('../store/index.js').createStore>,
 *   allowUserFallback?: boolean,
 *   incidentProjectKeys?: string[],
 *   incidents?: object[],
 *   points?: object,
 * }} ctx
 */
export async function scanPage(pageId, ctx) {
  const { confluence, jira } = ctx;
  const warnings = [];

  let got = await confluence.getPage(pageId, { as: 'app' });
  if (got.inaccessible && ctx.allowUserFallback) {
    got = await confluence.getPage(pageId, { as: 'user' });
    if (!got.inaccessible) warnings.push('read-as-user');
  }
  if (got.inaccessible) return { status: 'inaccessible', httpStatus: got.status };
  const page = { ...(got.page ?? {}), id: String(got.page?.id ?? pageId) };

  const { issueKeys } = extractStorageLinks(page.body?.storage?.value ?? '');
  let jiraIssues = [];
  if (issueKeys.length > 0) {
    if (!jira) {
      warnings.push('jira-not-connected');
      jiraIssues = null;
    } else {
      try {
        const r = await jira.fetchIssuesByKeys(issueKeys);
        jiraIssues = r.issues;
        if (r.fallbackChunks) warnings.push('jira-bulkfetch-fallback');
      } catch (e) {
        warnings.push(`jira-error:${e.status ?? 'unknown'}`);
        jiraIssues = null;
      }
    }
  }

  let incidents = ctx.incidents ?? [];
  if (!ctx.incidents && jira && ctx.incidentProjectKeys?.length) {
    try {
      incidents = await jira.fetchIncidents({ projectKeys: ctx.incidentProjectKeys, createdAfter: page.version?.createdAt });
    } catch (e) {
      warnings.push(`incidents-error:${e.status ?? 'unknown'}`);
    }
  }

  return scoreAndStorePage(page, { jiraIssues, incidents, warnings }, ctx);
}
