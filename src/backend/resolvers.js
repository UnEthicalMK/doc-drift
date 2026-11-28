import Resolver from '@forge/resolver';
import { realDeps } from './deps.js';
import { scanPage } from './scan/index.js';

const resolver = new Resolver();

const pageIdFrom = (context) => context?.extension?.content?.id;

/** Stored result for the current page (byline dialog), or a plain status elsewhere. */
resolver.define('getStatus', async ({ context }) => {
  const pageId = pageIdFrom(context);
  if (!pageId) return { status: 'not-scanned' };
  const stored = await realDeps().store.getPageResult(pageId);
  return stored ? { status: 'scanned', ...stored } : { status: 'not-scanned', pageId };
});

/** "Rescan now": scans the current page as the app, falling back to the user. */
resolver.define('rescanPage', async ({ context }) => {
  const pageId = pageIdFrom(context);
  if (!pageId) return { status: 'error', message: 'No page in context' };
  const deps = realDeps();
  const r = await scanPage(pageId, { ...deps, allowUserFallback: true });
  if (r.status !== 'scanned') return { status: r.status, httpStatus: r.httpStatus };
  const stored = await deps.store.getPageResult(pageId);
  return { status: 'scanned', warnings: r.warnings, ...stored };
});

export const handler = resolver.getDefinitions();
