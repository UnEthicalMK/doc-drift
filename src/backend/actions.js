// Business actions behind the UI resolvers. Pure apart from the injected
// clients and store, so they are unit-tested with fakes.
//
// Security rules for writes:
// - the page id comes from the resolver context (the page the dialog is on),
//   never from the client payload;
// - the account id comes from the resolver context, never from the payload;
// - the user must be allowed to EDIT the page (checked as the user);
// - the evidence id must exist in the stored evidence for that page.
import { finaliseEvidence } from './signals/score.js';
import { pageIdFromGlobalId } from './scan/snapshot.js';

export class ActionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const pageIdFrom = (context) => context?.extension?.content?.id ?? null;

async function guard({ context, payload }, { confluence, store }) {
  const pageId = pageIdFrom(context);
  if (!pageId) throw new ActionError('no-page', 'Open this from a Confluence page.');
  if (payload?.pageId && String(payload.pageId) !== String(pageId)) {
    throw new ActionError('page-mismatch', 'This request is for a different page.');
  }
  const accountId = context?.accountId;
  if (!accountId) throw new ActionError('no-user', 'Sign in to Confluence to do this.');
  const evidenceId = payload?.evidenceId;
  if (typeof evidenceId !== 'string' || !evidenceId) throw new ActionError('no-evidence', 'No evidence item was given.');
  if (!(await confluence.canEditPage(pageId))) {
    throw new ActionError('not-allowed', 'Only people who can edit this page can mark evidence as still accurate.');
  }
  const stored = await store.getStoredEvidence(pageId);
  if (!stored.some((e) => e.id === evidenceId)) {
    throw new ActionError('unknown-evidence', 'That evidence item no longer exists for this page. Rescan to refresh.');
  }
  return { pageId, accountId, evidenceId, stored };
}

/** Rescores a page from stored evidence and confirmations and updates its badge. */
export async function rescoreStored(pageId, { store }) {
  const [stored, confirmations] = await Promise.all([store.getStoredEvidence(pageId), store.getConfirmations(pageId)]);
  const final = finaliseEvidence(stored, confirmations);
  await store.updatePageScore(pageId, final);
  return final;
}

async function respond(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ActionError) return { status: 'error', code: e.code, message: e.message };
    throw e;
  }
}

/** "Still accurate" for one evidence item. */
export function markStillAccurate(req, deps) {
  return respond(async () => {
    const { pageId, accountId, evidenceId } = await guard(req, deps);
    await deps.store.addConfirmation(pageId, [evidenceId], accountId);
    await rescoreStored(pageId, deps);
    return { status: 'scanned', ...(await deps.store.getPageResult(pageId)), canEdit: true };
  });
}

/** Undo of "Still accurate" for one evidence item. */
export function undoStillAccurate(req, deps) {
  return respond(async () => {
    const { pageId, evidenceId } = await guard(req, deps);
    await deps.store.removeConfirmation(pageId, evidenceId);
    await rescoreStored(pageId, deps);
    return { status: 'scanned', ...(await deps.store.getPageResult(pageId)), canEdit: true };
  });
}

/** Stored result for the dialog, plus whether the viewer may confirm evidence. */
export async function getStatus({ context }, { confluence, store }) {
  const pageId = pageIdFrom(context);
  if (!pageId) return { status: 'not-scanned' };
  const [stored, canEdit] = await Promise.all([store.getPageResult(pageId), confluence.canEditPage(pageId).catch(() => false)]);
  return stored ? { status: 'scanned', ...stored, canEdit } : { status: 'not-scanned', pageId, canEdit };
}

const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;
const MAX_ISSUE_PAGES = 50;

/**
 * Jira issue panel: the Confluence pages that mention or are linked from this issue,
 * with their stored drift. Only pages the viewer can read (checked as the viewer) are
 * returned, and nothing reveals how many others exist. The issue key comes from the
 * Jira context, never from the payload.
 */
export async function getIssueDrift({ context }, { confluence, jira, store }) {
  const key = String(context?.extension?.issue?.key ?? '').toUpperCase();
  if (!ISSUE_KEY_RE.test(key)) return { status: 'no-issue', pages: [] };
  const ids = new Set((await store.pagesLinkingIssue(key)).map(String));
  if (jira) {
    try {
      for (const l of await jira.getRemoteLinks(key)) {
        if (l?.application?.type !== 'com.atlassian.confluence') continue;
        const id = pageIdFromGlobalId(l.globalId);
        if (id) ids.add(id);
      }
    } catch {
      // remote links are a bonus; stored mentions still work
    }
  }
  const candidates = [...ids].slice(0, MAX_ISSUE_PAGES);
  if (!candidates.length) return { status: 'ok', issueKey: key, pages: [] };
  const readable = await confluence.readablePageIds(candidates);
  const pages = [];
  for (const id of candidates) {
    if (!readable.has(id)) continue;
    const r = await store.getPageResult(id);
    pages.push(
      r
        ? { pageId: id, title: r.title ?? null, label: r.label, colour: r.colour, score: r.score }
        : { pageId: id, title: null, label: 'Not scanned yet', colour: null, score: null }
    );
  }
  pages.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  return { status: 'ok', issueKey: key, pages };
}
