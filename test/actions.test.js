import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { markStillAccurate, undoStillAccurate, getStatus, getIssueDrift } from '../src/backend/actions.js';
import { scanPage } from '../src/backend/scan/index.js';
import { memoryStore } from './helpers.js';

// The real red-badge test page from the dev site (trimmed).
const PAGE = {
  id: '4816897',
  title: 'Doc Drift red badge test page',
  spaceId: '98306',
  ownerId: '712020:owner',
  version: { createdAt: '2026-11-25T18:59:00.677Z' },
  body: {
    storage: {
      value:
        '<p>Tracks issue: <ac:structured-macro ac:name="jira" ac:schema-version="1"><ac:parameter ac:name="key">PLAT-33510</ac:parameter></ac:structured-macro></p>',
    },
  },
  labels: { results: [] },
};
const doneAt = (iso) => ({
  key: 'PLAT-33510',
  fields: { status: { name: 'Done', statusCategory: { key: 'done', name: 'Done' } }, statuscategorychangedate: iso },
});
const FIRST_MOVE = '2026-11-25T13:59:33.064-0500';
const FIRST_ID = 'moved:PLAT-33510:2026-11-25T18:59:33.064Z';

const confluenceFake = ({ canEdit = true } = {}) => ({
  permissionChecks: 0,
  async getPage() {
    return { inaccessible: false, page: PAGE };
  },
  async canEditPage() {
    this.permissionChecks++;
    return canEdit;
  },
  async getUserStatuses(ids) {
    return new Map(ids.map((id) => [id, 'active']));
  },
  async pageTitleExists() {
    return true;
  },
});
const jiraFake = (issue) => ({
  async fetchIssuesByKeys() {
    return { issues: [issue], fallbackChunks: 0 };
  },
  async visibleProjectKeys(keys) {
    return new Set(keys);
  },
  async incidentIssueTypeIds() {
    return ['10006'];
  },
  async getRemoteLinks() {
    return [];
  },
  async incidentsForPages() {
    return [];
  },
});

const ctx = (over = {}) => ({ extension: { content: { id: '4816897' } }, accountId: '712020:viewer', ...over });

async function scannedRed({ canEdit = true } = {}) {
  const store = memoryStore();
  const deps = { confluence: confluenceFake({ canEdit }), jira: jiraFake(doneAt(FIRST_MOVE)), store };
  const r = await scanPage('4816897', deps);
  assert.equal(r.result.label, 'Drifted: 1 reason');
  return deps;
}

describe('markStillAccurate', () => {
  test('allowed: confirms the item, page turns green, who and when are kept', async () => {
    const deps = await scannedRed();
    const r = await markStillAccurate({ context: ctx(), payload: { pageId: '4816897', evidenceId: FIRST_ID } }, deps);
    assert.equal(r.status, 'scanned');
    assert.equal(r.colour, 'green');
    assert.equal(r.label, 'No drift found');
    assert.deepEqual(r.evidence, []);
    assert.equal(r.suppressed[0].id, FIRST_ID);
    assert.equal(r.suppressed[0].confirmedBy, '712020:viewer');
    assert.equal(r.suppressed[0].confirmedAt, '2026-11-25T19:00:00.000Z');
    // the page row (what the byline reads) was updated too
    const stored = await deps.store.getPageResult('4816897');
    assert.equal(stored.label, 'No drift found');
  });

  test('account id comes from the context, never from the payload', async () => {
    const deps = await scannedRed();
    const r = await markStillAccurate(
      { context: ctx(), payload: { evidenceId: FIRST_ID, accountId: 'attacker', confirmedBy: 'attacker' } },
      deps
    );
    assert.equal(r.suppressed[0].confirmedBy, '712020:viewer');
  });

  test('denied: a user who cannot edit the page gets a clear error and nothing is written', async () => {
    const deps = await scannedRed({ canEdit: false });
    const r = await markStillAccurate({ context: ctx(), payload: { evidenceId: FIRST_ID } }, deps);
    assert.deepEqual(r, {
      status: 'error',
      code: 'not-allowed',
      message: 'Only people who can edit this page can mark evidence as still accurate.',
    });
    assert.equal(deps.store.writes, 0);
    assert.equal((await deps.store.getPageResult('4816897')).label, 'Drifted: 1 reason');
  });

  test('unknown evidence id is rejected', async () => {
    const deps = await scannedRed();
    const r = await markStillAccurate({ context: ctx(), payload: { evidenceId: 'moved:PLAT-1:2020-01-01T00:00:00.000Z' } }, deps);
    assert.equal(r.code, 'unknown-evidence');
    assert.equal(deps.store.writes, 0);
  });

  test('a payload for another page is rejected (page id comes from context)', async () => {
    const deps = await scannedRed();
    const r = await markStillAccurate({ context: ctx(), payload: { pageId: '999', evidenceId: FIRST_ID } }, deps);
    assert.equal(r.code, 'page-mismatch');
    assert.equal(deps.confluence.permissionChecks, 0);
  });

  test('no signed-in user or no page context is rejected', async () => {
    const deps = await scannedRed();
    assert.equal((await markStillAccurate({ context: ctx({ accountId: undefined }), payload: { evidenceId: FIRST_ID } }, deps)).code, 'no-user');
    assert.equal((await markStillAccurate({ context: { accountId: 'x' }, payload: { evidenceId: FIRST_ID } }, deps)).code, 'no-page');
    assert.equal((await markStillAccurate({ context: ctx(), payload: {} }, deps)).code, 'no-evidence');
  });
});

describe('undoStillAccurate', () => {
  test('undo brings the page back to red', async () => {
    const deps = await scannedRed();
    await markStillAccurate({ context: ctx(), payload: { evidenceId: FIRST_ID } }, deps);
    const r = await undoStillAccurate({ context: ctx(), payload: { evidenceId: FIRST_ID } }, deps);
    assert.equal(r.colour, 'red');
    assert.equal(r.label, 'Drifted: 1 reason');
    assert.deepEqual(r.suppressed, []);
    assert.equal((await deps.store.getPageResult('4816897')).label, 'Drifted: 1 reason');
  });

  test('undo needs edit permission too', async () => {
    const deps = await scannedRed({ canEdit: false });
    const r = await undoStillAccurate({ context: ctx(), payload: { evidenceId: FIRST_ID } }, deps);
    assert.equal(r.code, 'not-allowed');
  });
});

describe('confirmation survives rescans but not new events', () => {
  test('a rescan keeps the page green while the evidence is the same', async () => {
    const deps = await scannedRed();
    await markStillAccurate({ context: ctx(), payload: { evidenceId: FIRST_ID } }, deps);
    const again = await scanPage('4816897', deps);
    assert.equal(again.result.colour, 'green');
    assert.equal((await deps.store.getPageResult('4816897')).suppressed.length, 1);
  });

  test('if the issue moves again later, a new evidence id appears and the page drifts again', async () => {
    const deps = await scannedRed();
    await markStillAccurate({ context: ctx(), payload: { evidenceId: FIRST_ID } }, deps);
    // Reopened and closed again a day later: new statuscategorychangedate.
    deps.jira = jiraFake(doneAt('2026-11-26T09:00:00.000-0500'));
    const r = await scanPage('4816897', deps);
    assert.equal(r.result.colour, 'red');
    assert.deepEqual(
      r.result.evidence.map((e) => e.id),
      ['moved:PLAT-33510:2026-11-26T14:00:00.000Z']
    );
    // the old confirmation no longer matches anything visible
    assert.deepEqual((await deps.store.getPageResult('4816897')).suppressed, []);
  });
});

describe('getStatus', () => {
  test('includes canEdit for the viewer', async () => {
    const deps = await scannedRed({ canEdit: false });
    const r = await getStatus({ context: ctx() }, deps);
    assert.equal(r.status, 'scanned');
    assert.equal(r.canEdit, false);
  });

  test('a failing permission check shows as not allowed, not as a crash', async () => {
    const deps = await scannedRed();
    deps.confluence.canEditPage = async () => {
      throw new Error('network');
    };
    assert.equal((await getStatus({ context: ctx() }, deps)).canEdit, false);
  });
});

describe('getIssueDrift (Jira issue panel)', () => {
  const linkFor = (id) => ({ application: { type: 'com.atlassian.confluence' }, globalId: `appId=a11ce001-0000&pageId=${id}` });
  const depsFor = async ({ readable = ['1', '2', '3'], remote = [] } = {}) => {
    const store = memoryStore();
    await store.savePageResult({ id: '1', title: 'Runbook', spaceId: 's' }, { score: 30, colour: 'red', label: 'Drifted: 1 reason', evidence: [], suppressed: [] }, { issueKeys: ['DDD-1'], pages: [] });
    await store.savePageResult({ id: '2', title: 'Secret', spaceId: 's' }, { score: 25, colour: 'amber', label: 'Check: 1 reason', evidence: [], suppressed: [] }, { issueKeys: ['DDD-1'], pages: [] });
    return {
      store,
      jira: { async getRemoteLinks() { return remote; } },
      confluence: { async readablePageIds(ids) { return new Set(ids.filter((id) => readable.includes(id))); } },
    };
  };
  const ctxFor = (key) => ({ context: { extension: { issue: { key } } } });

  test('lists mentioning pages the viewer can read, worst first, with remote-linked pages too', async () => {
    const deps = await depsFor({ remote: [linkFor(3)] });
    const r = await getIssueDrift(ctxFor('ddd-1'), deps);
    assert.equal(r.issueKey, 'DDD-1');
    assert.deepEqual(r.pages.map((p) => [p.pageId, p.score]), [['1', 30], ['2', 25], ['3', null]]);
    assert.equal(r.pages[2].label, 'Not scanned yet');
  });

  test('hides pages the viewer cannot read and does not reveal they exist', async () => {
    const deps = await depsFor({ readable: ['1'] });
    const r = await getIssueDrift(ctxFor('DDD-1'), deps);
    assert.deepEqual(r.pages.map((p) => p.pageId), ['1']);
    assert.deepEqual(Object.keys(r).sort(), ['issueKey', 'pages', 'status']);
  });

  test('no issue in context or a bad key -> nothing', async () => {
    const deps = await depsFor();
    assert.equal((await getIssueDrift({ context: {} }, deps)).status, 'no-issue');
    assert.equal((await getIssueDrift(ctxFor('x"); DROP'), deps)).status, 'no-issue');
  });

  test('a failing remote-link lookup still shows stored mentions', async () => {
    const deps = await depsFor();
    deps.jira.getRemoteLinks = async () => { throw new Error('403'); };
    assert.equal((await getIssueDrift(ctxFor('DDD-1'), deps)).pages.length, 2);
  });
});
