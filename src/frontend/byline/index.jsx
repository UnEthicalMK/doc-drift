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
  User,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { evidenceText, formatInstant } from '../format.js';

const APPEARANCE = { green: 'success', amber: 'moved', red: 'removed' };

const App = () => {
  const context = useProductContext();
  const fmt = { locale: context?.locale, timeZone: context?.timezone };
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    invoke('getStatus')
      .then(setData)
      .catch((e) => setError(String(e?.message ?? e)));
  }, []);

  const call = async (name, payload, key) => {
    setBusy(key);
    setError(null);
    try {
      const r = await invoke(name, payload);
      if (r?.status === 'error') setError(r.message);
      else setData(r);
    } catch (e) {
      setError(String(e?.message ?? e));
    }
    setBusy(null);
  };

  if (!data && !error) return <Spinner label="Loading Doc Drift" />;
  const canEdit = Boolean(data?.canEdit);

  return (
    <Stack space="space.150">
      <Heading size="small">Doc Drift</Heading>
      {error && (
        <SectionMessage appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
      )}
      {data?.status === 'scanned' && (
        <>
          <Lozenge appearance={APPEARANCE[data.colour] ?? 'default'}>{data.label}</Lozenge>
          {data.evidence?.length ? null : <Text>No drift found for this page.</Text>}
          {(data.evidence ?? []).map((e) => (
            <Stack key={e.id} space="space.050">
              <Text>
                {evidenceText(e, fmt)} ({e.points} pts)
              </Text>
              <Inline>
                <Button
                  appearance="subtle"
                  isDisabled={!canEdit || busy !== null}
                  onClick={() => call('markStillAccurate', { pageId: data.pageId, evidenceId: e.id }, e.id)}
                >
                  {busy === e.id ? 'Saving...' : 'Still accurate'}
                </Button>
              </Inline>
            </Stack>
          ))}
          {(data.suppressed ?? []).map((e) => (
            <Stack key={e.id} space="space.050">
              <Text>{evidenceText(e, fmt)}</Text>
              <Inline space="space.050" alignBlock="center">
                <Text>Marked still accurate by</Text>
                {e.confirmedBy ? <User accountId={e.confirmedBy} /> : <Text>someone</Text>}
                <Text>on {formatInstant(e.confirmedAt, { ...fmt, withTime: true })}</Text>
                <Button
                  appearance="subtle"
                  isDisabled={!canEdit || busy !== null}
                  onClick={() => call('undoStillAccurate', { pageId: data.pageId, evidenceId: e.id }, `undo:${e.id}`)}
                >
                  {busy === `undo:${e.id}` ? 'Undoing...' : 'Undo'}
                </Button>
              </Inline>
            </Stack>
          ))}
          {!canEdit && (data.evidence?.length || data.suppressed?.length) ? (
            <Text>Only people who can edit this page can mark evidence as still accurate.</Text>
          ) : null}
          <Text>Last scanned: {formatInstant(data.scannedAt, { ...fmt, withTime: true })}</Text>
        </>
      )}
      {data?.status === 'not-scanned' && <Text>This page has not been scanned yet.</Text>}
      {data?.status === 'inaccessible' && (
        <SectionMessage appearance="warning">
          <Text>Doc Drift cannot read this page (HTTP {data.httpStatus}).</Text>
        </SectionMessage>
      )}
      {data?.warnings?.length ? <Text>Notes: {data.warnings.join(', ')}</Text> : null}
      <Button onClick={() => call('rescanPage', undefined, 'rescan')} isDisabled={busy !== null}>
        {busy === 'rescan' ? 'Scanning...' : 'Rescan now'}
      </Button>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
