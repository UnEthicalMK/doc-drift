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
import { gatherSignals, signalsForPage } from './signals.js';
import { isRateLimited } from '../http.js';

export const SCAN_QUEUE = 'doc-drift-scan';
export const PAGES_PER_EVENT = 20;
export const EVENTS_PER_PUSH = 50;
export const MAX_DELAY_SECONDS = 900;
export const DEFAULT_RETRY_SECONDS = 60;
export const NIGHTLY_NEW_PAGE_CAP = 500;
// At most this many scan batches run at once. Without it the nightly run's
// ~19 batches ran together and Forge SQL refused writes with "Limits for the
// current installation have been exceeded" (seen on the dev site, 26 Nov).
export const SCAN_CONCURRENCY = { key: 'doc-drift-scan', limit: 2 };
export const INSTALL_LIMIT_RETRY_SECONDS = 30;

/** Forge SQL per-installation limits (e.g. DML statements per second) hit. */
export const isInstallLimit = (e) => /limits for the current installation have been exceeded/i.test(String(e?.message ?? ''));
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
    const ev = { body, concurrency: { ...SCAN_CONCURRENCY } };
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

  // 2. One batched gathering of all other signals: Jira status (one bounded
  //    lookup for every unique key), visible projects, incidents, owner status,
  //    broken page-title links.
  let g;
  try {
    g = await gatherSignals(fetched.map((f) => f.page), { ...deps, jira: jira ?? null }, { as: 'app' });
  } catch (e) {
    if (isRateLimited(e)) {
      rateLimited(e, fetched.map((f) => f.item));
      return out;
    }
    throw e;
  }
  out.jiraQueries = g.jiraQueries ?? 0;
  if (g.notes.length) console.log(`doc-drift scan: notes ${g.notes.join(', ')}`);

  // 3. Score and store each page.
  for (let i = 0; i < fetched.length; i++) {
    const { item, page } = fetched[i];
    if (nowMs() + 200 > deadline) {
      out.requeue.push(...fetched.slice(i).map((f) => f.item));
      break;
    }
    try {
      await scoreAndStorePage(page, signalsForPage(page, g), deps);
      out.scanned++;
    } catch (e) {
      if (isInstallLimit(e)) {
        // Back off and retry this page and the rest later instead of failing them.
        out.requeue.push(...fetched.slice(i).map((f) => f.item));
        out.retryAfter = Math.max(out.retryAfter ?? 0, INSTALL_LIMIT_RETRY_SECONDS);
        break;
      }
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
  const r = await enqueuePages([{ id, spaceId: space.id, spaceKey: space.key }], { queue: deps.queue, reason: 'page-event' });
  console.log(`doc-drift page event: ${event.eventType} page=${id} space=${space.id ?? '-'} queued=${r.queued}`);
  return r;
}

/** Shape of a changelog for logs: field names only, never values (except status names). */
export function describeChangelog(changelog) {
  const items = Array.isArray(changelog?.items) ? changelog.items : Array.isArray(changelog) ? changelog : [];
  return {
    container: Array.isArray(changelog) ? 'array' : changelog ? Object.keys(changelog).join(',') : 'none',
    items: items.map((i) => {
      const isStatus = String(i?.fieldId ?? i?.field ?? '').toLowerCase() === 'status';
      return {
        keys: Object.keys(i ?? {}).sort().join(','),
        field: i?.field,
        fieldId: i?.fieldId,
        ...(isStatus ? { fromString: i?.fromString, toString: i?.toString } : {}),
      };
    }),
  };
}

/**
 * True when a Jira issue-updated changelog contains a status change.
 * Real payload (avi:jira:updated:issue, seen on the dev site 2026-11-25):
 *   changelog = { id, items: [ { field, fieldId, fieldtype, from, fromString, to, toString }, ... ] }
 *   status item: { field: 'status', fieldId: 'status', fromString: 'Done', toString: 'In Progress' }
 *   a resolution item often comes with it.
 */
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
  const status = isStatusChange(event);
  console.log(`doc-drift issue event: ${event?.eventType} issue=${event?.issue?.key ?? '-'} statusChange=${status} changelog=${JSON.stringify(describeChangelog(event?.changelog))}`);
  if (!status) return { queued: 0, reason: 'not-a-status-change' };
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
  const r = await enqueuePages([...linked, ...newPages], { queue: deps.queue, reason: 'issue-status' });
  console.log(`doc-drift issue event: ${key} queued pages linked=[${linked.join(',')}] fromRemoteLinks=[${newPages.join(',')}] total=${r.queued}`);
  return r;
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

const spaceFrom = (context) => {
  const space = context?.extension?.space ?? {};
  return { spaceId: space.id != null ? String(space.id) : null, spaceKey: space.key ?? null };
};

/** Shared guard for space actions: a space in context, a user, and space admin rights (checked as the user). */
async function spaceAdminGuard(context, deps) {
  const { spaceId, spaceKey } = spaceFrom(context);
  if (!spaceId) return { error: { status: 'error', code: 'no-space', message: 'Open this from a space.' } };
  if (!context?.accountId) return { error: { status: 'error', code: 'no-user', message: 'Sign in to Confluence to do this.' } };
  if (!(await deps.confluence.canAdministerSpace(spaceId))) {
    return { error: { status: 'error', code: 'not-allowed', message: 'Only space admins can start a space scan.' } };
  }
  return { spaceId, spaceKey };
}

/**
 * "Scan this space now" (space admins only). If the app can read the space,
 * the pages go on the scan queue (background, as the app). If it cannot, the
 * dashboard drives the scan as the clicking user with scanBatchAsUser.
 */
export async function scanSpaceNow({ context }, deps, { cap = 500, now = () => new Date() } = {}) {
  const g = await spaceAdminGuard(context, deps);
  if (g.error) return g.error;
  const { spaceId, spaceKey } = g;
  const pages = await deps.confluence.listPagesInSpace(spaceId, { as: 'user', maxPages: cap });
  if (pages.length === 0) return { status: 'queued', mode: 'queue', queued: 0, total: 0 };

  // Can the app read this space? Known-unreadable spaces, or an app listing that
  // returns nothing while the user sees pages, mean "no".
  const unreadable = (await deps.store.listUnreadableSpaces()).some((u) => String(u.spaceId) === spaceId);
  let appCanRead = !unreadable;
  if (appCanRead) {
    const probe = await deps.confluence.listPagesPage(spaceId, null, { as: 'app', limit: 1 });
    appCanRead = !probe.inaccessible && probe.pages.length > 0;
  }
  if (!appCanRead) return { status: 'use-user-scan', mode: 'user', total: pages.length };

  const runId = newRunId('space', now().toISOString());
  await deps.store.startRun({ runId, kind: 'space', spaceId });
  const q = await enqueuePages(
    pages.map((p) => ({ id: p.id, spaceId, spaceKey })),
    { queue: deps.queue, reason: 'space-now', runId }
  );
  await deps.store.addRunCounts(runId, { queued: q.queued });
  return { status: 'queued', mode: 'queue', runId, queued: q.queued, total: pages.length, capped: pages.length >= cap };
}

export const USER_BATCH_SIZE = 20;

/**
 * One step of a user-driven space scan (for spaces the app cannot read).
 * The dashboard calls this repeatedly with the returned {runId, cursor}.
 * Each call: re-checks space admin rights, reads up to 20 pages AS THE USER,
 * makes ONE bounded Jira lookup, scores and stores, and stops early to stay
 * well under the 25 s UI invocation limit
 * (https://developer.atlassian.com/platform/forge/limits-invocation/).
 * The page-id list for a run is kept in app_state (ids only) and removed when done.
 */
export async function scanBatchAsUser({ context, payload }, deps, { cap = 2000, budgetMs = 15_000, nowMs = () => Date.now(), now = () => new Date() } = {}) {
  const g = await spaceAdminGuard(context, deps);
  if (g.error) return g.error;
  const { spaceId } = g;
  const start = nowMs();

  let runId = payload?.runId ?? null;
  let state;
  if (!runId) {
    const pages = await deps.confluence.listPagesInSpace(spaceId, { as: 'user', maxPages: cap });
    runId = newRunId('space-user', now().toISOString());
    state = { spaceId, ids: pages.map((p) => String(p.id)) };
    await deps.store.startRun({ runId, kind: 'space-user', spaceId });
    await deps.store.setState(`run:${runId}`, state);
    await deps.store.addRunCounts(runId, { queued: state.ids.length });
  } else {
    if (!/^space-user-[\d\-:.TZ]+$/.test(String(runId))) return { status: 'error', code: 'bad-run', message: 'Unknown scan run.' };
    state = await deps.store.getState(`run:${runId}`);
    if (!state || state.spaceId !== spaceId) return { status: 'error', code: 'bad-run', message: 'Unknown scan run for this space.' };
  }

  const total = state.ids.length;
  const offset = Math.max(0, Math.min(total, Number.parseInt(payload?.cursor ?? 0, 10) || 0));
  const slice = state.ids.slice(offset, offset + USER_BATCH_SIZE);
  const counts = { scanned: 0, skipped: 0, unreadable: 0, failed: 0 };

  // 1. Read pages as the user, within the time budget.
  const fetched = [];
  let read = 0;
  for (const id of slice) {
    if (nowMs() - start > budgetMs * 0.6) break;
    read++;
    try {
      const got = await deps.confluence.getPage(id, { as: 'user' });
      if (got.inaccessible) {
        counts.unreadable++; // deleted, or this user cannot see it
        continue;
      }
      fetched.push({ ...got.page, id: String(got.page?.id ?? id) });
    } catch (e) {
      if (isRateLimited(e)) {
        read--;
        return finishUserStep({ deps, runId, spaceId, total, next: offset + read, counts, retryAfter: e.retryAfter ?? DEFAULT_RETRY_SECONDS, fetched: [], jiraIssues: [] });
      }
      counts.failed++;
    }
  }

  // 2. One batched gathering of signals for the whole step (reading Confluence as the user).
  let sig = null;
  if (fetched.length) {
    try {
      sig = await gatherSignals(fetched, deps, { as: 'user' });
    } catch (e) {
      if (isRateLimited(e)) {
        // Nothing stored yet for this step: resume from the same offset after the delay.
        return finishUserStep({ deps, runId, spaceId, total, next: offset, counts: { scanned: 0, skipped: 0, unreadable: 0, failed: 0 }, retryAfter: e.retryAfter ?? DEFAULT_RETRY_SECONDS, fetched: [], sig: null });
      }
      throw e;
    }
  }
  return finishUserStep({ deps, runId, spaceId, total, next: offset + read, counts, retryAfter: null, fetched, sig });
}

async function finishUserStep({ deps, runId, spaceId, total, next, counts, retryAfter, fetched, sig }) {
  if (sig) {
    const evidence = { incidents: sig.incidents.length, ownersChecked: sig.ownerStatus.size, brokenPageLinks: [...sig.brokenPagesById.values()].flat().length };
    console.log(`doc-drift user scan signals: run=${runId} ${JSON.stringify(evidence)} notes=[${sig.notes.join(', ')}]`);
  }
  for (const page of fetched) {
    try {
      if (hasIgnoreLabel(page)) counts.skipped++;
      await scoreAndStorePage(page, signalsForPage(page, sig), deps);
      counts.scanned++;
    } catch (e) {
      counts.failed++;
      console.log(`doc-drift user scan: page ${page.id} failed: ${e.message}`);
    }
  }
  await deps.store.addRunCounts(runId, counts);
  const done = next >= total;
  if (done) await deps.store.setState(`run:${runId}`, null);
  console.log(`doc-drift user scan step: run=${runId} space=${spaceId} next=${next}/${total} ${JSON.stringify(counts)} retryAfter=${retryAfter ?? '-'}`);
  return { status: 'ok', runId, cursor: done ? null : next, done, processed: next, total, counts, retryAfter };
}

/**
 * Data for the space dashboard. Leak guard: stored rows may come from scans run
 * as another user, so only pages the VIEWER can read are returned (one as-user
 * bulk lookup per 250 ids; fails closed).
 */
export async function getDashboard({ context }, deps) {
  const { spaceId, spaceKey } = spaceFrom(context);
  if (!spaceId) return { status: 'error', message: 'Open this from a space.' };
  const [stored, lastRun, unreadable, canAdmin] = await Promise.all([
    deps.store.listSpaceResults(spaceId, { limit: 100 }),
    deps.store.latestRun({ spaceId }),
    deps.store.listUnreadableSpaces(),
    deps.confluence.canAdministerSpace(spaceId).catch(() => false),
  ]);
  const readable = stored.length ? await deps.confluence.readablePageIds(stored.map((p) => p.pageId)) : new Set();
  const pages = stored.filter((p) => readable.has(String(p.pageId)));
  return {
    status: 'ok',
    spaceId,
    spaceKey,
    pages,
    lastRun,
    unreadable: unreadable.some((u) => String(u.spaceId) === spaceId),
    canAdmin,
  };
}
