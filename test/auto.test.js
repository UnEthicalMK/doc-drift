import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  scanBatchAsUser,
  dedupeItems,
  enqueuePages,
  scanBatch,
  handleScanEvent,
  onPageEvent,
  onIssueEvent,
  isStatusChange,
  nightlyRun,
  scanSpaceNow,
  getDashboard,
  PAGES_PER_EVENT,
} from '../src/backend/scan/auto.js';
import { memoryStore } from './helpers.js';

// ---------- fakes ----------

const storageFor = (keys) =>
  keys.map((k) => `<ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">${k}</ac:parameter></ac:structured-macro>`).join('');

const mkPage = (id, keys = [], extra = {}) => ({
  id: String(id),
  title: `Page ${id}`,
  spaceId: '491521',
  ownerId: '712020:o',
  version: { createdAt: '2026-11-20T10:00:00.000Z' },
  body: { storage: { value: storageFor(keys) } },
  labels: { results: [] },
  ...extra,
});

function fakeQueue() {
  const pushes = [];
  return {
    pushes,
    async push(events) {
      const list = Array.isArray(events) ? events : [events];
      assert.ok(list.length <= 50, 'at most 50 events per push');
      pushes.push(list);
      return { jobId: `job-${pushes.length}` };
    },
    get events() {
      return pushes.flat();
    },
  };
}

function fakeConfluence({
  pages = {},
  unreadable = [],
  rateLimitOn = null,
  versions = [],
  spaces = [],
  spacePages = {},
  admin = true,
  appSees = true, // false: the app's own listing of a space comes back empty
  viewerCanRead = null, // null: viewer can read everything; else a list of readable ids
} = {}) {
  return {
    calls: [],
    readAs: [],
    adminChecks: 0,
    async readablePageIds(ids) {
      return new Set(ids.map(String).filter((id) => viewerCanRead === null || viewerCanRead.includes(id)));
    },
    async getPage(id, { as = 'app' } = {}) {
      this.calls.push(id);
      this.readAs.push(as);
      if (rateLimitOn === String(id)) throw Object.assign(new Error('429'), { status: 429, retryAfter: 30 });
      if (unreadable.includes(String(id))) return { inaccessible: true, status: 404 };
      return { inaccessible: false, page: pages[id] ?? mkPage(id) };
    },
    async getPageVersions(ids) {
      return versions.filter((v) => ids.includes(v.id));
    },
    async listSpacesPage() {
      return { spaces, nextCursor: null };
    },
    async listPagesPage(spaceId, cursor, { as = 'app' } = {}) {
      if (as === 'app' && !appSees) return { inaccessible: false, pages: [], nextCursor: null };
      const pagesList = spacePages[spaceId] ?? [];
      const start = cursor ? Number(cursor) : 0;
      const slice = pagesList.slice(start, start + 3); // 3 per listing page to exercise cursors
      const next = start + 3 < pagesList.length ? String(start + 3) : null;
      return { inaccessible: false, pages: slice.map((id) => ({ id: String(id), spaceId })), nextCursor: next };
    },
    async listPagesInSpace(spaceId, { maxPages = 500 } = {}) {
      return (spacePages[spaceId] ?? []).slice(0, maxPages).map((id) => ({ id: String(id) }));
    },
    async getUserStatuses(ids) {
      return new Map(ids.map((id) => [id, 'active']));
    },
    async pageTitleExists() {
      return true;
    },
    async canAdministerSpace() {
      this.adminChecks++;
      return typeof admin === 'function' ? admin(this.adminChecks) : admin;
    },
  };
}

function fakeJira({ issues = [], rateLimited = false, changedKeys = [], remoteLinks = {} } = {}) {
  return {
    lookups: [],
    async fetchIssuesByKeys(keys) {
      this.lookups.push(keys);
      if (rateLimited) throw Object.assign(new Error('429'), { status: 429, retryAfter: 120 });
      return { issues: issues.filter((i) => keys.includes(i.key)), fallbackChunks: 0, queries: Math.ceil(keys.length / 50) };
    },
    async keysWithStatusChangeSince(keys, since) {
      this.since = since;
      return changedKeys.filter((k) => keys.includes(k));
    },
    async visibleProjectKeys(keys) {
      return new Set(keys);
    },
    async incidentIssueTypeIds() {
      return ['10006'];
    },
    async incidentsForPages() {
      return [];
    },
    async getRemoteLinks(key) {
      return remoteLinks[key] ?? [];
    },
  };
}

const done = (key, at) => ({ key, fields: { status: { statusCategory: { key: 'done', name: 'Done' } }, statuscategorychangedate: at } });

// ---------- tests ----------

describe('enqueue', () => {
  test('dedupes, validates ids and keeps space hints', () => {
    assert.deepEqual(dedupeItems(['5', 5, { id: '5', spaceId: 9 }, 'abc', { id: '6', spaceKey: 'EO' }]), [
      { id: '5', spaceId: '9' },
      { id: '6', spaceKey: 'EO' },
    ]);
  });

  test('20 pages per event, at most 50 events per push', async () => {
    const queue = fakeQueue();
    const ids = Array.from({ length: 1205 }, (_, i) => String(i + 1));
    const r = await enqueuePages([...ids, ...ids], { queue, reason: 'test', runId: 'r1' });
    assert.equal(r.queued, 1205);
    assert.equal(r.events, Math.ceil(1205 / PAGES_PER_EVENT)); // 61
    assert.equal(r.pushes, 2); // 50 + 11
    assert.ok(queue.events.every((e) => e.body.pages.length <= 20 && e.body.runId === 'r1' && e.body.reason === 'test'));
  });

  test('delay is capped at 900 seconds', async () => {
    const queue = fakeQueue();
    await enqueuePages(['1'], { queue, delayInSeconds: 5000 });
    assert.equal(queue.events[0].delayInSeconds, 900);
  });
});

describe('scanBatch', () => {
  test('one Jira lookup for all unique keys across the batch, then each page is stored', async () => {
    const store = memoryStore();
    const pages = { 1: mkPage(1, ['PLAT-1', 'PLAT-2']), 2: mkPage(2, ['PLAT-2', 'PLAT-3']), 3: mkPage(3, []) };
    const jira = fakeJira({ issues: [done('PLAT-1', '2026-11-24T10:00:00.000Z')] });
    const r = await scanBatch(['1', '2', '3', '2'], { confluence: fakeConfluence({ pages }), jira, store });
    assert.equal(r.scanned, 3);
    assert.equal(jira.lookups.length, 1);
    assert.deepEqual(jira.lookups[0].sort(), ['PLAT-1', 'PLAT-2', 'PLAT-3']);
    // PLAT-1 moved to Done after the edit; PLAT-2 was not returned by Jira -> broken reference
    assert.deepEqual(
      (await store.getPageResult('1')).evidence.map((e) => e.id).sort(),
      ['broken:issue:PLAT-2', 'moved:PLAT-1:2026-11-24T10:00:00.000Z']
    );
    assert.equal((await store.getPageResult('3')).label, 'No drift found');
  });

  test('unreadable pages (404 as app) record the space, store nothing, and do not retry as user', async () => {
    const store = memoryStore();
    const confluence = fakeConfluence({ unreadable: ['7'] });
    const r = await scanBatch([{ id: '7', spaceId: '491521', spaceKey: 'EO' }], { confluence, jira: fakeJira(), store });
    assert.equal(r.unreadable, 1);
    assert.deepEqual(await store.listUnreadableSpaces(), [{ spaceId: '491521', spaceKey: 'EO', pagesSeen: 1 }]);
    assert.equal(await store.getPageResult('7'), null);
    assert.deepEqual(confluence.calls, ['7']); // only one read, as the app
  });

  test('429 from Confluence re-queues the page and everything after it', async () => {
    const store = memoryStore();
    const r = await scanBatch(['1', '2', '3'], { confluence: fakeConfluence({ rateLimitOn: '2' }), jira: fakeJira(), store });
    assert.deepEqual(r.requeue.map((i) => i.id).sort(), ['1', '2', '3']);
    assert.equal(r.retryAfter, 30);
    assert.equal(r.scanned, 0);
  });

  test('429 from Jira re-queues the whole fetched batch with Jira Retry-After', async () => {
    const pages = { 1: mkPage(1, ['PLAT-1']) };
    const r = await scanBatch(['1'], { confluence: fakeConfluence({ pages }), jira: fakeJira({ rateLimited: true }), store: memoryStore() });
    assert.deepEqual(r.requeue.map((i) => i.id), ['1']);
    assert.equal(r.retryAfter, 120);
  });

  test('when time runs short, the rest is re-queued instead of failing', async () => {
    let t = 0;
    const nowMs = () => (t += 1000);
    const r = await scanBatch(['1', '2', '3', '4'], { confluence: fakeConfluence(), jira: fakeJira(), store: memoryStore() }, { deadline: 3500, nowMs, perPageMs: 1000 });
    assert.ok(r.requeue.length > 0);
    assert.equal(r.scanned + r.requeue.length, 4);
  });

  test('drift-ignore pages are counted as skipped and stored green', async () => {
    const store = memoryStore();
    const pages = { 1: mkPage(1, ['PLAT-1'], { labels: { results: [{ name: 'drift-ignore' }] } }) };
    const r = await scanBatch(['1'], { confluence: fakeConfluence({ pages }), jira: fakeJira({ issues: [done('PLAT-1', '2026-11-24T10:00:00Z')] }), store });
    assert.equal(r.skipped, 1);
    assert.equal((await store.getPageResult('1')).colour, 'green');
  });
});

describe('handleScanEvent', () => {
  test('re-queues leftovers with the Retry-After delay and records counts on the run', async () => {
    const store = memoryStore();
    await store.startRun({ runId: 'r1', kind: 'space', spaceId: '491521' });
    const queue = fakeQueue();
    const event = { body: { pages: [{ id: '1' }, { id: '2' }, { id: '9', spaceId: '491521' }], reason: 'space-now', runId: 'r1' } };
    const confluence = fakeConfluence({ unreadable: ['9'], rateLimitOn: '2' });
    const r = await handleScanEvent(event, { confluence, jira: fakeJira(), store, queue });
    // page 2 hit 429; page 1 (fetched, not stored yet) and page 9 (not reached) go back too
    assert.equal(r.requeued, 3);
    assert.equal(queue.events[0].delayInSeconds, 30);
    assert.equal(queue.events[0].body.runId, 'r1');
    const run = await store.latestRun({ spaceId: '491521' });
    assert.equal(run.requeued, 3);
  });
});

describe('event triggers', () => {
  test('page created/updated events queue that page with its space', async () => {
    const queue = fakeQueue();
    await onPageEvent({ content: { id: '4816897', space: { id: 491521, key: 'EO' } } }, { queue });
    assert.deepEqual(queue.events[0].body.pages, [{ id: '4816897', spaceId: '491521', spaceKey: 'EO' }]);
  });

  test('real changelog shape from the dev site is recognised (status + resolution items)', () => {
    const real = {
      eventType: 'avi:jira:updated:issue',
      issue: { key: 'PLAT-33510' },
      changelog: {
        id: '10001',
        items: [
          { field: 'resolution', fieldId: 'resolution', fieldtype: 'jira', from: '10000', fromString: 'Done' },
          { field: 'status', fieldId: 'status', fieldtype: 'jira', from: '10002', fromString: 'Done', to: '10001', toString: 'In Progress' },
        ],
      },
    };
    assert.equal(isStatusChange(real), true);
    const resolutionOnly = { changelog: { id: '1', items: [real.changelog.items[0]] } };
    assert.equal(isStatusChange(resolutionOnly), false);
  });

  test('status-change filter on the Jira changelog', () => {
    assert.equal(isStatusChange({ changelog: { items: [{ field: 'status', fromString: 'To Do', toString: 'Done' }] } }), true);
    assert.equal(isStatusChange({ changelog: { items: [{ fieldId: 'status' }] } }), true);
    assert.equal(isStatusChange({ changelog: { items: [{ field: 'summary' }, { field: 'assignee' }] } }), false);
    assert.equal(isStatusChange({}), false);
  });

  test('non-status issue updates do nothing', async () => {
    const queue = fakeQueue();
    const r = await onIssueEvent({ issue: { key: 'PLAT-1' }, changelog: { items: [{ field: 'summary' }] } }, { queue, store: memoryStore(), jira: fakeJira() });
    assert.equal(r.reason, 'not-a-status-change');
    assert.equal(queue.pushes.length, 0);
  });

  test('status change queues pages from our links plus new pages from remote links', async () => {
    const store = memoryStore();
    await scanBatch(['1'], { confluence: fakeConfluence({ pages: { 1: mkPage(1, ['PLAT-33510']) } }), jira: fakeJira(), store });
    const jira = fakeJira({
      remoteLinks: {
        'PLAT-33510': [
          { globalId: 'appId=a&pageId=1', relationship: 'mentioned in' }, // already stored
          { globalId: 'appId=a&pageId=4816897', relationship: 'mentioned in' }, // new
          { globalId: 'system=https://example.com' }, // not Confluence
        ],
      },
    });
    const queue = fakeQueue();
    await onIssueEvent({ issue: { key: 'PLAT-33510' }, changelog: { items: [{ field: 'status' }] } }, { queue, store, jira });
    assert.deepEqual(queue.events[0].body.pages.map((p) => p.id).sort(), ['1', '4816897']);
  });
});

describe('nightlyRun', () => {
  test('selects edited pages, pages of changed issues, and capped never-scanned pages; saves the cursor', async () => {
    const store = memoryStore();
    // two scanned pages, edited 2026-11-20
    await scanBatch(['1', '2'], { confluence: fakeConfluence({ pages: { 1: mkPage(1, ['PLAT-7']), 2: mkPage(2, []) } }), jira: fakeJira(), store });
    await store.setState('nightly_last_run_at', '2026-11-24T02:45:00.000Z');
    const confluence = fakeConfluence({
      versions: [
        { id: '1', spaceId: '491521', version: { createdAt: '2026-11-20T10:00:00.000Z' } }, // unchanged
        { id: '2', spaceId: '491521', version: { createdAt: '2026-11-24T08:00:00.000Z' } }, // edited
      ],
      spaces: [{ id: '10', key: 'A' }, { id: '20', key: 'B' }],
      spacePages: { 10: ['1', '101', '102', '103', '104'], 20: ['201', '202'] },
    });
    const jira = fakeJira({ changedKeys: ['PLAT-7'] });
    const queue = fakeQueue();
    const r = await nightlyRun({ confluence, jira, store, queue }, { cap: 3, now: () => new Date('2026-11-25T02:45:00.000Z') });
    const queued = queue.events.flatMap((e) => e.body.pages.map((p) => p.id)).sort();
    // edited: 2; changed issue PLAT-7 -> page 1; new pages capped at 3: 101,102,103
    assert.deepEqual(queued, ['1', '101', '102', '103', '2']);
    assert.equal(r.edited, 1);
    assert.equal(r.issuePages, 1);
    assert.equal(r.newPages, 3);
    assert.equal(jira.since, '2026-11-24T02:45:00.000Z');
    assert.deepEqual(await store.getState('nightly_cursor'), { spaceIndex: 0, pageCursor: '3' });
    assert.equal(await store.getState('nightly_last_run_at'), '2026-11-25T02:45:00.000Z');
    const run = await store.latestRun();
    assert.equal(run.kind, 'nightly');
    assert.equal(run.queued, 5);
  });

  test('the next night continues from the cursor and wraps when done', async () => {
    const store = memoryStore();
    await store.setState('nightly_cursor', { spaceIndex: 0, pageCursor: '3' });
    const confluence = fakeConfluence({
      spaces: [{ id: '10', key: 'A' }, { id: '20', key: 'B' }],
      spacePages: { 10: ['101', '102', '103', '104'], 20: ['201', '202'] },
    });
    const queue = fakeQueue();
    const r = await nightlyRun({ confluence, jira: fakeJira(), store, queue }, { cap: 10 });
    assert.deepEqual(queue.events.flatMap((e) => e.body.pages.map((p) => p.id)).sort(), ['104', '201', '202']);
    assert.equal(r.newPages, 3);
    assert.deepEqual(await store.getState('nightly_cursor'), { spaceIndex: 0, pageCursor: null });
  });

  test('without a previous run, issue changes are not queried', async () => {
    const jira = fakeJira({ changedKeys: ['PLAT-7'] });
    await nightlyRun({ confluence: fakeConfluence(), jira, store: memoryStore(), queue: fakeQueue() });
    assert.equal(jira.since, undefined);
  });
});

describe('Scan this space now', () => {
  const ctx = { extension: { space: { id: 491521, key: 'EO' } }, accountId: '712020:admin' };

  test('space admins queue every page in the space on the same path', async () => {
    const store = memoryStore();
    const queue = fakeQueue();
    const confluence = fakeConfluence({ spacePages: { 491521: ['1', '2', '3'] } });
    const r = await scanSpaceNow({ context: ctx }, { confluence, store, queue }, { now: () => new Date('2026-11-25T20:00:00Z') });
    assert.equal(r.status, 'queued');
    assert.equal(r.queued, 3);
    assert.deepEqual(queue.events[0].body.pages, [
      { id: '1', spaceId: '491521', spaceKey: 'EO' },
      { id: '2', spaceId: '491521', spaceKey: 'EO' },
      { id: '3', spaceId: '491521', spaceKey: 'EO' },
    ]);
    assert.equal((await store.latestRun({ spaceId: '491521' })).queued, 3);
  });

  test('non-admins are refused and nothing is queued', async () => {
    const queue = fakeQueue();
    const r = await scanSpaceNow({ context: ctx }, { confluence: fakeConfluence({ admin: false }), store: memoryStore(), queue });
    assert.equal(r.code, 'not-allowed');
    assert.equal(queue.pushes.length, 0);
  });

  test('dashboard shows ranked pages, last run, unreadable flag and admin state', async () => {
    const store = memoryStore();
    await store.recordUnreadable('491521', 'EO');
    const d = await getDashboard({ context: ctx }, { confluence: fakeConfluence({ admin: false }), store });
    assert.equal(d.unreadable, true);
    assert.equal(d.canAdmin, false);
  });
});

describe('Scan this space now: spaces the app cannot read', () => {
  const ctx = { extension: { space: { id: 491521, key: 'EO' } }, accountId: '712020:admin' };
  const ids = (n) => Array.from({ length: n }, (_, i) => String(1000 + i));

  test('switches to a user-driven scan instead of queueing when the app sees nothing', async () => {
    const queue = fakeQueue();
    const r = await scanSpaceNow({ context: ctx }, { confluence: fakeConfluence({ spacePages: { 491521: ids(7) }, appSees: false }), store: memoryStore(), queue });
    assert.deepEqual(r, { status: 'use-user-scan', mode: 'user', total: 7 });
    assert.equal(queue.pushes.length, 0);
  });

  test('a space already recorded as unreadable goes straight to the user-driven scan', async () => {
    const store = memoryStore();
    await store.recordUnreadable('491521', 'EO');
    const r = await scanSpaceNow({ context: ctx }, { confluence: fakeConfluence({ spacePages: { 491521: ids(3) } }), store, queue: fakeQueue() });
    assert.equal(r.mode, 'user');
  });

  test('scanBatchAsUser walks the space 20 pages per call, as the user, one Jira lookup per call', async () => {
    const store = memoryStore();
    const pages = Object.fromEntries(ids(45).map((id) => [id, mkPage(id, ['PLAT-1'])]));
    const confluence = fakeConfluence({ pages, spacePages: { 491521: ids(45) } });
    const jira = fakeJira({ issues: [done('PLAT-1', '2026-11-24T10:00:00.000Z')] });
    const deps = { confluence, jira, store };
    const steps = [];
    let payload = {};
    for (let i = 0; i < 5; i++) {
      const r = await scanBatchAsUser({ context: ctx, payload }, deps);
      steps.push([r.processed, r.total, r.done]);
      if (r.done) break;
      payload = { runId: r.runId, cursor: r.cursor };
    }
    assert.deepEqual(steps, [
      [20, 45, false],
      [40, 45, false],
      [45, 45, true],
    ]);
    assert.ok(confluence.readAs.every((a) => a === 'user'));
    assert.equal(jira.lookups.length, 3);
    assert.equal(confluence.adminChecks, 3); // re-checked on every call
    const run = await store.latestRun({ spaceId: '491521' });
    assert.equal(run.kind, 'space-user');
    assert.equal(run.queued, 45);
    assert.equal(run.scanned, 45);
    assert.equal((await store.getPageResult('1000')).label, 'Drifted: 1 reason');
    assert.equal(await store.getState(`run:${run.runId}`), null); // id list removed when done
  });

  test('losing admin rights mid-scan stops the next call', async () => {
    const confluence = fakeConfluence({ spacePages: { 491521: ids(30) }, admin: (n) => n === 1 });
    const deps = { confluence, jira: fakeJira(), store: memoryStore() };
    const first = await scanBatchAsUser({ context: ctx, payload: {} }, deps);
    const second = await scanBatchAsUser({ context: ctx, payload: { runId: first.runId, cursor: first.cursor } }, deps);
    assert.equal(second.code, 'not-allowed');
  });

  test('a run id from another space or a made-up run is rejected', async () => {
    const store = memoryStore();
    const deps = { confluence: fakeConfluence({ spacePages: { 491521: ids(30), 777: ids(5) } }), jira: fakeJira(), store };
    const first = await scanBatchAsUser({ context: ctx, payload: {} }, deps);
    const other = { extension: { space: { id: 777 } }, accountId: 'x' };
    assert.equal((await scanBatchAsUser({ context: other, payload: { runId: first.runId, cursor: 20 } }, deps)).code, 'bad-run');
    assert.equal((await scanBatchAsUser({ context: ctx, payload: { runId: "x'; DROP TABLE pages; --", cursor: 0 } }, deps)).code, 'bad-run');
  });

  test('stops early to stay under the time limit and resumes where it stopped', async () => {
    let t = 0;
    const nowMs = () => (t += 1000); // each read costs ~1 s
    const deps = { confluence: fakeConfluence({ spacePages: { 491521: ids(20) } }), jira: fakeJira(), store: memoryStore() };
    const r = await scanBatchAsUser({ context: ctx, payload: {} }, deps, { budgetMs: 10_000, nowMs });
    assert.ok(r.processed > 0 && r.processed < 20, `processed ${r.processed}`);
    assert.equal(r.cursor, r.processed);
  });

  test('a Jira 429 returns retryAfter and keeps the same cursor', async () => {
    const pages = Object.fromEntries(ids(5).map((id) => [id, mkPage(id, ['PLAT-1'])]));
    const deps = { confluence: fakeConfluence({ pages, spacePages: { 491521: ids(5) } }), jira: fakeJira({ rateLimited: true }), store: memoryStore() };
    const r = await scanBatchAsUser({ context: ctx, payload: {} }, deps);
    assert.equal(r.retryAfter, 120);
    assert.equal(r.cursor, 0);
    assert.equal(r.done, false);
  });
});

describe('leak guard', () => {
  const ctx = { extension: { space: { id: 491521, key: 'EO' } }, accountId: '712020:viewer' };

  test('the dashboard only lists pages the viewer can read', async () => {
    const store = memoryStore();
    await scanBatch(['1', '2', '3'], { confluence: fakeConfluence(), jira: fakeJira(), store });
    const d = await getDashboard({ context: ctx }, { confluence: fakeConfluence({ viewerCanRead: ['2'] }), store });
    assert.deepEqual(d.pages.map((p) => p.pageId), ['2']);
    assert.ok(!('hiddenCount' in d)); // not even a count of hidden pages
  });

  test('fails closed: if the readability check fails, nothing is listed', async () => {
    const store = memoryStore();
    await scanBatch(['1'], { confluence: fakeConfluence(), jira: fakeJira(), store });
    const confluence = fakeConfluence();
    confluence.readablePageIds = async () => new Set(); // what the real client returns on errors
    const d = await getDashboard({ context: ctx }, { confluence, store });
    assert.deepEqual(d.pages, []);
  });
});

describe('Forge SQL install limits', () => {
  test('every queued event carries a concurrency limit', async () => {
    const queue = fakeQueue();
    await enqueuePages(Array.from({ length: 45 }, (_, i) => String(i + 1)), { queue });
    assert.ok(queue.events.every((e) => e.concurrency?.key === 'doc-drift-scan' && e.concurrency?.limit === 2));
  });

  test('"Limits for the current installation have been exceeded" re-queues instead of failing', async () => {
    const store = memoryStore();
    let saves = 0;
    const orig = store.savePageResult.bind(store);
    store.savePageResult = async (...a) => {
      if (++saves === 2) throw new Error('Limits for the current installation have been exceeded');
      return orig(...a);
    };
    const r = await scanBatch(['1', '2', '3'], { confluence: fakeConfluence(), jira: fakeJira(), store });
    assert.equal(r.scanned, 1);
    assert.equal(r.failed, 0);
    assert.deepEqual(r.requeue.map((i) => i.id), ['2', '3']);
    assert.equal(r.retryAfter, 30);
  });
});
