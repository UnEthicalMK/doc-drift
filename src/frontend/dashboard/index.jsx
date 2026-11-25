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

  const scanNow = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await invoke('scanSpaceNow');
      if (r?.status === 'error') setError(r.message);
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
        <SectionMessage appearance="warning">
          <Text>Doc Drift cannot read this space in the background, so pages here are only scanned when someone opens them.</Text>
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
