import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { scanPage } from '../src/backend/scan/index.js';
import { memoryStore } from './helpers.js';

const STORAGE =
  '<p>Linked issue: <ac:structured-macro ac:name="jira" ac:schema-version="1"><ac:parameter ac:name="key">PLAT-33508</ac:parameter></ac:structured-macro></p>' +
  '<p>Related: <ac:link ac:card-appearance="inline"><ri:page ri:content-title="Role-specific onboarding request" /></ac:link></p>';

const PAGE = {
  id: '3801089',
  title: 'Drift spike test page',
  spaceId: '98306',
  ownerId: '712020:owner',
  version: { number: 1, createdAt: '2026-11-23T09:12:40.000Z' },
  body: { storage: { value: STORAGE } },
  labels: { results: [] },
};

const DONE_LATER = {
  key: 'PLAT-33508',
  fields: {
    status: { name: 'Done', statusCategory: { key: 'done', name: 'Done' } },
    statuscategorychangedate: '2026-11-24T10:15:00.000-0500',
  },
};

const confluenceFake = (responses) => {
  const calls = [];
  return {
    calls,
    async getPage(id, { as }) {
      calls.push(as);
      return responses[as];
    },
    async getUserStatuses(ids) {
      return new Map(ids.map((id) => [id, responses.ownerStatus ?? 'active']));
    },
    async pageTitleExists() {
      return responses.titleExists ?? true;
    },
  };
};

const jiraFake = (issues, extra = {}) => ({
  calls: [],
  async fetchIssuesByKeys(keys) {
    this.calls.push(keys);
    if (extra.throwStatus) throw Object.assign(new Error('boom'), { status: extra.throwStatus });
    return { issues, fallbackChunks: extra.fallbackChunks ?? 0 };
  },
  async visibleProjectKeys(keys) {
    return new Set(extra.visibleProjects ?? keys);
  },
  async incidentIssueTypeIds() {
    return ['10006'];
  },
  async getRemoteLinks() {
    return [];
  },
  async incidentsForPages(opts) {
    this.incidentOpts = opts;
    return extra.incidents ?? [];
  },
});

describe('scanPage', () => {
  test('page -> links -> Jira -> score -> store: work moved on after the edit is red', async () => {
    const store = memoryStore();
    const jira = jiraFake([DONE_LATER]);
    const r = await scanPage('3801089', { confluence: confluenceFake({ app: { inaccessible: false, page: PAGE } }), jira, store });
    assert.equal(r.status, 'scanned');
    assert.equal(r.result.score, 30);
    assert.equal(r.result.colour, 'red');
    assert.equal(r.result.label, 'Drifted: 1 reason');
    assert.deepEqual(jira.calls, [['PLAT-33508']]);
    assert.equal(store.saved.length, 1);
    assert.deepEqual(store.saved[0].page, {
      id: '3801089', spaceId: '98306', title: 'Drift spike test page', ownerAccountId: '712020:owner', lastEditedAt: '2026-11-23T09:12:40.000Z',
    });
    assert.deepEqual(store.saved[0].links.issueKeys, ['PLAT-33508']);
  });

  test('falls back to reading as the user when the app gets 404', async () => {
    const confluence = confluenceFake({ app: { inaccessible: true, status: 404 }, user: { inaccessible: false, page: PAGE } });
    const r = await scanPage('3801089', { confluence, jira: jiraFake([DONE_LATER]), store: memoryStore(), allowUserFallback: true });
    assert.deepEqual(confluence.calls, ['app', 'user']);
    assert.equal(r.status, 'scanned');
    assert.ok(r.warnings.includes('read-as-user'));
  });

  test('without a user fallback an unreadable page is reported, not stored', async () => {
    const store = memoryStore();
    const r = await scanPage('1', { confluence: confluenceFake({ app: { inaccessible: true, status: 404 } }), jira: null, store });
    assert.deepEqual(r, { status: 'inaccessible', httpStatus: 404 });
    assert.equal(store.saved.length, 0);
  });

  test('a mentioned issue Jira does not return becomes a broken reference', async () => {
    const r = await scanPage('3801089', {
      confluence: confluenceFake({ app: { inaccessible: false, page: PAGE } }),
      jira: jiraFake([]),
      store: memoryStore(),
    });
    assert.deepEqual(
      r.result.evidence.map((e) => e.id),
      ['broken:issue:PLAT-33508']
    );
  });

  test('if Jira fails or is not connected, issues are skipped, not marked broken', async () => {
    for (const jira of [null, jiraFake([], { throwStatus: 401 })]) {
      const r = await scanPage('3801089', { confluence: confluenceFake({ app: { inaccessible: false, page: PAGE } }), jira, store: memoryStore() });
      assert.equal(r.result.score, 0);
      assert.ok(r.warnings.some((w) => w === 'jira-not-connected' || w === 'jira-error:401'));
    }
  });

  test('stored confirmations suppress exactly the confirmed evidence', async () => {
    const store = memoryStore();
    await store.addConfirmation('3801089', ['moved:PLAT-33508:2026-11-24T15:15:00.000Z']);
    const r = await scanPage('3801089', { confluence: confluenceFake({ app: { inaccessible: false, page: PAGE } }), jira: jiraFake([DONE_LATER]), store });
    assert.equal(r.result.score, 0);
    assert.equal(r.result.suppressed.length, 1);
  });

  test('incidents are fetched from configured projects since the last edit', async () => {
    const jira = jiraFake([DONE_LATER], {
      incidents: [{ key: 'OPS-7', fields: { created: '2026-11-25T08:00:00.000+0000' }, remoteLinks: [{ globalId: 'appId=a&pageId=3801089', relationship: 'mentioned in' }] }],
    });
    const r = await scanPage('3801089', {
      confluence: confluenceFake({ app: { inaccessible: false, page: PAGE } }),
      jira,
      store: memoryStore(),
    });
    // bounded: incident issue types only, created at/after the page's last edit
    assert.deepEqual(jira.incidentOpts.typeIds, ['10006']);
    assert.equal(jira.incidentOpts.createdAfter, '2026-11-23T09:12:40.000Z');
    assert.deepEqual(jira.incidentOpts.pageIds, ['3801089']);
    assert.equal(r.result.score, 55);
  });

  test('blast radius comes from the store and is not scored', async () => {
    const store = memoryStore();
    store.countInboundLinks = async () => 7;
    const r = await scanPage('3801089', { confluence: confluenceFake({ app: { inaccessible: false, page: PAGE } }), jira: jiraFake([]), store });
    assert.equal(r.result.blastRadius, 7);
  });

  test('drift-ignore pages are stored green with no evidence', async () => {
    const page = { ...PAGE, labels: { results: [{ name: 'drift-ignore' }] } };
    const r = await scanPage('3801089', { confluence: confluenceFake({ app: { inaccessible: false, page } }), jira: jiraFake([DONE_LATER]), store: memoryStore() });
    assert.equal(r.result.colour, 'green');
    assert.equal(r.result.ignored, true);
  });
});
