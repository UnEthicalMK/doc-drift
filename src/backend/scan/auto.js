// Automatic scanning. Every path (page events, Jira status changes, the
// nightly run, "Scan this space now") puts page ids on ONE async queue; the
// queue consumer scans them in batches.
//
// Forge async events limits (https://developer.atlassian.com/platform/forge/runtime-reference/async-events-api/):
//   - at most 50 events per push(), 200 KB combined payload
//   - delayInSeconds up to 900 (15 minutes)
//   - consumer timeout default 55 s, up to 900 s via timeoutSeconds
// We push up to 20 pages per event and re-queue (with a delay) instead of
// failing when we hit a 429 or run short of time.
import { extractStorageLinks } from '../parsers/storageLinks.js';
import { pageIdFromGlobalId } from './snapshot.js';
import { scoreAndStorePage } from './index.js';
import { isRateLimited } from '../http.js';

export const SCAN_QUEUE = 'doc-drift-scan';
export const PAGES_PER_EVENT = 20;
export const EVENTS_PER_PUSH = 50;
export const MAX_DELAY_SECONDS = 900;
export const DEFAULT_RETRY_SECONDS = 60;
export const NIGHTLY_NEW_PAGE_CAP = 500;
const IGNORE_LABEL = 'drift-ignore';

/** Normalises queue items to {id, spaceId?, spaceKey?} and drops duplicates. */
export function dedupeItems(items) {
  const byId = new Map();
  for (const it of items ?? []) {
    const item = typeof it === 'object' && it ? it : { id: it };
    const id = item.id != null ? String(item.id) : '';
    if (!/^\d+$/.test(id)) continue;
    const prev = byId.get(id) ?? {};
    byId.set(id, {
      id,
      ...(item.spaceId ?? prev.spaceId ? { spaceId: String(item.spaceId ?? prev.spaceId) } : {}),
      ...(item.spaceKey ?? prev.spaceKey ? { spaceKey: item.spaceKey ?? prev.spaceKey } : {}),
    });
  }
  return [...byId.values()];
}

/**
 * Puts pages on the scan queue: up to 20 pages per event, up to 50 events per push.
 * @returns {Promise<{queued: number, events: number, pushes: number}>}
 */
export async function enqueuePages(items, { queue, reason = 'manual', runId = null, delayInSeconds = 0 }) {
  const pages = dedupeItems(items);
  const events = [];
  for (let i = 0; i < pages.length; i += PAGES_PER_EVENT) {
    const body = { pages: pages.slice(i, i + PAGES_PER_EVENT), reason };
    if (runId) body.runId = runId;
    const ev = { body };
    if (delayInSeconds > 0) ev.delayInSeconds = Math.min(MAX_DELAY_SECONDS, Math.ceil(delayInSeconds));
    events.push(ev);
  }
  let pushes = 0;
  for (let i = 0; i < events.length; i += EVENTS_PER_PUSH) {
    await queue.push(events.slice(i, i + EVENTS_PER_PUSH));
    pushes++;
  }
  return { queued: pages.length, events: events.length, pushes };
}

const hasIgnoreLabel = (page) => {
  const raw = Array.isArray(page?.labels) ? page.labels : page?.labels?.results ?? [];
  return raw.some((l) => String(typeof l === 'string' ? l : l?.name).toLowerCase() === IGNORE_LABEL);
};

/**
 * Scans a batch of pages as the app: fetch bodies, ONE Jira lookup for all
 * unique keys in the batch (bounded JQL per 50 keys), then score and store
 * each page. On 429, or when `deadline` is near, the rest is returned for
 * re-queueing instead of failing the batch.
 *
 * @returns {Promise<{scanned: number, skipped: number, unreadable: number, failed: number,
 *   requeue: object[], retryAfter: number|null, jiraQueries: number}>}
 */
export async function scanBatch(items, deps, { deadline = Infinity, nowMs = () => Date.now(), perPageMs = 1500 } = {}) {
  const { confluence, jira, store } = deps;
  const pages = dedupeItems(items);
  const out = { scanned: 0, skipped: 0, unreadable: 0, failed: 0, requeue: [], retryAfter: null, jiraQueries: 0 };
  const rateLimited = (e, rest) => {
    out.requeue.push(...rest);
    out.retryAfter = Math.max(out.retryAfter ?? 0, e.retryAfter ?? DEFAULT_RETRY_SECONDS);
  };

  // 1. Fetch bodies (as the app; there is no user in the background).
  const fetched = [];
  for (let i = 0; i < pages.length; i++) {
    const item = pages[i];
    if (nowMs() + perPageMs > deadline) {
      out.requeue.push(...pages.slice(i));
      break;
    }
    try {
      const got = await confluence.getPage(item.id, { as: 'app' });
      if (got.inaccessible) {
        out.unreadable++;
        if (item.spaceId) await store.recordUnreadable(item.spaceId, item.spaceKey);
        continue;
      }
      const page = { ...got.page, id: String(got.page?.id ?? item.id) };
      if (hasIgnoreLabel(page)) out.skipped++; // still stored green below, as with "Rescan now"
      fetched.push({ item, page });
    } catch (e) {
      if (isRateLimited(e)) {
        rateLimited(e, [...pages.slice(i), ...fetched.map((f) => f.item)].filter((v, k, a) => a.findIndex((x) => x.id === v.id) === k));
        return out;
      }
      out.failed++;
      console.log(`doc-drift scan: page ${item.id} failed: ${e.message}`);
    }
  }

  // 2. One Jira lookup for every unique key in the batch.
  const allKeys = [...new Set(fetched.flatMap(({ page }) => extractStorageLinks(page.body?.storage?.value ?? '').issueKeys))];
  let jiraIssues = [];
  if (allKeys.length) {
    if (!jira) jiraIssues = null;
    else {
      try {
        const r = await jira.fetchIssuesByKeys(allKeys);
        jiraIssues = r.issues;
        out.jiraQueries = r.queries ?? 0;
      } catch (e) {
        if (isRateLimited(e)) {
          rateLimited(e, fetched.map((f) => f.item));
          return out;
        }
        console.log(`doc-drift scan: Jira lookup failed (${e.status ?? e.message}); scoring without Jira`);
        jiraIssues = null;
      }
    }
  }

  // 3. Score and store each page.
  for (let i = 0; i < fetched.length; i++) {
    const { item, page } = fetched[i];
    if (nowMs() + 200 > deadline) {
      out.requeue.push(...fetched.slice(i).map((f) => f.item));
      break;
    }
    try {
      await scoreAndStorePage(page, { jiraIssues }, deps);
      out.scanned++;
    } catch (e) {
      out.failed++;
      console.log(`doc-drift scan: storing page ${item.id} failed: ${e.message}`);
    }
  }
  return out;
}

/**
 * Queue consumer: scans one event's pages, records counts on its run and
 * re-queues leftovers with a delay.
 */
export async function handleScanEvent(event, deps, { budgetMs = 100_000, nowMs = () => Date.now() } = {}) {
  const body = event?.body ?? {};
  const start = nowMs();
  const r = await scanBatch(body.pages ?? [], deps, { deadline: start + budgetMs, nowMs });
  let requeued = 0;
  if (r.requeue.length) {
    const delay = r.retryAfter ?? 5;
    const q = await enqueuePages(r.requeue, { queue: deps.queue, reason: body.reason ?? 'requeue', runId: body.runId, delayInSeconds: delay });
    requeued = q.queued;
  }
  await deps.store.addRunCounts(body.runId, { scanned: r.scanned, skipped: r.skipped, unreadable: r.unreadable, failed: r.failed, requeued });
  console.log(
    `doc-drift scan batch: reason=${body.reason} run=${body.runId ?? '-'} pages=${(body.pages ?? []).length} scanned=${r.scanned} skipped=${r.skipped} unreadable=${r.unreadable} failed=${r.failed} requeued=${requeued} retryAfter=${r.retryAfter ?? '-'} jiraQueries=${r.jiraQueries} ms=${nowMs() - start}`
  );
  return { ...r, requeued };
}

/**
 * avi:confluence:created:page / avi:confluence:updated:page.
 * The app never writes page content, so its own actions cannot trigger these
 * events and there is no loop. (Forge lint does not allow ignoreSelf on
 * Confluence events anyway.)
 */
export async function onPageEvent(event, deps) {
  const id = event?.content?.id;
  if (!id) return { queued: 0 };
  const space = event.content.space ?? {};
  return enqueuePages([{ id, spaceId: space.id, spaceKey: space.key }], { queue: deps.queue, reason: 'page-event' });
}

/** True when a Jira issue-updated changelog contains a status change. */
export function isStatusChange(event) {
  const cl = event?.changelog;
  const items = Array.isArray(cl?.items) ? cl.items : Array.isArray(cl) ? cl : [];
  return items.some((i) => String(i?.fieldId ?? i?.field ?? '').toLowerCase() === 'status');
}

/**
 * avi:jira:updated:issue (ignoreSelf). Only status changes matter: find the
 * pages that mention the issue (our links table) plus Confluence pages in the
 * issue's remote links that we have not stored yet, and queue them.
 */
export async function onIssueEvent(event, deps) {
  if (!isStatusChange(event)) return { queued: 0, reason: 'not-a-status-change' };
  const key = event?.issue?.key;
  if (!key) return { queued: 0, reason: 'no-issue-key' };
  const linked = await deps.store.pagesLinkingIssue(key);
  let fromRemote = [];
  try {
    const links = await deps.jira.getRemoteLinks(key);
    fromRemote = links.map((l) => pageIdFromGlobalId(l?.globalId)).filter(Boolean);
  } catch (e) {
    console.log(`doc-drift: remote links for ${key} failed: ${e.message}`);
  }
  const known = await deps.store.knownPageIds(fromRemote);
  const newPages = fromRemote.filter((id) => !known.has(String(id)));
  return enqueuePages([...linked, ...newPages], { queue: deps.queue, reason: 'issue-status' });
}

const newRunId = (kind, nowIso) => `${kind}-${nowIso}`;

/**
 * Nightly run, bounded:
 *  a) scanned pages whose Confluence version changed since our last scan;
 *  b) pages linked to tracked issues whose status category changed since the last run;
 *  c) never-scanned pages in spaces the app can read, at most `cap` per night,
 *     continuing next night from a stored cursor.
 */
export async function nightlyRun(deps, { cap = NIGHTLY_NEW_PAGE_CAP, now = () => new Date() } = {}) {
  const { confluence, jira, store, queue } = deps;
  const startedAt = now().toISOString();
  const runId = newRunId('nightly', startedAt);
  await store.startRun({ runId, kind: 'nightly' });
  const lastRunAt = (await store.getState('nightly_last_run_at')) ?? null;
  const items = [];

  // a) edited since our last scan
  const scanned = await store.scannedPages({ limit: 1000 });
  const lastSeen = new Map(scanned.map((p) => [p.pageId, p.lastEditedAt]));
  const versions = await confluence.getPageVersions(scanned.map((p) => p.pageId));
  for (const v of versions) {
    const seen = Date.parse(lastSeen.get(v.id) ?? '');
    const current = Date.parse(v.version?.createdAt ?? '');
    if (Number.isFinite(current) && (!Number.isFinite(seen) || current > seen)) items.push({ id: v.id, spaceId: v.spaceId });
  }
  const edited = items.length;

  // b) tracked issues that changed status category since the last run
  let issuePages = 0;
  if (jira && lastRunAt) {
    const keys = await store.trackedIssueKeys({ limit: 2000 });
    const changed = await jira.keysWithStatusChangeSince(keys, lastRunAt);
    for (const key of changed) {
      const pages = await store.pagesLinkingIssue(key);
      issuePages += pages.length;
      items.push(...pages);
    }
  }

  // c) never-scanned pages, capped, resumable
  const cursor = (await store.getState('nightly_cursor')) ?? { spaceIndex: 0, pageCursor: null };
  const spaces = [];
  let sc = null;
  do {
    const r = await confluence.listSpacesPage(sc);
    spaces.push(...r.spaces);
    sc = r.nextCursor;
  } while (sc && spaces.length < 2000);
  spaces.sort((a, b) => Number(a.id) - Number(b.id));
  let budget = cap;
  let newPages = 0;
  let next = null;
  for (let s = Math.min(cursor.spaceIndex ?? 0, spaces.length); s < spaces.length && budget > 0; s++) {
    let pageCursor = s === cursor.spaceIndex ? cursor.pageCursor : null;
    do {
      const thisCursor = pageCursor;
      const r = await confluence.listPagesPage(spaces[s].id, pageCursor);
      if (r.inaccessible) break;
      const known = await store.knownPageIds(r.pages.map((p) => p.id));
      const fresh = r.pages.filter((p) => !known.has(p.id));
      const take = fresh.slice(0, budget);
      for (const p of take) items.push({ id: p.id, spaceId: spaces[s].id, spaceKey: spaces[s].key });
      budget -= take.length;
      newPages += take.length;
      pageCursor = r.nextCursor;
      if (budget <= 0) {
        // Resume next night: same listing page if it still had unqueued pages,
        // else the next listing page, else the next space.
        if (fresh.length > take.length) next = { spaceIndex: s, pageCursor: thisCursor };
        else if (pageCursor) next = { spaceIndex: s, pageCursor };
        else next = { spaceIndex: s + 1, pageCursor: null };
      }
    } while (pageCursor && budget > 0);
  }
  await store.setState('nightly_cursor', next ?? { spaceIndex: 0, pageCursor: null });

  const q = await enqueuePages(items, { queue, reason: 'nightly', runId });
  await store.addRunCounts(runId, { queued: q.queued });
  await store.setState('nightly_last_run_at', startedAt);
  const summary = { runId, queued: q.queued, edited, issuePages, newPages, cursor: next };
  console.log(`doc-drift nightly: ${JSON.stringify(summary)}`);
  return summary;
}

/**
 * "Scan this space now" (space admins only). Lists pages as the user (the
 * button has a user), queues them on the same path; the consumer then scans
 * as the app and records the space as unreadable if the app cannot see it.
 */
export async function scanSpaceNow({ context }, deps, { cap = 500, now = () => new Date() } = {}) {
  const space = context?.extension?.space ?? {};
  const spaceId = space.id != null ? String(space.id) : null;
  if (!spaceId) return { status: 'error', code: 'no-space', message: 'Open this from a space.' };
  if (!context?.accountId) return { status: 'error', code: 'no-user', message: 'Sign in to Confluence to do this.' };
  if (!(await deps.confluence.canAdministerSpace(spaceId))) {
    return { status: 'error', code: 'not-allowed', message: 'Only space admins can start a space scan.' };
  }
  const pages = await deps.confluence.listPagesInSpace(spaceId, { as: 'user', maxPages: cap });
  const startedAt = now().toISOString();
  const runId = newRunId('space', startedAt);
  await deps.store.startRun({ runId, kind: 'space', spaceId });
  const q = await enqueuePages(
    pages.map((p) => ({ id: p.id, spaceId, spaceKey: space.key })),
    { queue: deps.queue, reason: 'space-now', runId }
  );
  await deps.store.addRunCounts(runId, { queued: q.queued });
  return { status: 'queued', runId, queued: q.queued, capped: pages.length >= cap };
}

/** Data for the space dashboard. */
export async function getDashboard({ context }, deps) {
  const space = context?.extension?.space ?? {};
  const spaceId = space.id != null ? String(space.id) : null;
  if (!spaceId) return { status: 'error', message: 'Open this from a space.' };
  const [pages, lastRun, unreadable, canAdmin] = await Promise.all([
    deps.store.listSpaceResults(spaceId, { limit: 100 }),
    deps.store.latestRun({ spaceId }),
    deps.store.listUnreadableSpaces(),
    deps.confluence.canAdministerSpace(spaceId).catch(() => false),
  ]);
  return {
    status: 'ok',
    spaceId,
    spaceKey: space.key ?? null,
    pages,
    lastRun,
    unreadable: unreadable.some((u) => String(u.spaceId) === spaceId),
    canAdmin,
  };
}
