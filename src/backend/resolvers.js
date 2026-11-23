import Resolver from '@forge/resolver';

const resolver = new Resolver();

// Placeholder resolvers for the UI Kit screens.
resolver.define('getStatus', () => ({ status: 'not-scanned' }));

export const handler = resolver.getDefinitions();
