import Resolver from '@forge/resolver';

const resolver = new Resolver();

resolver.define('scan-page', async ({ payload }) => {
  console.log(`doc-drift scan requested for page ${payload?.pageId}`);
});

export const scanConsumer = resolver.getDefinitions();
