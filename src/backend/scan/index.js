// Scan pipeline: page -> links (parser) -> Jira data + other signals -> snapshot -> score -> store.
// All API clients and the store are injected, so tests use fakes and the
// Forge entry points pass the real ones.
import { extractStorageLinks } from '../parsers/storageLinks.js';
import { buildPageSnapshot } from './snapshot.js';
import { scorePage } from '../signals/score.js';
import { gatherSignals, signalsForPage } from './signals.js';

/**
 * Scores one already-fetched page and stores the result.
 * @param {object} page Confluence v2 page with storage body
 * @param {{jiraIssues: object[]|null, visibleProjects?: Set<string>|null, incidents?: object[],
 *   owner?: {accountId?: string, active?: boolean|null}, missingPageRefs?: object[], warnings?: string[]}} data
 *   jiraIssues === null means Jira data is unavailable (not connected or
 *   failed): mentioned issues are then skipped, not marked as deleted.
 */
export async function scoreAndStorePage(page, data, { store, points }) {
  const { jiraIssues, visibleProjects = null, incidents = [], owner = {}, missingPageRefs = [], warnings = [] } = data;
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
    visibleProjects,
    incidents,
    owner: { accountId: owner.accountId ?? page.ownerId ?? page.authorId, active: owner.active ?? null },
    missingPageRefs,
    inboundLinkCount,
    confirmations,
  });
  const result = scorePage(snapshot, { points });
  await store.savePageResult(
    { id: String(page.id), spaceId: page.spaceId, title: page.title, ownerAccountId: snapshot.ownerAccountId, lastEditedAt: snapshot.lastEditedAt },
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
 *   incidents?: object[],
 *   points?: object,
 * }} ctx
 */
export async function scanPage(pageId, ctx) {
  const { confluence } = ctx;
  const warnings = [];

  let as = 'app';
  let got = await confluence.getPage(pageId, { as });
  if (got.inaccessible && ctx.allowUserFallback) {
    as = 'user';
    got = await confluence.getPage(pageId, { as });
    if (!got.inaccessible) warnings.push('read-as-user');
  }
  if (got.inaccessible) return { status: 'inaccessible', httpStatus: got.status };
  const page = { ...(got.page ?? {}), id: String(got.page?.id ?? pageId) };

  const { issueKeys } = extractStorageLinks(page.body?.storage?.value ?? '');
  if (issueKeys.length && !ctx.jira) warnings.push('jira-not-connected');

  const g = await gatherSignals([page], { ...ctx, jira: ctx.jira ?? null }, { as });
  warnings.push(...g.notes);
  console.log(`doc-drift page scan: page=${page.id} as=${as} incidents=${g.incidents?.length ?? 0} jiraQueries=${g.jiraQueries ?? 0} notes=[${g.notes.join(', ')}]`);
  if (g.notes.some((n) => n.startsWith('jira-error'))) g.jiraIssues = null;
  if (!ctx.jira) g.jiraIssues = issueKeys.length ? null : [];
  const data = signalsForPage(page, g);
  if (ctx.incidents) data.incidents = ctx.incidents;
  return scoreAndStorePage(page, { ...data, warnings }, ctx);
}
