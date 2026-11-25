// Scan pipeline: page -> links (parser) -> Jira data -> snapshot -> score -> store.
// All API clients and the store are injected, so tests use fakes and the
// Forge entry points pass the real ones.
import { extractStorageLinks } from '../parsers/storageLinks.js';
import { buildPageSnapshot } from './snapshot.js';
import { scorePage } from '../signals/score.js';

/**
 * Scans one page and stores the result.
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
 * @returns {Promise<{status: 'scanned', result: object, warnings: string[]} | {status: 'inaccessible', httpStatus: number}>}
 */
export async function scanPage(pageId, ctx) {
  const { confluence, jira, store } = ctx;
  const warnings = [];

  let got = await confluence.getPage(pageId, { as: 'app' });
  if (got.inaccessible && ctx.allowUserFallback) {
    got = await confluence.getPage(pageId, { as: 'user' });
    if (!got.inaccessible) warnings.push('read-as-user');
  }
  if (got.inaccessible) return { status: 'inaccessible', httpStatus: got.status };
  const page = got.page ?? {};

  const links = extractStorageLinks(page.body?.storage?.value ?? '');

  // Jira data. If Jira is not connected or fails, we score without it rather
  // than marking every mentioned issue as deleted.
  let jiraResults = [];
  let issueKeys = links.issueKeys;
  if (issueKeys.length > 0) {
    if (!jira) {
      warnings.push('jira-not-connected');
      issueKeys = [];
    } else {
      try {
        const r = await jira.fetchIssuesByKeys(issueKeys);
        jiraResults = r.issues;
        if (r.fallbackChunks) warnings.push('jira-bulkfetch-fallback');
      } catch (e) {
        warnings.push(`jira-error:${e.status ?? 'unknown'}`);
        issueKeys = [];
      }
    }
  }

  let incidents = ctx.incidents ?? [];
  if (!ctx.incidents && jira && ctx.incidentProjectKeys?.length) {
    try {
      incidents = await jira.fetchIncidents({
        projectKeys: ctx.incidentProjectKeys,
        createdAfter: page.version?.createdAt,
      });
    } catch (e) {
      warnings.push(`incidents-error:${e.status ?? 'unknown'}`);
    }
  }

  const [confirmations, inboundLinkCount] = await Promise.all([
    store.getConfirmations(page.id ?? pageId),
    store.countInboundLinks(page.id ?? pageId, page.title),
  ]);

  const snapshot = buildPageSnapshot({
    page,
    links: { ...links, issueKeys },
    jiraResults,
    incidents,
    owner: { accountId: page.ownerId },
    inboundLinkCount,
    confirmations,
  });
  const result = scorePage(snapshot, { points: ctx.points });

  await store.savePageResult(
    {
      id: page.id ?? String(pageId),
      spaceId: page.spaceId,
      title: page.title,
      ownerAccountId: page.ownerId,
      lastEditedAt: snapshot.lastEditedAt,
    },
    result,
    links
  );
  return { status: 'scanned', result, warnings };
}
