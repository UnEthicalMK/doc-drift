// Forge function entry points (see manifest.yml).
import { realDeps } from './backend/deps.js';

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

// scheduledTrigger (daily)
export const nightlyScan = async () => {
  console.log('doc-drift nightly scan: not implemented');
};

// product event triggers
export const onConfluencePage = async (event) => {
  console.log(`doc-drift confluence event: ${event?.eventType}`);
};
export const onJiraIssue = async (event) => {
  console.log(`doc-drift jira event: ${event?.eventType}`);
};

// async queue consumer for page scans
export { scanConsumer } from './backend/scan/consumer';
