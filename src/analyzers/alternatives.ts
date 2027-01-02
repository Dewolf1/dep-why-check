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
  bluebird: {
    alternative: 'Native Promise / async-await',
    note: 'Built-in ES Promises and Promise.allSettled/any cover most bluebird patterns.',
  },
  underscore: {
    alternative: 'Native ES methods or es-toolkit',
    note: 'Array/Object methods are built into JavaScript.',
  },
  'object-assign': {
    alternative: 'Object.assign() or object spread ({ ...obj })',
    note: 'Standard JavaScript built-in.',
  },
  isarray: {
    alternative: 'Array.isArray()',
    note: 'Standard JavaScript built-in.',
  },
  inherits: {
    alternative: 'ES6 class ... extends',
    note: 'Legacy prototype inheritance helper; use native classes or util.inherits.',
  },
  querystring: {
    alternative: 'URLSearchParams',
    note: 'Built into Node and browsers; legacy querystring is deprecated.',
  },
  'lodash.clonedeep': {
    alternative: 'structuredClone()',
    note: 'Built into Node 20+ and all modern browsers for deep cloning structured values.',
    minNodeVersion: '20',
  },
  'lodash.get': {
    alternative: 'Optional chaining (obj?.a?.b)',
    note: 'Built into standard JavaScript (ES2020+).',
  },
  'lodash.debounce': {
    alternative: 'Inline setTimeout/clearTimeout helper or es-toolkit',
    note: 'A few lines of standard JS or tree-shakeable es-toolkit replace standalone lodash helpers.',
  },
  'lodash.throttle': {
    alternative: 'Inline timer guard or es-toolkit',
    note: 'A few lines of standard JS or tree-shakeable es-toolkit replace standalone lodash helpers.',
  },
  'deep-equal': {
    alternative: 'util.isDeepStrictEqual()',
    note: 'Built into node:util for strict structural equality checks.',
    minNodeVersion: '20',
  },
  'pad-left': {
    alternative: 'String.prototype.padStart()',
    note: 'Built into standard JavaScript.',
  },
  'pad-right': {
    alternative: 'String.prototype.padEnd()',
    note: 'Built into standard JavaScript.',
  },
  'url-parse': {
    alternative: 'Native URL / URLSearchParams',
    note: 'WHATWG URL and URLSearchParams are built into Node 20+ and modern browsers.',
    minNodeVersion: '20',
  },
  'moment-timezone': {
    alternative: 'Intl.DateTimeFormat({ timeZone })',
    note: 'Native Intl.DateTimeFormat formats dates in IANA time zones without bundling tzdata.',
  },
  uuidv4: {
    alternative: 'crypto.randomUUID()',
    note: 'Built into node:crypto and Web Crypto API (uuidv4 is deprecated).',
    minNodeVersion: '20',
  },
  'is-number': {
    alternative: 'typeof x === "number" && Number.isFinite(x)',
    note: 'Standard JavaScript numeric check without extra dependencies.',
  },
  trim: {
    alternative: 'String.prototype.trim()',
    note: 'Built into standard JavaScript.',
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

