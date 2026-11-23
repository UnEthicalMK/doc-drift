// Forge function entry points (see manifest.yml). All handlers are
// placeholders for now.
export { handler } from './backend/resolvers';

// confluence:contentBylineItem dynamicProperties
export const bylineProps = async () => ({ title: 'Doc Drift: not scanned' });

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
