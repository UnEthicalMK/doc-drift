import Resolver from '@forge/resolver';
import { realDeps } from './deps.js';
import { scanPage } from './scan/index.js';
import { getStatus, markStillAccurate, undoStillAccurate, getIssueDrift, getRelated } from './actions.js';
import { getDashboard, scanSpaceNow, scanBatchAsUser } from './scan/auto.js';
import { getSettings } from './settings.js';
import { loadDemo, removeDemo } from './demo.js';

const resolver = new Resolver();

/** Stored result for the current page (byline dialog), or a plain status elsewhere. */
resolver.define('getStatus', (req) => getStatus(req, realDeps()));

/** Evidence dialog: who can fix this page and which linked pages may also be affected (Teamwork Graph). */
resolver.define('getRelated', (req) => getRelated(req, realDeps()));

/** Jira issue panel: drift of the Confluence pages tied to this issue. */
resolver.define('getIssueDrift', (req) => getIssueDrift(req, realDeps()));

/** "Rescan now": scans the current page as the app, falling back to the user. */
resolver.define('rescanPage', async (req) => {
  const pageId = req.context?.extension?.content?.id;
  if (!pageId) return { status: 'error', message: 'No page in context' };
  const deps = realDeps();
  const r = await scanPage(pageId, { ...deps, allowUserFallback: true });
  if (r.status !== 'scanned') return { status: r.status, httpStatus: r.httpStatus };
  const status = await getStatus(req, deps);
  return { ...status, warnings: r.warnings };
});

/** Per-evidence "Still accurate" and its undo. Page and account come from context. */
resolver.define('markStillAccurate', (req) => markStillAccurate(req, realDeps()));
resolver.define('undoStillAccurate', (req) => undoStillAccurate(req, realDeps()));

/** Space dashboard data and "Scan this space now" (space admins only). */
resolver.define('getDashboard', (req) => getDashboard(req, realDeps()));
resolver.define('scanSpaceNow', (req) => scanSpaceNow(req, realDeps()));
resolver.define('scanBatchAsUser', (req) => scanBatchAsUser(req, realDeps()));

/** Settings page, "Load demo data" and "Remove demo data" (site admins only). */
resolver.define('getSettings', (req) => getSettings(req, realDeps()));
resolver.define('loadDemo', (req) => loadDemo(req, realDeps()));
resolver.define('removeDemo', (req) => removeDemo(req, realDeps()));

export const handler = resolver.getDefinitions();
