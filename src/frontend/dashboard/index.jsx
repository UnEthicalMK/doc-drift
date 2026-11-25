import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text,
  Heading,
  Button,
  Stack,
  Inline,
  Lozenge,
  SectionMessage,
  Spinner,
  DynamicTable,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { formatInstant } from '../format.js';

const APPEARANCE = { green: 'success', amber: 'moved', red: 'removed' };

const App = () => {
  const context = useProductContext();
  const fmt = { locale: context?.locale, timeZone: context?.timezone };
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = () =>
    invoke('getDashboard')
      .then(setData)
      .catch((e) => setError(String(e?.message ?? e)));

  useEffect(() => {
    load();
  }, []);

  const wait = (s) => new Promise((resolve) => setTimeout(resolve, Math.min(30, s) * 1000));

  // Scans the space as the signed-in admin, one short resolver call at a time.
  const scanAsUser = async (total) => {
    let runId = null;
    let cursor = null;
    const started = Date.now();
    setNotice(`Scanning as you: 0 of ${total} pages...`);
    for (let step = 0; step < 500; step++) {
      const r = await invoke('scanBatchAsUser', { runId, cursor });
      if (r?.status === 'error') {
        setError(r.message);
        return;
      }
      runId = r.runId;
      cursor = r.cursor;
      setNotice(`Scanning as you: ${r.processed} of ${r.total} pages${r.retryAfter ? ` (pausing ${Math.min(30, r.retryAfter)} s for Atlassian rate limits)` : '...'}`);
      if (r.retryAfter) await wait(r.retryAfter);
      if (r.done) {
        setNotice(`Scanned ${r.total} of ${r.total} pages in ${Math.round((Date.now() - started) / 1000)} s.`);
        return;
      }
    }
  };

  const scanNow = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await invoke('scanSpaceNow');
      if (r?.status === 'error') setError(r.message);
      else if (r?.mode === 'user') await scanAsUser(r.total);
      else setNotice(`Queued ${r.queued} pages for scanning${r.capped ? ' (capped)' : ''}. Refresh in a minute to see results.`);
      await load();
    } catch (e) {
      setError(String(e?.message ?? e));
    }
    setBusy(false);
  };

  if (!data && !error) return <Spinner label="Loading Doc Drift dashboard" />;
  const run = data?.lastRun;
  const rows = (data?.pages ?? []).map((p) => ({
    key: p.pageId,
    cells: [
      { key: 'title', content: p.title ?? p.pageId },
      { key: 'badge', content: <Lozenge appearance={APPEARANCE[p.colour] ?? 'default'}>{p.label}</Lozenge> },
      { key: 'score', content: String(p.score) },
      { key: 'blast', content: String(p.blastRadius) },
    ],
  }));

  return (
    <Stack space="space.200">
      <Heading size="medium">Doc Drift</Heading>
      {error && (
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
      )}
      {notice && (
        <SectionMessage appearance="information">
          <Text>{notice}</Text>
        </SectionMessage>
      )}
      {data?.unreadable && (
        <SectionMessage appearance="warning" title="Doc Drift can't read this space in the background">
          <Text>
            Pages here are only checked when someone clicks Rescan now, or when a space admin uses Scan this space now. To let Doc Drift
            check them automatically, a space admin can:
          </Text>
          <Text>1. Open Space settings, then Users (under Space access).</Text>
          <Text>2. Click Add people and agents and search for Doc Drift.</Text>
          <Text>3. Choose the role Viewer (can view and comment on content), then click Add and Save.</Text>
        </SectionMessage>
      )}
      {run && (
        <Text>
          Last scan ({run.kind}): started {formatInstant(run.startedAt, { ...fmt, withTime: true })}
          {run.endedAt ? `, last batch ${formatInstant(run.endedAt, { ...fmt, withTime: true })}` : ''}. Queued {run.queued}, scanned {run.scanned},
          skipped {run.skipped}, unreadable {run.unreadable}, failed {run.failed}.
        </Text>
      )}
      <Inline space="space.100" alignBlock="center">
        <Button onClick={scanNow} isDisabled={!data?.canAdmin || busy}>
          {busy ? 'Queuing...' : 'Scan this space now'}
        </Button>
        {!data?.canAdmin && <Text>Only space admins can start a space scan.</Text>}
      </Inline>
      {rows.length ? (
        <DynamicTable
          head={{ cells: [{ key: 'title', content: 'Page' }, { key: 'badge', content: 'Status' }, { key: 'score', content: 'Score' }, { key: 'blast', content: 'Linked from' }] }}
          rows={rows}
        />
      ) : (
        <Text>No scanned pages in this space yet.</Text>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
