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
import { ownerActiveFrom } from './scan/signals.js';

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

const MAX_PEOPLE = 8;
const MAX_TEAM_LOOKUPS = 4;
const MAX_RELATED_PAGES = 20;

/**
 * Evidence dialog: "Who can fix this" and "Linked pages that may also be affected".
 * People come from Teamwork Graph (page owners, creator, contributors), as the viewer;
 * if it has nothing, the page owner Doc Drift stored. Active/inactive comes from
 * Confluence users-bulk (status only). Only account ids are returned; the UI shows
 * names with <User>. Nothing here is stored.
 * Linked pages: Teamwork Graph's linked pages plus Doc Drift's own link records, then
 * only pages the viewer can read (checked as the viewer), with their stored badge.
 */
export async function getRelated({ context }, { confluence, store, graph }) {
  const pageId = pageIdFrom(context);
  if (!pageId) return { status: 'no-page' };
  const cloudId = context?.cloudId ?? null;
  const safe = async (fn, fallback) => {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  };

  // ---- people ----
  const roles = new Map();
  let peopleSource = null;
  if (graph && cloudId) {
    const tw = await safe(() => graph.pagePeople(cloudId, pageId), null);
    for (const a of tw?.owners ?? []) roles.set(a, 'owner');
    if (tw?.creator && !roles.has(tw.creator)) roles.set(tw.creator, 'creator');
    for (const a of tw?.contributors ?? []) if (!roles.has(a)) roles.set(a, 'contributor');
    if (roles.size) peopleSource = 'teamwork-graph';
  }
  if (!roles.size) {
    const owner = await safe(() => store.pageOwnerId(pageId), null);
    if (owner) {
      roles.set(owner, 'owner');
      peopleSource = 'doc-drift';
    }
  }
  const ids = [...roles.keys()].slice(0, MAX_PEOPLE);
  const statuses = ids.length ? await safe(() => confluence.getUserStatuses(ids), new Map()) : new Map();
  const people = [];
  for (const [i, accountId] of ids.entries()) {
    const teams = graph && i < MAX_TEAM_LOOKUPS ? await safe(() => graph.userTeams(accountId), []) : [];
    people.push({ accountId, role: roles.get(accountId), active: ownerActiveFrom(statuses.get(accountId)), teams });
  }

  // ---- linked pages ----
  const sources = new Map(); // pageId -> Set of sources
  const add = (id, src) => {
    if (String(id) === String(pageId)) return;
    if (!sources.has(String(id))) sources.set(String(id), new Set());
    sources.get(String(id)).add(src);
  };
  let graphLinks = 0;
  if (graph && cloudId) {
    const r = await safe(() => graph.linkedPageIds(cloudId, pageId), { ids: [] });
    for (const id of r.ids) add(id, 'teamwork-graph');
    graphLinks = r.ids.length;
  }
  const own = await safe(() => store.linkedPageIds(pageId), { outbound: [], inbound: [] });
  for (const id of own.outbound) add(id, 'doc-drift');
  for (const id of own.inbound) add(id, 'doc-drift');
  const candidates = [...sources.keys()].slice(0, MAX_RELATED_PAGES);
  const titles = candidates.length ? await safe(() => confluence.readablePageTitles(candidates), new Map()) : new Map();
  const linked = [];
  for (const id of candidates) {
    if (!titles.has(id)) continue; // the viewer can't read it: leave it out entirely
    const r = await safe(() => store.getPageResult(id), null);
    linked.push({
      pageId: id,
      title: titles.get(id) ?? r?.title ?? null,
      label: r ? r.label : 'Not scanned yet',
      colour: r ? r.colour : null,
      score: r ? r.score : null,
      fromGraph: sources.get(id).has('teamwork-graph'),
    });
  }
  linked.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));

  return {
    status: 'ok',
    people,
    peopleSource,
    linked,
    linkedSource: graphLinks ? 'teamwork-graph' : linked.length ? 'doc-drift' : null,
  };
}
