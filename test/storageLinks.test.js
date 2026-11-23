import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractStorageLinks } from '../src/backend/parsers/storageLinks.js';

// Real storage body captured from a Confluence Cloud page during the spike
// (a pasted Jira smart link plus an inline link to another page).
const SPIKE_PAGE =
  '<p local-id="26240cfb3fe1">Spike test for Doc Drift. Linked issue: <ac:structured-macro ac:name="jira" ac:schema-version="1" ac:local-id="5bac948eef14" ac:macro-id="05e3685b-c253-4b8b-b2f7-565af313e661"><ac:parameter ac:name="key">PLAT-33508</ac:parameter><ac:parameter ac:name="serverId">4d0a0308-272f-3958-bb45-a8fe4b863cbc</ac:parameter><ac:parameter ac:name="server">System Jira</ac:parameter></ac:structured-macro> </p><p local-id="08d858f42bd4">Related page: <ac:link ac:local-id="2b404954f4a5" ac:card-appearance="inline"><ri:page ri:content-title="Role-specific onboarding request" ri:version-at-save="2" /><ac:link-body>Role-specific onboarding request</ac:link-body></ac:link> </p>';

test('extracts the issue key from a Jira macro (real spike fixture)', () => {
  const r = extractStorageLinks(SPIKE_PAGE);
  assert.deepEqual(r.issueKeys, ['PLAT-33508']);
  assert.deepEqual(r.issues, [{ key: 'PLAT-33508', source: 'jira-macro' }]);
});

test('extracts the linked page title from ac:link (real spike fixture)', () => {
  const r = extractStorageLinks(SPIKE_PAGE);
  assert.deepEqual(r.pages, [{ title: 'Role-specific onboarding request', source: 'ac-link' }]);
});

test('extracts /browse/ keys from hrefs, ri:url and plain text', () => {
  const storage =
    '<p><a href="https://one-atlas-wmgm.atlassian.net/browse/PLAT-33509">ticket</a></p>' +
    '<p><ac:link><ri:url ri:value="https://example.atlassian.net/browse/ABC-7" /></ac:link></p>' +
    '<p>See https://example.atlassian.net/browse/OPS_2-42 for details.</p>';
  const r = extractStorageLinks(storage);
  assert.deepEqual(r.issueKeys, ['PLAT-33509', 'ABC-7', 'OPS_2-42']);
  assert.ok(r.issues.every((i) => i.source === 'url'));
});

test('ignores bare issue keys that are not links', () => {
  const r = extractStorageLinks('<p>We fixed PLAT-12 and ABC-1 last sprint.</p>');
  assert.deepEqual(r.issueKeys, []);
});

test('de-duplicates an issue referenced by macro and URL; macro wins', () => {
  const storage =
    SPIKE_PAGE + '<p><a href="https://one-atlas-wmgm.atlassian.net/browse/PLAT-33508">again</a></p>';
  const r = extractStorageLinks(storage);
  assert.deepEqual(r.issues, [{ key: 'PLAT-33508', source: 'jira-macro' }]);
});

test('does not treat a longer key as a match (PLAT-1 vs PLAT-12x)', () => {
  const r = extractStorageLinks('<a href="https://x.atlassian.net/browse/PLAT-12abc">x</a>');
  assert.deepEqual(r.issueKeys, []);
});

test('ignores Jira macros without a key (e.g. JQL table macros)', () => {
  const storage =
    '<ac:structured-macro ac:name="jira"><ac:parameter ac:name="jqlQuery">project = PLAT</ac:parameter></ac:structured-macro>';
  assert.deepEqual(extractStorageLinks(storage).issueKeys, []);
});

test('reads space key and decodes entities in page titles', () => {
  const storage =
    '<ac:link><ri:page ri:space-key="EO" ri:content-title="R&amp;D &quot;plan&quot;" /></ac:link>';
  assert.deepEqual(extractStorageLinks(storage).pages, [
    { title: 'R&D "plan"', spaceKey: 'EO', source: 'ac-link' },
  ]);
});

test('extracts page ids from Confluence page URLs', () => {
  const storage =
    '<a href="https://x.atlassian.net/wiki/spaces/EO/pages/491537/Role-specific+onboarding+request">a</a>' +
    '<a href="https://x.atlassian.net/wiki/pages/viewpage.action?pageId=3801089">b</a>' +
    '<a href="https://x.atlassian.net/wiki/pages/viewpage.action?spaceKey=EO&amp;pageId=3801089">dup</a>';
  assert.deepEqual(extractStorageLinks(storage).pages, [
    { id: '491537', spaceKey: 'EO', source: 'url' },
    { id: '3801089', source: 'url' },
  ]);
});

test('ignores ac:link elements that are not page links (users, attachments)', () => {
  const storage =
    '<ac:link><ri:user ri:account-id="712020:abc" /></ac:link><ac:link><ri:attachment ri:filename="a.png" /></ac:link>';
  assert.deepEqual(extractStorageLinks(storage).pages, []);
});

test('handles empty and non-string input', () => {
  for (const input of ['', null, undefined, 42]) {
    assert.deepEqual(extractStorageLinks(input), { issueKeys: [], issues: [], pages: [] });
  }
});
