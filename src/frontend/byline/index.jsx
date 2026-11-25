import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Text, Heading, Button, Stack, Lozenge, SectionMessage, Spinner } from '@forge/react';
import { invoke } from '@forge/bridge';

const APPEARANCE = { green: 'success', amber: 'moved', red: 'removed' };

const Evidence = ({ items }) => (
  <Stack space="space.100">
    {items.map((e) => (
      <Text key={e.id}>
        {e.message} ({e.points} pts)
      </Text>
    ))}
  </Stack>
);

const App = () => {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    invoke('getStatus')
      .then(setData)
      .catch((e) => setError(String(e?.message ?? e)));
  }, []);

  const rescan = async () => {
    setBusy(true);
    setError(null);
    try {
      setData(await invoke('rescanPage'));
    } catch (e) {
      setError(String(e?.message ?? e));
    }
    setBusy(false);
  };

  if (!data && !error) return <Spinner label="Loading Doc Drift" />;

  return (
    <Stack space="space.150">
      <Heading size="small">Doc Drift</Heading>
      {error && <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>}
      {data?.status === 'scanned' && (
        <>
          <Lozenge appearance={APPEARANCE[data.colour] ?? 'default'}>{data.label}</Lozenge>
          {data.evidence?.length ? <Evidence items={data.evidence} /> : <Text>No drift found for this page.</Text>}
          <Text>Last scanned: {data.scannedAt}</Text>
        </>
      )}
      {data?.status === 'not-scanned' && <Text>This page has not been scanned yet.</Text>}
      {data?.status === 'inaccessible' && (
        <SectionMessage appearance="warning">
          <Text>Doc Drift cannot read this page (HTTP {data.httpStatus}).</Text>
        </SectionMessage>
      )}
      {data?.warnings?.length ? <Text>Notes: {data.warnings.join(', ')}</Text> : null}
      <Button onClick={rescan} isDisabled={busy}>
        {busy ? 'Scanning...' : 'Rescan now'}
      </Button>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
