import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildKeyJql,
  normaliseKeys,
  collectIssues,
  pageIdFromGlobalId,
  remoteLinkTargetsPage,
  buildPageSnapshot,
} from '../src/backend/scan/snapshot.js';
import { extractStorageLinks } from '../src/backend/parsers/storageLinks.js';
import { scorePage } from '../src/backend/signals/score.js';

// ---- Fixtures shaped like the real responses captured during the spikes ----

// Confluence v2 GET /wiki/api/v2/pages/3801089?body-format=storage (trimmed)
const PAGE = {
  id: '3801089',
  title: 'Drift spike test page',
  ownerId: '712020:1ea755f3-437c-480f-87ba-199563aacca7',
  version: { number: 1, createdAt: '2026-11-23T09:12:40.000Z' },
  body: {
    storage: {
      value:
        '<p local-id="26240cfb3fe1">Spike test for Doc Drift. Linked issue: <ac:structured-macro ac:name="jira" ac:schema-version="1" ac:local-id="5bac948eef14" ac:macro-id="05e3685b-c253-4b8b-b2f7-565af313e661"><ac:parameter ac:name="key">PLAT-33508</ac:parameter><ac:parameter ac:name="serverId">4d0a0308-272f-3958-bb45-a8fe4b863cbc</ac:parameter><ac:parameter ac:name="server">System Jira</ac:parameter></ac:structured-macro> </p><p local-id="08d858f42bd4">Related page: <ac:link ac:local-id="2b404954f4a5" ac:card-appearance="inline"><ri:page ri:content-title="Role-specific onboarding request" ri:version-at-save="2" /><ac:link-body>Role-specific onboarding request</ac:link-body></ac:link> </p>',
    },
  },
  labels: { results: [{ id: '1', name: 'runbook', prefix: 'global' }] },
};

// Jira GET /rest/api/3/search/jql?...&fields=status,statuscategorychangedate (trimmed)
const statusField = (name, catKey, catName) => ({
  self: 'https://api.atlassian.com/ex/jira/x/rest/api/3/status/1',
  name,
  id: '10001',
  statusCategory: { self: 'https://api.atlassian.com/ex/jira/x/rest/api/3/statuscategory/3', id: 3, key: catKey, colorName: 'green', name: catName },
});
const SEARCH = {
  issues: [
    {
      id: '10508',
      key: 'PLAT-33508',
      fields: { status: statusField('Done', 'done', 'Done'), statuscategorychangedate: '2026-11-24T10:15:00.000-0500' },
    },
  ],
  isLast: true,
};

// Jira GET /rest/api/3/issue/{key}/remotelink, exactly as returned on the dev site
const REMOTE_LINK_MENTIONED = {
  id: 10102,
  self: 'https://api.atlassian.com/ex/jira/6bd75487-e218-4180-89a0-6586332e9b39/rest/api/3/issue/PLAT-33508/remotelink/10102',
  globalId: 'appId=8b97f84e-ee85-3c62-a18b-08d4edb6d514&pageId=3801089',
  application: { type: 'com.atlassian.confluence', name: 'Confluence' },
  relationship: 'mentioned in',
  object: { url: 'https://one-atlas-wmgm.atlassian.net/wiki/pages/viewpage.action?pageId=3801089', title: 'Page', icon: {}, status: { icon: {} } },
};
const REMOTE_LINK_WIKI_PAGE = {
  id: 10103,
  globalId: 'appId=8b97f84e-ee85-3c62-a18b-08d4edb6d514&pageId=3801089',
  application: { type: 'com.atlassian.confluence', name: 'System Confluence' },
  relationship: 'Wiki Page',
  object: { url: 'https://one-atlas-wmgm.atlassian.net/wiki/pages/viewpage.action?pageId=3801089', title: 'Wiki Page', icon: {}, status: { icon: {} } },
};

// ---------------------------------------------------------------------------

describe('buildKeyJql', () => {
  test('builds one bounded query for a few keys', () => {
    assert.deepEqual(buildKeyJql(['PLAT-1', 'BN-3']), ['key in (PLAT-1, BN-3) ORDER BY key']);
  });

  test('chunks long key lists (default 50 per query)', () => {
    const keys = Array.from({ length: 120 }, (_, i) => `PLAT-${i + 1}`);
    const jql = buildKeyJql(keys);
    assert.equal(jql.length, 3);
    assert.equal(jql[0].match(/PLAT-/g).length, 50);
    assert.equal(jql[2].match(/PLAT-/g).length, 20);
    assert.ok(jql.every((q) => q.startsWith('key in (') && q.endsWith(') ORDER BY key')));
  });

  test('custom chunk size', () => {
    assert.deepEqual(buildKeyJql(['A1-1', 'A1-2', 'A1-3'], { chunkSize: 2 }), [
      'key in (A1-1, A1-2) ORDER BY key',
      'key in (A1-3) ORDER BY key',
    ]);
  });

  test('never emits an unbounded query: no keys means no queries', () => {
    assert.deepEqual(buildKeyJql([]), []);
    assert.deepEqual(buildKeyJql(undefined), []);
    assert.deepEqual(buildKeyJql(['not a key', '', null]), []);
  });

  test('drops invalid keys so nothing can be injected into JQL', () => {
    assert.deepEqual(buildKeyJql(['PLAT-1) OR project is not EMPTY OR key in (X-1', 'PLAT-2']), [
      'key in (PLAT-2) ORDER BY key',
    ]);
  });

  test('rejects a bad chunk size', () => {
    assert.throws(() => buildKeyJql(['PLAT-1'], { chunkSize: 0 }), RangeError);
  });
});

describe('normaliseKeys', () => {
  test('upper-cases, de-duplicates and keeps order', () => {
    assert.deepEqual(normaliseKeys(['plat-2', 'PLAT-1', 'PLAT-2', ' bn-3 ']), ['PLAT-2', 'PLAT-1', 'BN-3']);
  });
});

describe('collectIssues', () => {
  test('accepts one response, chunked responses or a plain array', () => {
    assert.equal(collectIssues(SEARCH).length, 1);
    assert.equal(collectIssues([SEARCH, { issues: [{ key: 'BN-3', fields: {} }] }]).length, 2);
    assert.equal(collectIssues([{ key: 'BN-3', fields: {} }]).length, 1);
    assert.deepEqual(collectIssues(undefined), []);
  });
});

describe('remote links', () => {
  test('reads the page id from a real globalId', () => {
    assert.equal(pageIdFromGlobalId(REMOTE_LINK_MENTIONED.globalId), '3801089');
    assert.equal(pageIdFromGlobalId('appId=x'), null);
    assert.equal(pageIdFromGlobalId(undefined), null);
  });

  test('matches both real relationship types', () => {
    assert.equal(remoteLinkTargetsPage(REMOTE_LINK_MENTIONED, '3801089'), true);
    assert.equal(remoteLinkTargetsPage(REMOTE_LINK_WIKI_PAGE, 3801089), true);
  });

  test('does not match another page id that shares a prefix', () => {
    assert.equal(remoteLinkTargetsPage(REMOTE_LINK_MENTIONED, '380108'), false);
    assert.equal(remoteLinkTargetsPage({ ...REMOTE_LINK_MENTIONED, globalId: 'appId=a&pageId=38010890' }, '3801089'), false);
  });

  test('ignores other relationships and non-Confluence links', () => {
    assert.equal(remoteLinkTargetsPage({ ...REMOTE_LINK_MENTIONED, relationship: 'relates to' }, '3801089'), false);
    assert.equal(remoteLinkTargetsPage({ globalId: 'system=https://example.com', relationship: 'mentioned in' }, '3801089'), false);
  });
});

describe('buildPageSnapshot', () => {
  const links = extractStorageLinks(PAGE.body.storage.value);

  test('maps the page record and found issues', () => {
    const s = buildPageSnapshot({ page: PAGE, links, jiraResults: SEARCH });
    assert.equal(s.pageId, '3801089');
    assert.equal(s.lastEditedAt, '2026-11-23T09:12:40.000Z');
    assert.equal(s.ownerAccountId, PAGE.ownerId);
    assert.deepEqual(s.labels, ['runbook']);
    assert.deepEqual(s.mentionedIssues, [
      {
        key: 'PLAT-33508',
        statusCategory: { key: 'done', name: 'Done' },
        statusCategoryChangedAt: '2026-11-24T10:15:00.000-0500',
        exists: true,
      },
    ]);
  });

  test('a mentioned key missing from the Jira results counts as not existing', () => {
    const s = buildPageSnapshot({
      page: PAGE,
      links: { issueKeys: ['PLAT-33508', 'PLAT-9'] },
      jiraResults: SEARCH,
    });
    assert.deepEqual(
      s.mentionedIssues.map((i) => [i.key, i.exists]),
      [
        ['PLAT-33508', true],
        ['PLAT-9', false],
      ]
    );
  });

  test('keeps incidents whose remote links point at this page, with their created date', () => {
    const s = buildPageSnapshot({
      page: PAGE,
      links,
      jiraResults: SEARCH,
      incidents: [
        { key: 'INC-42', fields: { created: '2026-11-25T08:00:00.000+0000' }, remoteLinks: [REMOTE_LINK_MENTIONED] },
        { key: 'INC-43', fields: { created: '2026-11-25T09:00:00.000+0000' }, remoteLinks: [REMOTE_LINK_WIKI_PAGE] },
        { key: 'INC-44', fields: { created: '2026-11-25T09:00:00.000+0000' }, remoteLinks: [{ ...REMOTE_LINK_MENTIONED, globalId: 'appId=a&pageId=999' }] },
        { key: 'INC-42', fields: { created: '2026-11-25T08:00:00.000+0000' }, remoteLinks: [REMOTE_LINK_MENTIONED] },
      ],
    });
    assert.deepEqual(s.incidentLinks, [
      { key: 'INC-42', createdAt: '2026-11-25T08:00:00.000+0000' },
      { key: 'INC-43', createdAt: '2026-11-25T09:00:00.000+0000' },
    ]);
  });

  test('owner status: booleans pass through, anything else is unknown (null)', () => {
    assert.equal(buildPageSnapshot({ page: PAGE, owner: { active: false } }).ownerActive, false);
    assert.equal(buildPageSnapshot({ page: PAGE, owner: { inSpaceTeam: false } }).ownerInSpaceTeam, false);
    const unknown = buildPageSnapshot({ page: PAGE, owner: { active: 'yes' } });
    assert.equal(unknown.ownerActive, null);
    assert.equal(unknown.ownerInSpaceTeam, null);
  });

  test('passes through inbound links, missing page refs and confirmations', () => {
    const s = buildPageSnapshot({ page: PAGE, inboundLinkCount: 14, missingPageRefs: [123], confirmations: ['incident:INC-1'] });
    assert.equal(s.inboundLinkCount, 14);
    assert.deepEqual(s.brokenRefs, [{ kind: 'page', id: '123' }]);
    assert.deepEqual(s.confirmations, ['incident:INC-1']);
  });

  test('labels as plain strings or arrays of objects', () => {
    assert.deepEqual(buildPageSnapshot({ page: { ...PAGE, labels: ['drift-ignore'] } }).labels, ['drift-ignore']);
    assert.deepEqual(buildPageSnapshot({ page: { ...PAGE, labels: [{ name: 'a' }, { name: 'b' }] } }).labels, ['a', 'b']);
  });

  test('empty input gives a safe, empty snapshot', () => {
    const s = buildPageSnapshot();
    assert.equal(s.pageId, null);
    assert.deepEqual(s.mentionedIssues, []);
    assert.deepEqual(s.incidentLinks, []);
    assert.equal(s.inboundLinkCount, 0);
  });
});

describe('end to end: storage -> links -> snapshot -> score', () => {
  test('a page whose issue moved to Done after the edit, cited by an incident, scores red', () => {
    const links = extractStorageLinks(PAGE.body.storage.value);
    const snapshot = buildPageSnapshot({
      page: PAGE,
      links,
      jiraResults: SEARCH,
      incidents: [{ key: 'INC-42', fields: { created: '2026-11-25T08:00:00.000+0000' }, remoteLinks: [REMOTE_LINK_MENTIONED] }],
      inboundLinkCount: 3,
    });
    const r = scorePage(snapshot);
    assert.equal(r.score, 55); // 30 (Done) + 25 (incident)
    assert.equal(r.colour, 'red');
    assert.equal(r.blastRadius, 3);
    assert.deepEqual(
      r.evidence.map((e) => e.id),
      ['moved:PLAT-33508:2026-11-24T15:15:00.000Z', 'incident:INC-42']
    );
  });

  test('the same page before anything changed is green', () => {
    const links = extractStorageLinks(PAGE.body.storage.value);
    const early = {
      issues: [{ key: 'PLAT-33508', fields: { status: statusField('To Do', 'new', 'To Do'), statuscategorychangedate: '2025-04-17T21:27:05.018-0400' } }],
    };
    const r = scorePage(buildPageSnapshot({ page: PAGE, links, jiraResults: early }));
    assert.equal(r.colour, 'green');
  });
});
