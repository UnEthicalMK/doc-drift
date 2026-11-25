import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createConfluenceClient, cursorFromNext } from '../src/backend/confluence/index.js';
import { createJiraClient, ISSUE_FIELDS } from '../src/backend/jira/index.js';
import { jsonResponse, fakeRequester } from './helpers.js';

describe('Confluence client', () => {
  test('getPage asks for storage body, labels and version, as the app by default', async () => {
    const request = fakeRequester(() => jsonResponse(200, { id: '3801089', title: 'T', version: { createdAt: 'x' } }));
    const c = createConfluenceClient({ request });
    const r = await c.getPage('3801089');
    assert.equal(r.inaccessible, false);
    assert.equal(r.page.id, '3801089');
    assert.deepEqual(request.calls[0], {
      as: 'app',
      method: 'GET',
      product: 'confluence',
      path: '/wiki/api/v2/pages/3801089?body-format=storage&include-labels=true&include-version=true',
    });
  });

  test('getPage reports 403/404 as inaccessible instead of throwing', async () => {
    for (const status of [403, 404]) {
      const c = createConfluenceClient({ request: fakeRequester(() => jsonResponse(status, { errors: [] })) });
      assert.deepEqual(await c.getPage('1'), { inaccessible: true, status });
    }
  });

  test('getPage can run as the user and encodes the id', async () => {
    const request = fakeRequester(() => jsonResponse(200, {}));
    await createConfluenceClient({ request }).getPage('1/../2', { as: 'user' });
    assert.equal(request.calls[0].as, 'user');
    assert.equal(request.calls[0].path.startsWith('/wiki/api/v2/pages/1%2F..%2F2?'), true);
  });

  test('getPage throws on other errors', async () => {
    const c = createConfluenceClient({ request: fakeRequester(() => jsonResponse(500, {})) });
    await assert.rejects(() => c.getPage('1'), /HTTP 500/);
  });

  test('listPagesInSpace follows the cursor in _links.next', async () => {
    const request = fakeRequester(({ path }) =>
      path.includes('cursor=')
        ? jsonResponse(200, { results: [{ id: '3', title: 'C', spaceId: '9' }], _links: {} })
        : jsonResponse(200, {
            results: [
              { id: '1', title: 'A', spaceId: '9', ownerId: 'o1' },
              { id: '2', title: 'B', spaceId: '9' },
            ],
            _links: { next: '/wiki/api/v2/spaces/9/pages?limit=250&cursor=abc%3D%3D' },
          })
    );
    const pages = await createConfluenceClient({ request }).listPagesInSpace('9');
    assert.deepEqual(
      pages.map((p) => p.id),
      ['1', '2', '3']
    );
    assert.equal(request.calls[0].path, '/wiki/api/v2/spaces/9/pages?status=current&limit=250');
    assert.equal(request.calls[1].path, '/wiki/api/v2/spaces/9/pages?status=current&limit=250&cursor=abc%3D%3D');
  });

  test('cursorFromNext', () => {
    assert.equal(cursorFromNext('/wiki/api/v2/spaces/9/pages?limit=1&cursor=xyz'), 'xyz');
    assert.equal(cursorFromNext('/wiki/api/v2/spaces/9/pages'), null);
    assert.equal(cursorFromNext(undefined), null);
  });
});

const searchPage = (issues, extra = {}) => jsonResponse(200, { issues, isLast: true, ...extra });

describe('Jira client: fetchIssuesByKeys', () => {
  test('one bounded POST search per 50 keys, with the two fields we need', async () => {
    const request = fakeRequester(({ body }) => searchPage([{ key: 'PLAT-1', fields: {} }].slice(0, body.jql.includes('PLAT-1,') || body.jql.includes('(PLAT-1)') ? 1 : 0)));
    const keys = Array.from({ length: 60 }, (_, i) => `PLAT-${i + 1}`);
    const r = await createJiraClient({ request }).fetchIssuesByKeys(keys);
    assert.equal(request.calls.length, 2);
    assert.ok(request.calls.every((c) => c.method === 'POST' && c.path === '/rest/api/3/search/jql'));
    assert.deepEqual(request.calls[0].body.fields, ISSUE_FIELDS);
    assert.match(request.calls[0].body.jql, /^key in \(PLAT-1, .*PLAT-50\) ORDER BY key$/);
    assert.match(request.calls[1].body.jql, /^key in \(PLAT-51, .*PLAT-60\) ORDER BY key$/);
    assert.equal(r.fallbackChunks, 0);
  });

  test('follows nextPageToken until isLast', async () => {
    const request = fakeRequester(({ body }) =>
      body.nextPageToken
        ? searchPage([{ key: 'PLAT-2' }])
        : jsonResponse(200, { issues: [{ key: 'PLAT-1' }], nextPageToken: 'tok', isLast: false })
    );
    const r = await createJiraClient({ request }).fetchIssuesByKeys(['PLAT-1', 'PLAT-2']);
    assert.deepEqual(
      r.issues.map((i) => i.key),
      ['PLAT-1', 'PLAT-2']
    );
    assert.equal(request.calls[1].body.nextPageToken, 'tok');
  });

  test('falls back to bulkfetch when Jira rejects a chunk with 400', async () => {
    const request = fakeRequester(({ path, body }) => {
      if (path === '/rest/api/3/search/jql') return jsonResponse(400, { errorMessages: ["An issue with key 'PLAT-9' does not exist"] });
      if (path === '/rest/api/3/issue/bulkfetch') {
        assert.deepEqual(body, { issueIdsOrKeys: ['PLAT-1', 'PLAT-9'], fields: ISSUE_FIELDS });
        return jsonResponse(200, { issues: [{ key: 'PLAT-1' }], issueErrors: [{ id: 'PLAT-9', errorMessage: 'not found' }] });
      }
    });
    const r = await createJiraClient({ request }).fetchIssuesByKeys(['PLAT-1', 'PLAT-9']);
    assert.deepEqual(
      r.issues.map((i) => i.key),
      ['PLAT-1']
    );
    assert.equal(r.fallbackChunks, 1);
  });

  test('other search errors are thrown, not hidden', async () => {
    const request = fakeRequester(() => jsonResponse(401, {}));
    await assert.rejects(() => createJiraClient({ request }).fetchIssuesByKeys(['PLAT-1']), /HTTP 401/);
  });

  test('no keys means no requests at all', async () => {
    const request = fakeRequester(() => null);
    const r = await createJiraClient({ request }).fetchIssuesByKeys([]);
    assert.deepEqual(r, { issues: [], fallbackChunks: 0, queries: 0 });
    assert.equal(request.calls.length, 0);
  });
});

describe('Jira client: fetchIncidents', () => {
  const LINK = { globalId: 'appId=a&pageId=3801089', relationship: 'mentioned in' };

  test('bounded project + date JQL, then remote links per incident', async () => {
    const request = fakeRequester(({ path, body }) => {
      if (path === '/rest/api/3/search/jql') {
        assert.equal(body.jql, 'project in (OPS, INC) AND created >= "2026-11-01" ORDER BY created DESC');
        assert.deepEqual(body.fields, ['created']);
        return searchPage([{ key: 'OPS-7', fields: { created: '2026-11-10T08:00:00.000+0000' } }]);
      }
      if (path === '/rest/api/3/issue/OPS-7/remotelink') return jsonResponse(200, [LINK]);
    });
    const r = await createJiraClient({ request }).fetchIncidents({ projectKeys: ['ops', 'INC'], createdAfter: '2026-11-01T09:12:40.000Z' });
    assert.deepEqual(r, [{ key: 'OPS-7', fields: { created: '2026-11-10T08:00:00.000+0000' }, remoteLinks: [LINK] }]);
  });

  test('no valid projects means no query', async () => {
    const request = fakeRequester(() => null);
    assert.deepEqual(await createJiraClient({ request }).fetchIncidents({ projectKeys: ['x y', ''] }), []);
    assert.equal(request.calls.length, 0);
  });

  test('a failed remote-link read gives an empty list for that incident', async () => {
    const request = fakeRequester(({ path }) =>
      path === '/rest/api/3/search/jql' ? searchPage([{ key: 'OPS-1', fields: { created: 'c' } }]) : jsonResponse(403, {})
    );
    const r = await createJiraClient({ request }).fetchIncidents({ projectKeys: ['OPS'] });
    assert.deepEqual(r[0].remoteLinks, []);
  });

  test('rejects a malformed createdAfter instead of building JQL from it', async () => {
    const request = fakeRequester(() => searchPage([]));
    await assert.rejects(() => createJiraClient({ request }).fetchIncidents({ projectKeys: ['OPS'], createdAfter: '" OR 1=1' }));
  });
});
