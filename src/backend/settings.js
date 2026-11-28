// Data for the Doc Drift settings page (confluence:globalSettings).
import { DEFAULT_POINTS } from './signals/score.js';
import { getDemoState } from './demo.js';

export async function getSettings({ context }, deps) {
  const { confluence, jira, store } = deps;
  const [jiraConnected, unreadableSpaces, lastNightly, lastRun, isSiteAdmin, demo] = await Promise.all([
    jira ? jira.isConnected() : false,
    store.listUnreadableSpaces(),
    store.latestRun({ kind: 'nightly' }),
    store.latestRun(),
    context?.accountId ? confluence.isSiteAdmin().catch(() => false) : false,
    getDemoState(deps),
  ]);
  let projects = [];
  if (jiraConnected && isSiteAdmin) {
    try {
      projects = await jira.listProjects();
    } catch {
      projects = [];
    }
  }
  return {
    status: 'ok',
    jiraConnected,
    unreadableSpaces,
    lastNightly,
    lastRun,
    points: { ...DEFAULT_POINTS },
    isSiteAdmin,
    projects,
    demo: demo ? { status: demo.status, spaceKey: demo.created?.space?.key ?? null, pages: Object.values(demo.created?.pages ?? {}).map((pg) => ({ id: pg.id, title: pg.title, url: pg.url })), notes: demo.notes ?? [] } : null,
  };
}
