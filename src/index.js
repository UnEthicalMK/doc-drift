// Forge function entry points (see manifest.yml).
import { realDeps } from './backend/deps.js';
import { handleScanEvent, nightlyRun, onPageEvent, onIssueEvent } from './backend/scan/auto.js';

export { handler } from './backend/resolvers';

// confluence:contentBylineItem dynamicProperties: label from the stored result.
export const bylineProps = async (payload) => {
  const pageId = payload?.extension?.content?.id;
  if (!pageId) return { title: 'Doc Drift' };
  try {
    const stored = await realDeps().store.getPageResult(pageId);
    if (!stored) return { title: 'Doc Drift: not scanned' };
    return { title: stored.label, tooltip: `Doc Drift score ${stored.score}` };
  } catch (e) {
    console.log(`doc-drift bylineProps error: ${e?.message ?? e}`);
    return { title: 'Doc Drift' };
  }
};

// Forge SQL schema migrations on install and on major upgrades. The store also
// applies them lazily before its first query, so minor deploys are covered.
export const runMigrations = async () => {
  const applied = await realDeps().store.ensureSchema();
  console.log(`doc-drift migrations applied: ${JSON.stringify(applied)}`);
};

// scheduledTrigger (daily): bounded selection, then the scan queue does the work.
export const nightlyScan = async () => {
  await nightlyRun(realDeps());
};

// Product event triggers -> scan queue.
export const onConfluencePage = async (event) => {
  await onPageEvent(event, realDeps());
};
export const onJiraIssue = async (event) => {
  await onIssueEvent(event, realDeps());
};

// Async queue consumer (plain function, reads event.body). Budget well under
// the function timeout (manifest timeoutSeconds: 120); leftovers are re-queued.
export const scanConsumer = async (event) => {
  await handleScanEvent(event, realDeps(), { budgetMs: 90_000 });
};
