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
  Link,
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
  const [related, setRelated] = useState(null);

  useEffect(() => {
    invoke('getStatus')
      .then(setData)
      .catch((e) => setError(String(e?.message ?? e)));
    invoke('getRelated')
      .then(setRelated)
      .catch(() => setRelated({ status: 'error' }));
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
      <Related related={related} />
      <Button onClick={() => call('rescanPage', undefined, 'rescan')} isDisabled={busy !== null}>
        {busy === 'rescan' ? 'Scanning...' : 'Rescan now'}
      </Button>
    </Stack>
  );
};

const ROLE = { owner: 'Owner', creator: 'Created it', contributor: 'Contributor' };

const Related = ({ related }) => {
  if (!related) return <Spinner label="Loading people and linked pages" />;
  if (related.status !== 'ok') return <Text>Couldn't load people and linked pages right now.</Text>;
  return (
    <Stack space="space.100">
      <Heading size="xsmall">Who can fix this</Heading>
      {related.people.length ? (
        related.people.map((p) => (
          <Stack key={p.accountId} space="space.050">
            <Inline space="space.075" alignBlock="center">
              <User accountId={p.accountId} />
              <Lozenge>{ROLE[p.role] ?? p.role}</Lozenge>
              {p.active === false ? <Lozenge appearance="removed">Account deactivated</Lozenge> : null}
            </Inline>
            {p.teams?.length ? <Text>Teams: {p.teams.join(', ')}</Text> : null}
          </Stack>
        ))
      ) : (
        <Text>Teamwork Graph has no owner or contributors for this page, and Doc Drift has no owner on record.</Text>
      )}
      <Text>
        {related.peopleSource === 'teamwork-graph'
          ? 'From Teamwork Graph: page owners, creator and contributors you can see.'
          : related.peopleSource === 'doc-drift'
            ? "Teamwork Graph had nothing for this page (common for older content), so this is the owner Doc Drift recorded."
            : ''}
      </Text>
      <Heading size="xsmall">Linked pages that may also be affected</Heading>
      {related.linked.length ? (
        related.linked.map((p) => (
          <Inline key={p.pageId} space="space.075" alignBlock="center">
            <Link href={`/wiki/pages/viewpage.action?pageId=${p.pageId}`}>{p.title ?? `Page ${p.pageId}`}</Link>
            <Lozenge appearance={APPEARANCE[p.colour] ?? 'default'}>{p.label}</Lozenge>
          </Inline>
        ))
      ) : (
        <Text>No linked pages that you can see.</Text>
      )}
      {related.linked.length ? (
        <Text>
          {related.linkedSource === 'teamwork-graph'
            ? "From Teamwork Graph's linked pages, plus links Doc Drift found while scanning."
            : "Teamwork Graph had no linked pages for this one, so these come from links Doc Drift found while scanning."}
        </Text>
      ) : null}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
