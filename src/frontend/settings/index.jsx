import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text,
  Heading,
  Button,
  Stack,
  Inline,
  SectionMessage,
  Spinner,
  Select,
  Label,
  Link,
  DynamicTable,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { formatInstant } from '../format.js';

const runLine = (run, fmt) =>
  run
    ? `${run.kind} run started ${formatInstant(run.startedAt, { ...fmt, withTime: true })}: queued ${run.queued}, scanned ${run.scanned}, skipped ${run.skipped}, unreadable ${run.unreadable}, failed ${run.failed}.`
    : 'No run yet.';

const POINT_LABELS = [
  ['workMovedDone', 'Work moved on (issue now Done)'],
  ['workMovedOther', 'Work moved on (other status change)'],
  ['incidentCited', 'Incident cited it (each)'],
  ['ownerGone', 'Owner gone'],
  ['brokenRef', 'Broken reference (each)'],
  ['brokenRefMax', 'Broken references (maximum)'],
  ['redFrom', 'Red badge from'],
  ['cap', 'Score cap'],
];

const App = () => {
  const context = useProductContext();
  const fmt = { locale: context?.locale, timeZone: context?.timezone };
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [project, setProject] = useState(null);
  const [incidentProject, setIncidentProject] = useState(null);

  const load = () => invoke('getSettings').then(setData).catch((e) => setError(String(e?.message ?? e)));
  useEffect(() => {
    load();
  }, []);

  const run = async (name, payload) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const r = await invoke(name, payload);
      if (r?.status === 'error') setError(r.message);
      else if (r?.status === 'loaded') setNotice('Demo data loaded. The "Doc Drift demo" space will show red, amber and green pages after the scan finishes.');
      else if (r?.status === 'already-loaded') setNotice('Demo data is already loaded.');
      else if (r?.status === 'removed') setNotice('Demo data removed.');
      else if (r?.status === 'nothing-to-remove') setNotice('There is no demo data to remove.');
      await load();
    } catch (e) {
      setError(String(e?.message ?? e));
    }
    setBusy(false);
  };

  if (!data && !error) return <Spinner label="Loading Doc Drift settings" />;
  const options = (data?.projects ?? []).map((p) => ({ label: `${p.key}: ${p.name}`, value: p.key }));

  return (
    <Stack space="space.300">
      <Heading size="large">Doc Drift settings</Heading>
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

      <Heading size="medium">Jira</Heading>
      {data?.jiraConnected ? (
        <Text>Jira is connected. Doc Drift reads issue status, incidents and remote links.</Text>
      ) : (
        <SectionMessage appearance="warning" title="Jira is not connected">
          <Text>Doc Drift can only check pages against Jira when Jira is connected. A site admin can connect it:</Text>
          <Text>1. Go to Administration, then Apps, then Connected apps.</Text>
          <Text>2. Open Doc Drift and connect it to Jira (or reinstall from the install link and tick Jira).</Text>
        </SectionMessage>
      )}

      <Heading size="medium">Spaces Doc Drift can't read in the background</Heading>
      {data?.unreadableSpaces?.length ? (
        <>
          <DynamicTable
            head={{ cells: [{ key: 's', content: 'Space' }, { key: 'n', content: 'Pages seen' }] }}
            rows={data.unreadableSpaces.map((s) => ({
              key: s.spaceId,
              cells: [
                { key: 's', content: s.spaceKey ?? s.spaceId },
                { key: 'n', content: String(s.pagesSeen) },
              ],
            }))}
          />
          <Text>To let Doc Drift check these automatically, a space admin of each space can:</Text>
          <Text>1. Open Space settings, then Users (under Space access).</Text>
          <Text>2. Click Add people and agents and search for Doc Drift.</Text>
          <Text>3. Choose the role Viewer (can view and comment on content), then click Add and Save.</Text>
        </>
      ) : (
        <Text>None recorded.</Text>
      )}

      <Heading size="medium">Scans</Heading>
      <Text>Nightly: {runLine(data?.lastNightly, fmt)}</Text>
      <Text>Latest: {runLine(data?.lastRun, fmt)}</Text>

      <Heading size="medium">Scoring</Heading>
      <DynamicTable
        head={{ cells: [{ key: 'r', content: 'Rule' }, { key: 'p', content: 'Points' }] }}
        rows={POINT_LABELS.map(([k, label]) => ({ key: k, cells: [{ key: 'r', content: label }, { key: 'p', content: String(data?.points?.[k] ?? '') }] }))}
      />

      <Heading size="medium">Demo data</Heading>
      {!data?.isSiteAdmin ? (
        <Text>Only Confluence site admins can load or remove demo data.</Text>
      ) : data?.demo?.status === 'loaded' ? (
        <Stack space="space.100">
          <Text>Demo data is loaded in space {data.demo.spaceKey}:</Text>
          {data.demo.pages.map((pg) => (
            <Text key={pg.id}>{pg.url ? <Link href={pg.url}>{pg.title}</Link> : pg.title}</Text>
          ))}
          {data.demo.notes.map((n, i) => (
            <Text key={i}>Note: {n}</Text>
          ))}
          <Inline>
            <Button appearance="danger" isDisabled={busy} onClick={() => run('removeDemo')}>
              {busy ? 'Removing...' : 'Remove demo data'}
            </Button>
          </Inline>
        </Stack>
      ) : !data?.jiraConnected ? (
        <Text>Connect Jira first; the demo needs Jira issues.</Text>
      ) : !options.length && !data?.demo ? (
        <Text>
          Your Jira site has no projects you can see yet. Create one in Jira (any type; a Jira Service Management project as well lets the
          demo show "Incident cited it"), then reload this page.
        </Text>
      ) : (
        <Stack space="space.100">
          <Text>
            Creates a "Doc Drift demo" space with four pages and three issues so every signal shows up: work moved on, incident cited it,
            broken references, and one green page. "Owner gone" can't be shown with demo data.
          </Text>
          <Label labelFor="proj">Jira project for demo issues</Label>
          <Select inputId="proj" options={options} onChange={(o) => setProject(o?.value)} />
          <Label labelFor="incproj">Jira Service Management project for the demo incident (optional)</Label>
          <Select inputId="incproj" options={options} onChange={(o) => setIncidentProject(o?.value)} isClearable />
          <Inline space="space.100">
            <Button appearance="primary" isDisabled={busy || !project} onClick={() => run('loadDemo', { projectKey: project, incidentProjectKey: incidentProject ?? undefined })}>
              {busy ? 'Loading...' : data?.demo?.status === 'partial' ? 'Finish loading demo data' : 'Load demo data'}
            </Button>
            {data?.demo ? (
              <Button isDisabled={busy} onClick={() => run('removeDemo')}>
                Remove demo data
              </Button>
            ) : null}
          </Inline>
        </Stack>
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
