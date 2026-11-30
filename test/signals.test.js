import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { gatherSignals, signalsForPage, ownerActiveFrom, appIdFromRemoteLinks, titleHash } from '../src/backend/scan/signals.js';
import { scoreAndStorePage } from '../src/backend/scan/index.js';
import { createJiraClient } from '../src/backend/jira/index.js';
import { createConfluenceClient } from '../src/backend/confluence/index.js';
import { memoryStore, fakeRequester, jsonResponse } from './helpers.js';

const APP_ID = '8b97f84e-ee85-3c62-a18b-08d4edb6d514';
const macro = (k) => `<ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">${k}</ac:parameter></ac:structured-macro>`;
const titleLink = (t, spaceKey) =>
  `<ac:link><ri:page ri:content-title="${t}"${spaceKey ? ` ri:space-key="${spaceKey}"` : ''} /></ac:link>`;
const page = (id, body, extra = {}) => ({
  id: String(id),
  title: `Page ${id}`,
  spaceId: '2523139',
  ownerId: '712020:owner',
  version: { createdAt: '2026-11-20T10:00:00.000Z' },
  body: { storage: { value: body } },
  labels: { results: [] },
  ...extra,
});

function fakes({ issues = [], visible = ['PLAT'], incidents = [], statuses = {}, titles = {}, remoteLinks = {} } = {}) {
  const jira = {
    calls: {},
    async fetchIssuesByKeys(keys) {
      return { issues: issues.filter((i) => keys.includes(i.key)), fallbackChunks: 0, queries: 1 };
    },
    async visibleProjectKeys(keys) {
      this.calls.visible = keys;
      return new Set(keys.filter((k) => visible.includes(k)));
    },
    async incidentIssueTypeIds() {
      return ['10006', '10037'];
    },
    async getRemoteLinks(key) {
      return remoteLinks[key] ?? [];
    },
    async incidentsForPages(opts) {
      this.calls.incidents = opts;
      return incidents;
    },
  };
  const confluence = {
    async getUserStatuses(ids) {
      return new Map(ids.map((id) => [id, statuses[id] ?? 'active']));
    },
    async pageTitleExists(spaceId, title) {
      return titles[title] ?? true;
    },
  };
  return { jira, confluence, store: memoryStore() };
}

async function scoreOne(p, deps) {
  const g = await gatherSignals([p], deps);
  return (await scoreAndStorePage(p, signalsForPage(p, g), deps)).result;
}

describe('Broken references', () => {
  test('a deleted key in a visible project is broken; a key from an invisible project is not', async () => {
    const deps = fakes({ visible: ['PLAT'] });
    const r = await scoreOne(page(1, macro('PLAT-9') + macro('SECRET-1')), deps);
    assert.deepEqual(r.evidence.map((e) => e.id), ['broken:issue:PLAT-9']);
    assert.deepEqual(deps.jira.calls.visible.sort(), ['PLAT', 'SECRET']);
  });

  test('if project visibility cannot be checked, nothing is called broken', async () => {
    const deps = fakes();
    deps.jira.visibleProjectKeys = async () => {
      throw Object.assign(new Error('boom'), { status: 500 });
    };
    const r = await scoreOne(page(1, macro('PLAT-9')), deps);
    assert.deepEqual(r.evidence, []);
  });

  test('a same-space page title that no longer resolves is broken, with a stable id', async () => {
    const deps = fakes({ titles: { 'Old runbook': false } });
    const r = await scoreOne(page(1, titleLink('Old runbook') + titleLink('Still here')), deps);
    assert.deepEqual(r.evidence.map((e) => [e.id, e.message]), [
      [`broken:page:t-${titleHash('2523139:old runbook')}`, 'Links to "Old runbook", which no longer exists.'],
    ]);
  });

  test('demo checkout page: a working link next to a dead one keeps it at 20 (two broken refs, not three)', async () => {
    const deps = fakes({ titles: { 'Checkout architecture (retired)': false, 'Payments rollback runbook': true } });
    const body = macro('PLAT-2') + titleLink('Checkout architecture (retired)') + titleLink('Payments rollback runbook');
    const r = await scoreOne(page(1, body), deps);
    assert.equal(r.score, 20);
    assert.equal(r.colour, 'amber');
    assert.deepEqual(r.evidence.map((e) => e.signal).sort(), ['broken-reference', 'broken-reference']);
  });

  test('links to pages in another space are not checked (unknown, never broken)', async () => {
    const deps = fakes({ titles: { Elsewhere: false } });
    const r = await scoreOne(page(1, titleLink('Elsewhere', 'OTHER')), deps);
    assert.deepEqual(r.evidence, []);
  });
});

describe('Incident cited it', () => {
  const linkTo = (id) => ({ application: { type: 'com.atlassian.confluence' }, globalId: `appId=${APP_ID}&pageId=${id}`, relationship: 'mentioned in' });

  test('an incident created after the last edit and linked to the page counts (25)', async () => {
    const deps = fakes({ incidents: [{ key: 'ITS-1', fields: { created: '2026-11-22T08:00:00.000+0000' }, remoteLinks: [linkTo(1)], descriptionPageIds: [] }] });
    const r = await scoreOne(page(1, ''), deps);
    assert.deepEqual(r.evidence.map((e) => [e.id, e.points]), [['incident:ITS-1', 25]]);
  });

  test('an incident created BEFORE the last edit does not count', async () => {
    const deps = fakes({ incidents: [{ key: 'ITS-2', fields: { created: '2026-11-19T08:00:00.000+0000' }, remoteLinks: [linkTo(1)], descriptionPageIds: [] }] });
    const r = await scoreOne(page(1, ''), deps);
    assert.deepEqual(r.evidence, []);
  });

  test('an incident that mentions the page in its description counts; one about another page does not', async () => {
    const deps = fakes({
      incidents: [
        { key: 'ITS-3', fields: { created: '2026-11-22T08:00:00.000+0000' }, remoteLinks: [], descriptionPageIds: ['1'] },
        { key: 'ITS-4', fields: { created: '2026-11-22T08:00:00.000+0000' }, remoteLinks: [linkTo(2)], descriptionPageIds: ['2'] },
      ],
    });
    const r = await scoreOne(page(1, ''), deps);
    assert.deepEqual(r.evidence.map((e) => e.id), ['incident:ITS-3']);
  });

  test('the incident search is bounded: incident types and created >= the oldest last edit in the batch', async () => {
    const deps = fakes();
    await gatherSignals(
      [page(1, ''), page(2, '', { version: { createdAt: '2026-11-10T00:00:00.000Z' } })],
      deps
    );
    assert.deepEqual(deps.jira.calls.incidents, {
      pageIds: ['1', '2'],
      appIds: [],
      typeIds: ['10006', '10037'],
      createdAfter: '2026-11-10T00:00:00.000Z',
    });
  });

  test("Confluence's app-link id is learned from a link to a page in this batch and stored", async () => {
    const deps = fakes({ remoteLinks: { 'PLAT-1': [linkTo(1)] }, issues: [{ key: 'PLAT-1', fields: {} }] });
    await gatherSignals([page(1, macro('PLAT-1'))], deps);
    assert.deepEqual(deps.jira.calls.incidents.appIds, [APP_ID]);
    assert.deepEqual(await deps.store.getState('confluence_app_ids'), [APP_ID]);
  });

  test('a link to a page outside the batch (maybe an old app link) is not trusted', async () => {
    const deps = fakes({ remoteLinks: { 'PLAT-1': [linkTo(5)] }, issues: [{ key: 'PLAT-1', fields: {} }] });
    await gatherSignals([page(1, macro('PLAT-1'))], deps);
    assert.deepEqual(deps.jira.calls.incidents.appIds, []);
    assert.equal(await deps.store.getState('confluence_app_ids'), null);
  });

  test('the old single stored appId is ignored (it may be a dead app link)', async () => {
    const deps = fakes();
    await deps.store.setState('confluence_app_id', 'ba4525e9-6d06-3a39-967a-f82093b4d003');
    await gatherSignals([page(1, '')], deps);
    assert.deepEqual(deps.jira.calls.incidents.appIds, []);
  });
});

describe('Owner gone', () => {
  test('active owner -> nothing', async () => {
    const r = await scoreOne(page(1, ''), fakes({ statuses: { '712020:owner': 'active' } }));
    assert.deepEqual(r.evidence, []);
  });

  test('deactivated (inactive or closed) owner -> owner:<id>:deactivated, 20 points', async () => {
    for (const status of ['inactive', 'closed']) {
      const r = await scoreOne(page(1, ''), fakes({ statuses: { '712020:owner': status } }));
      assert.deepEqual(r.evidence.map((e) => [e.id, e.points]), [['owner:712020:owner:deactivated', 20]]);
    }
  });

  test('unknown status -> nothing; falls back to authorId when there is no ownerId', async () => {
    assert.deepEqual((await scoreOne(page(1, ''), fakes({ statuses: { '712020:owner': 'unknown' } }))).evidence, []);
    const p = page(1, '', { ownerId: undefined, authorId: '712020:author' });
    const r = await scoreOne(p, fakes({ statuses: { '712020:author': 'closed' } }));
    assert.deepEqual(r.evidence.map((e) => e.id), ['owner:712020:author:deactivated']);
  });

  test('status mapping', () => {
    assert.equal(ownerActiveFrom('active'), true);
    assert.equal(ownerActiveFrom('inactive'), false);
    assert.equal(ownerActiveFrom('closed'), false);
    assert.equal(ownerActiveFrom('unknown'), null);
    assert.equal(ownerActiveFrom(undefined), null);
  });
});

describe('clients for the new signals', () => {
  test('users-bulk keeps only accountStatus (names and emails are dropped)', async () => {
    const request = fakeRequester(({ path, body, method }) => {
      assert.equal(method, 'POST');
      assert.equal(path, '/wiki/api/v2/users-bulk');
      assert.deepEqual(body, { accountIds: ['a', 'b'] });
      return jsonResponse(200, {
        results: [
          { accountId: 'a', accountStatus: 'active', displayName: 'Ann', email: 'ann@example.com' },
          { accountId: 'b', accountStatus: 'closed', publicName: 'Bob', email: 'bob@example.com' },
        ],
      });
    });
    const m = await createConfluenceClient({ request }).getUserStatuses(['a', 'b', 'a']);
    assert.deepEqual([...m], [['a', 'active'], ['b', 'closed']]);
    assert.doesNotMatch(JSON.stringify([...m]), /@|Ann|Bob/);
  });

  test('page title lookup is scoped to the space and reports unreadable as null', async () => {
    const request = fakeRequester(({ path }) =>
      path.includes('space-id=9') ? jsonResponse(200, { results: [] }) : jsonResponse(404, {})
    );
    const c = createConfluenceClient({ request });
    assert.equal(await c.pageTitleExists('9', 'R&D plan'), false);
    assert.match(request.calls[0].path, /^\/wiki\/api\/v2\/pages\?space-id=9&title=R%26D%20plan&status=current&limit=1$/);
    assert.equal(await c.pageTitleExists('8', 'x'), null);
  });

  test('project visibility uses project/search?keys=…', async () => {
    const request = fakeRequester(({ path }) => {
      assert.equal(path, '/rest/api/3/project/search?maxResults=50&keys=PLAT&keys=SECRET');
      return jsonResponse(200, { values: [{ key: 'PLAT' }] });
    });
    const v = await createJiraClient({ request }).visibleProjectKeys(['plat', 'SECRET', 'bad key']);
    assert.deepEqual([...v], ['PLAT']);
  });

  test('incident types: incidents only, not post-incident reviews or requests', async () => {
    const request = fakeRequester(() =>
      jsonResponse(200, [
        { id: '10006', name: '[System] Incident' },
        { id: '10037', name: 'Security Incident' },
        { id: '10029', name: '[System] Post-incident review' },
        { id: '10027', name: 'Submit a request or incident' },
        { id: '10001', name: 'Story' },
      ])
    );
    assert.deepEqual(await createJiraClient({ request }).incidentIssueTypeIds(), ['10006', '10037']);
  });

  test('incident search tries every known Confluence app-link id', async () => {
    const jqls = [];
    const request = fakeRequester(({ path, body }) => {
      if (path === '/rest/api/3/search/jql') {
        jqls.push(body.jql);
        return jsonResponse(200, { issues: [], isLast: true });
      }
    });
    await createJiraClient({ request, now: () => Date.parse('2026-11-20T11:00:00.000Z') }).incidentsForPages({
      pageIds: ['1001'],
      appIds: ['aaaa-1111', 'bbbb-2222', 'bad id'],
      typeIds: ['10006'],
      createdAfter: '2026-11-20T10:00:00.000Z',
    });
    assert.ok(jqls[0].startsWith('issue in issuesWithRemoteLinksByGlobalId("appId=aaaa-1111&pageId=1001", "appId=bbbb-2222&pageId=1001")'));
  });

  test('incident search JQL is bounded and only uses validated values', async () => {
    const jqls = [];
    const request = fakeRequester(({ path, body }) => {
      if (path === '/rest/api/3/search/jql') {
        jqls.push(body.jql);
        if (body.jql.startsWith('issue in')) return jsonResponse(200, { issues: [{ key: 'ITS-1', fields: { created: 'c1' } }], isLast: true });
        return jsonResponse(200, {
          issues: [
            { key: 'ITS-2', fields: { created: 'c2', description: { content: [{ text: 'see /wiki/spaces/MD/pages/1001/Runbook' }] } } },
            { key: 'ITS-3', fields: { created: 'c3', description: { content: [{ text: 'mentions 10010 only' }] } } },
          ],
          isLast: true,
        });
      }
      if (path === '/rest/api/3/issue/ITS-1/remotelink') return jsonResponse(200, [{ globalId: `appId=${APP_ID}&pageId=1001` }]);
    });
    const r = await createJiraClient({ request, now: () => Date.parse('2026-11-20T11:00:00.000Z') }).incidentsForPages({
      pageIds: ['1001', 'x"); DROP'],
      appId: APP_ID,
      typeIds: ['10006', '10037', 'nope'],
      createdAfter: '2026-11-20T10:00:00.000Z',
    });
    assert.equal(jqls[0], `issue in issuesWithRemoteLinksByGlobalId("appId=${APP_ID}&pageId=1001") AND issuetype in (10006, 10037) AND created >= -61m ORDER BY created DESC`);
    assert.equal(jqls[1], 'issuetype in (10006, 10037) AND created >= -61m AND (text ~ "\\"1001\\"") ORDER BY created DESC');
    assert.deepEqual(r.map((i) => [i.key, i.remoteLinks.length, i.descriptionPageIds]), [
      ['ITS-1', 1, []],
      ['ITS-2', 0, ['1001']],
    ]);
  });

  test('no incident types or no pages means no search', async () => {
    const request = fakeRequester(() => null);
    const j = createJiraClient({ request });
    assert.deepEqual(await j.incidentsForPages({ pageIds: ['1'], typeIds: [] }), []);
    assert.deepEqual(await j.incidentsForPages({ pageIds: [], typeIds: ['10006'] }), []);
    assert.equal(request.calls.length, 0);
  });
});

test('appIdFromRemoteLinks reads only Confluence links, optionally only to given pages', () => {
  assert.equal(appIdFromRemoteLinks([{ application: { type: 'com.atlassian.confluence' }, globalId: `appId=${APP_ID}&pageId=1` }], ['2']), null);
  assert.equal(appIdFromRemoteLinks([{ application: { type: 'com.atlassian.confluence' }, globalId: `appId=${APP_ID}&pageId=2` }], ['2']), APP_ID);
  assert.equal(appIdFromRemoteLinks([{ application: { type: 'other' }, globalId: `appId=${APP_ID}&pageId=1` }]), null);
  assert.equal(appIdFromRemoteLinks([{ application: { type: 'com.atlassian.confluence' }, globalId: `appId=${APP_ID}&pageId=1` }]), APP_ID);
});
