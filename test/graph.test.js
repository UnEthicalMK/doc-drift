import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createGraphClient, pageAri, userAri } from '../src/backend/graph/index.js';
import { getRelated } from '../src/backend/actions.js';
import { memoryStore } from './helpers.js';

const CLOUD = '1f968630-7c4a-4771-97d6-9c7c8b5505ea';
const edges = (nodes) => ({ edges: nodes.map((node) => ({ node })) });
const user = (accountId) => ({ __typename: 'AtlassianUser', accountId });

function fakeGraph(responses) {
  const calls = [];
  const requestGraph = async (query, variables) => {
    calls.push({ query, variables });
    for (const [match, res] of responses) if (query.includes(match)) return typeof res === 'function' ? res(variables) : res;
    return { data: null, errors: [] };
  };
  return { client: createGraphClient({ requestGraph }), calls };
}

describe('Teamwork Graph client (curated queries)', () => {
  test('page people: owners first, creator, contributors without owners, as account ids', async () => {
    const { client, calls } = fakeGraph([
      ['confluencePageOwners', { data: { owners: edges([user('712020:a')]), creator: edges([user('712020:b')]), contributors: edges([user('712020:a'), user('712020:c')]) } }],
    ]);
    const r = await client.pagePeople(CLOUD, '42');
    assert.deepEqual(r, { owners: ['712020:a'], creator: '712020:b', contributors: ['712020:c'], errors: 0 });
    assert.deepEqual(calls[0].variables, { id: pageAri(CLOUD, '42') });
    assert.equal(pageAri(CLOUD, '42'), `ari:cloud:confluence:${CLOUD}:page/42`);
  });

  test('never asks the graph for names or emails of people', async () => {
    const { client, calls } = fakeGraph([]);
    await client.pagePeople(CLOUD, '42');
    await client.userTeams('712020:a');
    for (const c of calls) {
      assert.doesNotMatch(c.query, /\bemail\b/);
      assert.doesNotMatch(c.query, /AtlassianUser \{[^}]*\bname\b/);
    }
  });

  test('empty or failing graph gives empty results, not errors', async () => {
    const { client } = fakeGraph([['confluencePageOwners', { data: null, errors: [{ message: 'scope missing' }] }]]);
    assert.deepEqual(await client.pagePeople(CLOUD, '42'), { owners: [], creator: null, contributors: [], errors: 1 });
    assert.deepEqual(await client.linkedPageIds(CLOUD, '42'), { ids: [], errors: 0 });
    assert.deepEqual(await client.userTeams('712020:a'), []);
  });

  test('bad ids never reach the graph', async () => {
    const { client, calls } = fakeGraph([]);
    await client.pagePeople('not a cloud', '42');
    await client.pagePeople(CLOUD, '42 OR 1=1');
    await client.linkedPageIds(CLOUD, 'x');
    await client.userTeams('bad id!');
    assert.equal(calls.length, 0);
  });

  test('linked pages: numeric page ids, no self, no duplicates; teams: display names', async () => {
    const { client, calls } = fakeGraph([
      ['confluencePageLinkedConfluencePages', { data: { linked: edges([{ pageId: '7' }, { pageId: '42' }, { pageId: '7' }, { pageId: null }]) } }],
      ['atlassianUserInTeams', { data: { teams: edges([{ id: 't1', displayName: 'Payments' }, { id: 't2', displayName: '' }]) } }],
    ]);
    assert.deepEqual(await client.linkedPageIds(CLOUD, '42'), { ids: ['7'], errors: 0 });
    assert.deepEqual(await client.userTeams('712020:a'), ['Payments']);
    assert.deepEqual(calls[1].variables, { userId: userAri('712020:a') });
  });
});

describe('getRelated (evidence dialog)', () => {
  const ctx = { context: { cloudId: CLOUD, extension: { content: { id: '42' } } } };
  const res = (score, colour, label) => ({ score, colour, label, evidence: [], suppressed: [] });

  async function deps({ graph = null, readable = ['7', '8', '9'], statuses = {} } = {}) {
    const store = memoryStore();
    await store.savePageResult({ id: '42', title: 'Runbook', spaceId: 's', ownerId: '712020:stored' }, res(30, 'red', 'Drifted: 1 reason'), { issueKeys: [], pages: [{ id: '8' }] });
    await store.savePageResult({ id: '7', title: 'Escalation', spaceId: 's' }, res(25, 'amber', 'Check: 1 reason'), { issueKeys: [], pages: [] });
    await store.savePageResult({ id: '9', title: 'Links here', spaceId: 's' }, res(0, 'green', 'No drift found'), { issueKeys: [], pages: [{ id: '42' }] });
    const writesBefore = store.writes;
    const savedBefore = store.saved.length;
    const stateBefore = store.state.size;
    return {
      store,
      graph,
      confluence: {
        async getUserStatuses(ids) {
          return new Map(ids.map((id) => [id, statuses[id] ?? 'active']));
        },
        async readablePageTitles(ids) {
          return new Map(ids.filter((id) => readable.includes(id)).map((id) => [id, `Title ${id}`]));
        },
      },
      unchanged: () => store.writes === writesBefore && store.saved.length === savedBefore && store.state.size === stateBefore,
    };
  }

  test('empty Teamwork Graph: falls back to the stored owner and our own links', async () => {
    const { client } = fakeGraph([]);
    const d = await deps({ graph: client });
    const r = await getRelated(ctx, d);
    assert.equal(r.peopleSource, 'doc-drift');
    assert.deepEqual(r.people.map((p) => [p.accountId, p.role]), [['712020:stored', 'owner']]);
    assert.equal(r.linkedSource, 'doc-drift');
    assert.deepEqual(r.linked.map((p) => p.pageId).sort(), ['8', '9']);
    assert.ok(d.unchanged(), 'nothing is stored');
  });

  test('graph people and links, with deactivated marker, teams and stored badges', async () => {
    const { client } = fakeGraph([
      ['confluencePageOwners', { data: { owners: edges([user('712020:a')]), creator: edges([]), contributors: edges([user('712020:gone')]) } }],
      ['confluencePageLinkedConfluencePages', { data: { linked: edges([{ pageId: '7' }]) } }],
      ['atlassianUserInTeams', (v) => ({ data: { teams: edges(v.userId.endsWith(':a') ? [{ displayName: 'Payments' }] : []) } })],
    ]);
    const d = await deps({ graph: client, statuses: { '712020:gone': 'inactive' } });
    const r = await getRelated(ctx, d);
    assert.equal(r.peopleSource, 'teamwork-graph');
    assert.deepEqual(r.people, [
      { accountId: '712020:a', role: 'owner', active: true, teams: ['Payments'] },
      { accountId: '712020:gone', role: 'contributor', active: false, teams: [] },
    ]);
    assert.equal(r.linkedSource, 'teamwork-graph');
    assert.deepEqual(r.linked[0], { pageId: '7', title: 'Title 7', label: 'Check: 1 reason', colour: 'amber', score: 25, fromGraph: true });
    assert.ok(d.unchanged(), 'nothing is stored');
  });

  test('leak guard: pages the viewer cannot read are left out, with no trace', async () => {
    const { client } = fakeGraph([['confluencePageLinkedConfluencePages', { data: { linked: edges([{ pageId: '7' }, { pageId: '99' }]) } }]]);
    const r = await getRelated(ctx, await deps({ graph: client, readable: ['8'] }));
    assert.deepEqual(r.linked.map((p) => p.pageId), ['8']);
    assert.doesNotMatch(JSON.stringify(r), /"99"|"7"|"9"|Escalation|Links here/);
  });

  test('a not-yet-scanned linked page shows as such', async () => {
    const { client } = fakeGraph([['confluencePageLinkedConfluencePages', { data: { linked: edges([{ pageId: '50' }]) } }]]);
    const r = await getRelated(ctx, await deps({ graph: client, readable: ['50'] }));
    assert.deepEqual(r.linked.find((p) => p.pageId === '50'), { pageId: '50', title: 'Title 50', label: 'Not scanned yet', colour: null, score: null, fromGraph: true });
  });

  test('returns account ids only, never names or emails; works without a graph client', async () => {
    const r = await getRelated(ctx, await deps({ graph: null }));
    for (const p of r.people) assert.deepEqual(Object.keys(p).sort(), ['accountId', 'active', 'role', 'teams']);
    assert.equal(r.status, 'ok');
  });

  test('outside a page -> no-page', async () => {
    assert.equal((await getRelated({ context: {} }, await deps())).status, 'no-page');
  });
});
