import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadDemo, removeDemo, DEMO_SPACE_KEY, DEMO_PAGES, DEAD_TITLE } from '../src/backend/demo.js';
import { getSettings } from '../src/backend/settings.js';
import { extractStorageLinks } from '../src/backend/parsers/storageLinks.js';
import { memoryStore } from './helpers.js';

const ctx = { accountId: '712020:admin' };

function fakes({ admin = true, incidentTypes = true, existingSpace = null, failOn = null, remoteLinks = {} } = {}) {
  const log = [];
  let n = 0;
  const maybeFail = (step) => {
    if (failOn === step) {
      failOn = null; // fail once
      throw Object.assign(new Error(`boom at ${step}`), { status: 500 });
    }
  };
  const confluence = {
    async isSiteAdmin() {
      return admin;
    },
    async getSpaceByKey() {
      return existingSpace;
    },
    async createSpace(s) {
      maybeFail('space');
      log.push(['createSpace', s.key]);
      return { id: '900', key: s.key, homepageId: '901' };
    },
    async createPage({ title, storage, spaceId, parentId }) {
      maybeFail(`page:${title}`);
      const id = String(1000 + ++n);
      log.push(['createPage', title, spaceId, parentId, storage]);
      return { id, title, url: `https://site/wiki/spaces/DOCDRIFT/pages/${id}` };
    },
    async deletePage(id) {
      log.push(['deletePage', id]);
      return true;
    },
    async deleteSpace(key) {
      log.push(['deleteSpace', key]);
      return true;
    },
  };
  let issueNo = 0;
  const jira = {
    async projectIssueTypes(projectKey) {
      if (projectKey === 'ITS' && incidentTypes) return [{ id: '1', name: 'Task' }, { id: '10006', name: '[System] Incident' }];
      return [{ id: '10001', name: 'Story' }, { id: '10002', name: 'Task' }];
    },
    async createIssue({ projectKey, issueTypeId, summary, text }) {
      maybeFail(`issue:${summary}`);
      const key = `${projectKey}-${++issueNo}`;
      log.push(['createIssue', key, issueTypeId, summary, text]);
      return { id: String(issueNo), key };
    },
    async transitionToDone(key) {
      log.push(['transitionToDone', key]);
    },
    async createRemoteLink(key, link) {
      log.push(['createRemoteLink', key, link]);
    },
    async deleteIssue(key) {
      log.push(['deleteIssue', key]);
    },
    async getRemoteLinks(key) {
      return typeof remoteLinks === 'function' ? remoteLinks(key) : remoteLinks[key] ?? [];
    },
    async isConnected() {
      return true;
    },
    async listProjects() {
      return [{ key: 'PLAT', name: 'Platform', type: 'software' }];
    },
  };
  const queue = { pushed: [], async push(ev) { this.pushed.push(...[].concat(ev)); } };
  return { confluence, jira, store: memoryStore(), queue, log };
}

describe('Load demo data', () => {
  test('only site admins (checked as the user) can load or remove', async () => {
    const d = fakes({ admin: false });
    assert.equal((await loadDemo({ context: ctx, payload: { projectKey: 'PLAT' } }, d)).code, 'not-allowed');
    assert.equal((await removeDemo({ context: ctx }, d)).code, 'not-allowed');
    assert.equal(d.log.length, 0);
  });

  test('creates the space, issues and pages, then moves/links/deletes AFTER the pages exist', async () => {
    const d = fakes();
    await d.store.setState('confluence_app_ids', ['abc-123']);
    const r = await loadDemo({ context: ctx, payload: { projectKey: 'PLAT', incidentProjectKey: 'ITS' } }, d);
    assert.equal(r.status, 'loaded');
    const ops = d.log.map((l) => l[0]);
    assert.deepEqual(ops, [
      'createSpace', 'createIssue', 'createIssue',
      'createPage', 'createPage', 'createPage', 'createPage',
      'transitionToDone', 'createIssue', 'createRemoteLink', 'deleteIssue',
    ]);
    assert.equal(d.log[0][1], DEMO_SPACE_KEY);
    // pages: titles, under the space homepage, with the expected links
    const pages = d.log.filter((l) => l[0] === 'createPage');
    assert.deepEqual(pages.map((l) => l[1]), Object.values(DEMO_PAGES));
    assert.ok(pages.every((l) => l[2] === '900' && l[3] === '901'));
    assert.deepEqual(extractStorageLinks(pages[0][4]).issueKeys, ['PLAT-1']); // runbook -> issue A
    const checkout = extractStorageLinks(pages[2][4]);
    assert.deepEqual(checkout.issueKeys, ['PLAT-2']); // checkout -> issue C (deleted later)
    assert.deepEqual(checkout.pages, [
      { title: DEAD_TITLE, source: 'ac-link' },
      { title: DEMO_PAGES.runbook, source: 'ac-link' }, // working link -> "Linked pages" in the dialog
    ]);
    assert.deepEqual(extractStorageLinks(pages[0][4]).pages, []); // runbook links nowhere (its badge is edit-time based)
    assert.deepEqual(extractStorageLinks(pages[1][4]).pages, []); // nor does the escalation guide
    assert.deepEqual(extractStorageLinks(pages[3][4]).issueKeys, []); // onboarding: green
    // A moved to Done, incident is a real incident type in ITS, linked by globalId, C deleted
    assert.deepEqual(d.log.find((l) => l[0] === 'transitionToDone'), ['transitionToDone', 'PLAT-1']);
    const incident = d.log.filter((l) => l[0] === 'createIssue')[2];
    assert.equal(incident[1], 'ITS-3');
    assert.equal(incident[2], '10006');
    const link = d.log.find((l) => l[0] === 'createRemoteLink');
    assert.equal(link[1], 'ITS-3');
    assert.equal(link[2].globalId, `appId=abc-123&pageId=${r.state.created.pages.escalation.id}`);
    assert.deepEqual(d.log.find((l) => l[0] === 'deleteIssue'), ['deleteIssue', 'PLAT-2']);
    // the demo pages are queued for scanning
    assert.equal(d.queue.pushed[0].body.pages.length, 4);
  });

  test("with no known app-link id, it learns Confluence's id from issue A's link to the runbook", async () => {
    let runbookId = null;
    const d = fakes({
      remoteLinks: (key) => (key === 'PLAT-1' && runbookId
        ? [{ application: { type: 'com.atlassian.confluence' }, globalId: `appId=a11ce001-0000&pageId=${runbookId}` },
           { application: { type: 'com.atlassian.confluence' }, globalId: 'appId=dead0002-0000&pageId=42' }]
        : []),
    });
    const create = d.confluence.createPage;
    d.confluence.createPage = async (p) => {
      const r = await create(p);
      if (p.title === DEMO_PAGES.runbook) runbookId = r.id;
      return r;
    };
    const r = await loadDemo({ context: ctx, payload: { projectKey: 'PLAT', incidentProjectKey: 'ITS' } }, d);
    const link = d.log.find((l) => l[0] === 'createRemoteLink');
    assert.equal(link[2].globalId, `appId=a11ce001-0000&pageId=${r.state.created.pages.escalation.id}`);
    assert.deepEqual(await d.store.getState('confluence_app_ids'), ['a11ce001-0000']);
  });

  test('with no app-link id to learn, the incident links to the page by URL only', async () => {
    const d = fakes();
    await loadDemo({ context: ctx, payload: { projectKey: 'PLAT', incidentProjectKey: 'ITS' } }, d);
    const link = d.log.find((l) => l[0] === 'createRemoteLink');
    assert.equal(link[2].globalId, null);
    assert.match(link[2].url, /\/pages\/\d+$/);
  });

  test('a second click does not duplicate anything', async () => {
    const d = fakes();
    await loadDemo({ context: ctx, payload: { projectKey: 'PLAT' } }, d);
    const before = d.log.length;
    const r = await loadDemo({ context: ctx, payload: { projectKey: 'PLAT' } }, d);
    assert.equal(r.status, 'already-loaded');
    assert.equal(d.log.length, before);
  });

  test('a failed run resumes where it stopped, without duplicates', async () => {
    const d = fakes({ failOn: `page:${DEMO_PAGES.checkout}` });
    await assert.rejects(() => loadDemo({ context: ctx, payload: { projectKey: 'PLAT' } }, d), /boom/);
    const r = await loadDemo({ context: ctx, payload: {} }, d); // project remembered from the first run
    assert.equal(r.status, 'loaded');
    const count = (op) => d.log.filter((l) => l[0] === op).length;
    assert.equal(count('createSpace'), 1);
    assert.equal(count('createPage'), 4);
    assert.equal(count('createIssue'), 3);
  });

  test('without an incident issue type the demo explains why "Incident cited it" will not show', async () => {
    const d = fakes({ incidentTypes: false });
    const r = await loadDemo({ context: ctx, payload: { projectKey: 'PLAT' } }, d);
    assert.equal(r.state.created.incident.isIncident, false);
    assert.match(r.state.notes.join(' '), /no incident issue type/);
  });

  test('never touches a DOCDRIFT space it did not create', async () => {
    const d = fakes({ existingSpace: { id: '5', key: DEMO_SPACE_KEY } });
    const r = await loadDemo({ context: ctx, payload: { projectKey: 'PLAT' } }, d);
    assert.equal(r.code, 'space-exists');
    assert.equal(d.log.length, 0);
  });

  test('rejects a bad project key before creating anything', async () => {
    const d = fakes();
    const r = await loadDemo({ context: ctx, payload: { projectKey: 'plat; DROP' } }, d);
    assert.equal(r.code, 'bad-project');
    assert.equal(d.log.length, 0);
  });
});

describe('Remove demo data', () => {
  test('deletes only what was recorded, then forgets it', async () => {
    const d = fakes();
    const loaded = await loadDemo({ context: ctx, payload: { projectKey: 'PLAT', incidentProjectKey: 'ITS' } }, d);
    d.log.length = 0;
    const r = await removeDemo({ context: ctx }, d);
    assert.equal(r.status, 'removed');
    const pageIds = Object.values(loaded.state.created.pages).map((p) => p.id);
    assert.deepEqual(r.removed, { issues: ['ITS-3', 'PLAT-1'], pages: pageIds, space: DEMO_SPACE_KEY });
    assert.deepEqual(d.log.map((l) => l.slice(0, 2)), [
      ['deleteIssue', 'ITS-3'],
      ['deleteIssue', 'PLAT-1'],
      ...pageIds.map((id) => ['deletePage', id]),
      ['deleteSpace', DEMO_SPACE_KEY],
    ]);
    assert.equal(await d.store.getState('demo_data'), null);
    assert.equal((await removeDemo({ context: ctx }, d)).status, 'nothing-to-remove');
  });

  test('a partial load removes just the parts that exist', async () => {
    const d = fakes({ failOn: `page:${DEMO_PAGES.escalation}` });
    await assert.rejects(() => loadDemo({ context: ctx, payload: { projectKey: 'PLAT' } }, d));
    d.log.length = 0;
    const r = await removeDemo({ context: ctx }, d);
    assert.deepEqual(r.removed.issues, ['PLAT-1', 'PLAT-2']); // C was not deleted yet
    assert.equal(r.removed.pages.length, 1); // only the runbook existed
  });
});

describe('Settings', () => {
  test('shows Jira status, unreadable spaces, runs, points, admin state and projects', async () => {
    const d = fakes();
    await d.store.recordUnreadable('491521', 'EO');
    await d.store.startRun({ runId: 'nightly-1', kind: 'nightly' });
    const s = await getSettings({ context: ctx }, d);
    assert.equal(s.jiraConnected, true);
    assert.deepEqual(s.unreadableSpaces.map((u) => u.spaceKey), ['EO']);
    assert.equal(s.lastNightly.runId, 'nightly-1');
    assert.equal(s.points.workMovedDone, 30);
    assert.equal(s.isSiteAdmin, true);
    assert.deepEqual(s.projects.map((p) => p.key), ['PLAT']);
    assert.equal(s.demo, null);
  });

  test('Jira not connected: no project list, flag shown', async () => {
    const d = fakes();
    d.jira.isConnected = async () => false;
    const s = await getSettings({ context: ctx }, d);
    assert.equal(s.jiraConnected, false);
    assert.deepEqual(s.projects, []);
  });

  test('non-admins get no project list', async () => {
    const s = await getSettings({ context: ctx }, fakes({ admin: false }));
    assert.equal(s.isSiteAdmin, false);
    assert.deepEqual(s.projects, []);
  });
});
