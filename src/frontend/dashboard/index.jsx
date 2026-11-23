import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Text } from '@forge/react';
import { invoke } from '@forge/bridge';

const App = () => {
  const [status, setStatus] = useState(null);

  useEffect(() => {
    invoke('getStatus').then((r) => setStatus(r?.status));
  }, []);

  return (
    <>
      <Text>Doc Drift dashboard</Text>
      <Text>{status ? `Status: ${status}` : 'Loading...'}</Text>
    </>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
