import type { AlternativeSuggestion } from '../types.js';

const ALTERNATIVES: Record<string, Omit<AlternativeSuggestion, 'packageName'>> = {
  'node-fetch': {
    alternative: 'Native fetch()',
    note: 'Built into Node 20+ globally without extra dependencies.',
    minNodeVersion: '20',
  },
  'cross-fetch': {
    alternative: 'Native fetch()',
    note: 'Built into Node 20+ and all modern browsers.',
    minNodeVersion: '20',
  },
  'isomorphic-fetch': {
    alternative: 'Native fetch()',
    note: 'Built into Node 20+ and all modern browsers.',
    minNodeVersion: '20',
  },
  axios: {
    alternative: 'Native fetch() or ky',
    note: 'Use built-in fetch() for simple requests, or ky for retries/timeouts.',
    minNodeVersion: '20',
  },
  moment: {
    alternative: 'Intl.DateTimeFormat / date-fns',
    note: 'moment is in maintenance mode and large; use native Intl or tree-shakeable date-fns.',
  },
  lodash: {
    alternative: 'Native ES methods or es-toolkit',
    note: 'Most array/object helpers are built into JS; use es-toolkit for smaller bundle size.',
  },
  uuid: {
    alternative: 'crypto.randomUUID()',
    note: 'Built into node:crypto and Web Crypto API.',
    minNodeVersion: '20',
  },
  rimraf: {
    alternative: 'fs.rm(path, { recursive: true, force: true })',
    note: 'Built into node:fs/promises.',
    minNodeVersion: '20',
  },
  mkdirp: {
    alternative: 'fs.mkdir(path, { recursive: true })',
    note: 'Built into node:fs/promises.',
    minNodeVersion: '20',
  },
  glob: {
    alternative: 'fs.glob or tinyglobby',
    note: 'Native fs.glob is available in Node 22+; on Node 20 use tinyglobby for a much smaller footprint.',
    minNodeVersion: '22',
  },
  chalk: {
    alternative: 'util.styleText() or picocolors',
    note: 'node:util styleText provides zero-dep ANSI styling; picocolors is a tiny fallback.',
    minNodeVersion: '20.12',
  },
  dotenv: {
    alternative: 'node --env-file=.env',
    note: 'Node supports loading .env files natively via --env-file or process.loadEnvFile().',
    minNodeVersion: '20.6',
  },
  'left-pad': {
    alternative: 'String.prototype.padStart()',
    note: 'Built into standard JavaScript.',
  },
  'is-even': {
    alternative: 'n % 2 === 0',
    note: 'Trivial native arithmetic expression.',
  },
  'is-odd': {
    alternative: 'n % 2 !== 0',
    note: 'Trivial native arithmetic expression.',
  },
  'node-sass': {
    alternative: 'sass',
    note: 'node-sass is deprecated; sass (Dart Sass) is the maintained implementation.',
  },
  request: {
    alternative: 'Native fetch()',
    note: 'request is deprecated; use built-in fetch() on Node 20+ for simple requests.',
    minNodeVersion: '20',
  },
  querystring: {
    alternative: 'URLSearchParams',
    note: 'Built into Node and browsers; legacy querystring is deprecated.',
  },
  bluebird: {
    alternative: 'Native Promise',
    note: 'Native Promises cover most Bluebird use cases on Node 20+ (Promise.all/allSettled/any/race and async/await).',
  },
  underscore: {
    alternative: 'Native ES methods or es-toolkit',
    note: 'Most Underscore helpers have native ES equivalents; es-toolkit offers a smaller modern utility alternative.',
  },
  'object-assign': {
    alternative: 'Object.assign()',
    note: 'Built into standard JavaScript.',
  },
  isarray: {
    alternative: 'Array.isArray()',
    note: 'Built into standard JavaScript.',
  },
  inherits: {
    alternative: 'class extends or util.inherits()',
    note: 'Use native ES class inheritance or node:util inherits() for prototype inheritance.',
  },
};

/**
 * Look up a known native or lighter alternative for `packageName`.
 */
export function getAlternativeSuggestion(packageName: string): AlternativeSuggestion | undefined {
  const entry = ALTERNATIVES[packageName];
  if (!entry) return undefined;
  return {
    packageName,
    ...entry,
  };
}

