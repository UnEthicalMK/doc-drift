import React, { useEffect, useState } from 'react';
import ForgeReconciler, { DynamicTable, Link, Lozenge, SectionMessage, Spinner, Stack, Text } from '@forge/react';
import { invoke } from '@forge/bridge';

const APPEARANCE = { green: 'success', amber: 'moved', red: 'removed' };

const App = () => {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    invoke('getIssueDrift')
      .then(setData)
      .catch(() => setError('Doc Drift could not load the pages for this issue.'));
  }, []);

  if (error) return <SectionMessage appearance="error">{error}</SectionMessage>;
  if (!data) return <Spinner label="Loading" />;
  if (!data.pages?.length) {
    return <Text>No Confluence pages you can see mention this issue yet. Doc Drift lists them here once a page links to it.</Text>;
  }
  return (
    <Stack space="space.100">
      <Text>Confluence pages that mention {data.issueKey}, and whether they have drifted:</Text>
      <DynamicTable
        head={{ cells: [{ key: 'page', content: 'Page' }, { key: 'status', content: 'Status' }, { key: 'score', content: 'Score' }] }}
        rows={data.pages.map((p) => ({
          key: p.pageId,
          cells: [
            { key: 'page', content: <Link href={`/wiki/pages/viewpage.action?pageId=${p.pageId}`}>{p.title ?? `Page ${p.pageId}`}</Link> },
            { key: 'status', content: <Lozenge appearance={APPEARANCE[p.colour] ?? 'default'}>{p.label}</Lozenge> },
            { key: 'score', content: p.score == null ? '' : String(p.score) },
          ],
        }))}
      />
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
