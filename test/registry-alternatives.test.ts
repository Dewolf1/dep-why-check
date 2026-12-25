import { describe, expect, it } from 'vitest';
import { getAlternativeSuggestion } from '../src/analyzers/alternatives.js';
import { fetchRegistryInfo, fetchVulnerabilities } from '../src/analyzers/registry.js';

describe('alternatives', () => {
  it('marks fs.glob as Node 22+', () => {
    const alt = getAlternativeSuggestion('glob');
    expect(alt).toBeDefined();
    expect(alt!.alternative).toContain('fs.glob');
    expect(alt!.minNodeVersion).toBe('22');
  });

  it('suggests sass for deprecated node-sass', () => {
    const alt = getAlternativeSuggestion('node-sass');
    expect(alt).toBeDefined();
    expect(alt!.alternative).toBe('sass');
  });

  it('suggests native fetch for deprecated request', () => {
    const alt = getAlternativeSuggestion('request');
    expect(alt).toBeDefined();
    expect(alt!.alternative).toContain('fetch()');
    expect(alt!.minNodeVersion).toBe('20');
  });

  it('suggests native Promise for bluebird', () => {
    const alt = getAlternativeSuggestion('bluebird');
    expect(alt).toBeDefined();
    expect(alt!.alternative).toBe('Native Promise');
  });

  it('suggests native ES methods for underscore', () => {
    const alt = getAlternativeSuggestion('underscore');
    expect(alt).toBeDefined();
    expect(alt!.alternative).toContain('Native ES methods');
  });

  it('suggests Object.assign for object-assign', () => {
    const alt = getAlternativeSuggestion('object-assign');
    expect(alt).toBeDefined();
    expect(alt!.alternative).toBe('Object.assign()');
  });

  it('suggests Array.isArray for isarray', () => {
    const alt = getAlternativeSuggestion('isarray');
    expect(alt).toBeDefined();
    expect(alt!.alternative).toBe('Array.isArray()');
  });

  it('suggests class extends or util.inherits for inherits', () => {
    const alt = getAlternativeSuggestion('inherits');
    expect(alt).toBeDefined();
    expect(alt!.alternative).toContain('class extends');
    expect(alt!.alternative).toContain('util.inherits()');
  });

  it('returns undefined for unknown packages', () => {
    expect(getAlternativeSuggestion('some-random-pkg')).toBeUndefined();
  });
});

describe('registry and OSV lookups', () => {
  it('skips lookups cleanly in offline mode', async () => {
    const reg = await fetchRegistryInfo('lodash', '4.17.21', { offline: true });
    const osv = await fetchVulnerabilities('lodash', '4.17.21', { offline: true });
    expect(reg.skippedReason).toBe('offline mode');
    expect(osv.skippedReason).toBe('offline mode');
    expect(osv.vulnerabilities).toEqual([]);
  });

  it('parses npm registry metadata and OSV vulnerabilities', async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('registry.npmjs.org')) {
        return new Response(
          JSON.stringify({
            'dist-tags': { latest: '4.17.21' },
            time: { '4.17.21': '2021-02-20T15:42:16.891Z' },
            versions: { '4.17.21': {} },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          vulns: [
            {
              id: 'GHSA-xxxx-yyyy-zzzz',
              summary: 'Prototype pollution',
              database_specific: { severity: 'HIGH' },
              references: [{ type: 'ADVISORY', url: 'https://github.com/advisories/GHSA-xxxx-yyyy-zzzz' }],
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const reg = await fetchRegistryInfo('lodash', '4.17.21', { fetchFn: mockFetch });
    expect(reg.latestVersion).toBe('4.17.21');
    expect(reg.lastPublishDate).toBe('2021-02-20T15:42:16.891Z');
    expect(reg.skippedReason).toBeUndefined();

    const osv = await fetchVulnerabilities('lodash', '4.17.21', { fetchFn: mockFetch });
    expect(osv.vulnerabilities).toHaveLength(1);
    expect(osv.vulnerabilities[0].id).toBe('GHSA-xxxx-yyyy-zzzz');
    expect(osv.vulnerabilities[0].severity).toBe('HIGH');
  });

  it('distinguishes no connection, timeout (2.5s), registry error, and OSV error', async () => {
    const noConnFetch = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect((await fetchRegistryInfo('lodash', '4.17.21', { fetchFn: noConnFetch })).skippedReason).toBe('no connection');
    expect((await fetchVulnerabilities('lodash', '4.17.21', { fetchFn: noConnFetch })).skippedReason).toBe('no connection');

    const timeoutFetch = (async () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }) as unknown as typeof fetch;
    expect((await fetchRegistryInfo('lodash', '4.17.21', { fetchFn: timeoutFetch })).skippedReason).toBe('timeout (2.5s)');
    expect((await fetchVulnerabilities('lodash', '4.17.21', { fetchFn: timeoutFetch })).skippedReason).toBe('timeout (2.5s)');

    const httpErrFetch = (async () => new Response('Server Error', { status: 503 })) as unknown as typeof fetch;
    expect((await fetchRegistryInfo('lodash', '4.17.21', { fetchFn: httpErrFetch })).skippedReason).toBe('registry error (HTTP 503)');
    expect((await fetchVulnerabilities('lodash', '4.17.21', { fetchFn: httpErrFetch })).skippedReason).toBe('OSV error (HTTP 503)');
  });
});

