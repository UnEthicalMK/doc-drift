// Extracts Jira issue references and linked Confluence pages from a page body
// in Confluence storage format. Pure function: no Forge calls, no network.
//
// Recognised Jira references:
//   - Jira macro: <ac:structured-macro ac:name="jira"> with <ac:parameter ac:name="key">KEY-1</ac:parameter>
//     (this is what a pasted Jira smart link becomes when the page is saved)
//   - Any URL containing /browse/KEY-1 (in href, ri:url, or plain text)
// Bare text such as "PLAT-12" without a link is deliberately ignored.
//
// Recognised page links:
//   - <ac:link><ri:page ri:content-title="..." [ri:space-key="..."] /></ac:link>
//   - URLs to Confluence pages: /wiki/spaces/<KEY>/pages/<id> or viewpage.action?pageId=<id>

const ISSUE_KEY = '[A-Z][A-Z0-9_]+-\\d+';

const JIRA_MACRO_RE = /<ac:structured-macro\b[^>]*\bac:name="jira"[^>]*>([\s\S]*?)<\/ac:structured-macro>/g;
const MACRO_KEY_RE = /<ac:parameter\b[^>]*\bac:name="key"[^>]*>\s*([^<\s]+)\s*<\/ac:parameter>/;
const BROWSE_URL_RE = new RegExp(`/browse/(${ISSUE_KEY})(?![A-Za-z0-9_-])`, 'g');
const AC_LINK_RE = /<ac:link\b[^>]*>([\s\S]*?)<\/ac:link>|<ac:link\b[^>]*\/>/g;
const RI_PAGE_RE = /<ri:page\b([^>]*?)\/?>/;
const PAGE_URL_RE = /\/wiki\/spaces\/([^/"'<>\s]+)\/pages\/(\d+)|[?&](?:amp;)?pageId=(\d+)/g;
const KEY_ONLY_RE = new RegExp(`^${ISSUE_KEY}$`);

const decodeEntities = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');

const attr = (attrs, name) => {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? decodeEntities(m[1]) : undefined;
};

/**
 * @param {string} storage Confluence storage-format XHTML
 * @returns {{
 *   issueKeys: string[],
 *   issues: {key: string, source: 'jira-macro' | 'url'}[],
 *   pages: {title?: string, spaceKey?: string, id?: string, source: 'ac-link' | 'url'}[]
 * }}
 */
export function extractStorageLinks(storage) {
  const issues = [];
  const pages = [];
  if (typeof storage !== 'string' || storage.length === 0) {
    return { issueKeys: [], issues, pages };
  }

  const seenIssue = new Set();
  const addIssue = (key, source) => {
    const k = key.toUpperCase();
    if (!KEY_ONLY_RE.test(k) || seenIssue.has(k)) return;
    seenIssue.add(k);
    issues.push({ key: k, source });
  };

  for (const m of storage.matchAll(JIRA_MACRO_RE)) {
    const key = MACRO_KEY_RE.exec(m[1]);
    if (key) addIssue(decodeEntities(key[1]), 'jira-macro');
  }
  for (const m of storage.matchAll(BROWSE_URL_RE)) {
    addIssue(m[1], 'url');
  }

  const seenPage = new Set();
  const addPage = (page) => {
    const id = page.id ? `id:${page.id}` : `t:${page.spaceKey || ''}:${page.title}`;
    if (seenPage.has(id)) return;
    seenPage.add(id);
    pages.push(page);
  };

  for (const m of storage.matchAll(AC_LINK_RE)) {
    const inner = m[1] || '';
    const ri = RI_PAGE_RE.exec(inner);
    if (!ri) continue;
    const title = attr(ri[1], 'ri:content-title');
    if (!title) continue;
    const spaceKey = attr(ri[1], 'ri:space-key');
    addPage({ title, ...(spaceKey ? { spaceKey } : {}), source: 'ac-link' });
  }
  for (const m of storage.matchAll(PAGE_URL_RE)) {
    const id = m[2] || m[3];
    const spaceKey = m[1] ? decodeURIComponent(m[1]) : undefined;
    addPage({ id, ...(spaceKey ? { spaceKey } : {}), source: 'url' });
  }

  return { issueKeys: issues.map((i) => i.key), issues, pages };
}
