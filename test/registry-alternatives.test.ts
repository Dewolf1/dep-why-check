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

  it('suggests native JS replacements for legacy micro-polyfills', () => {
    expect(getAlternativeSuggestion('bluebird')?.alternative).toContain('Promise');
    expect(getAlternativeSuggestion('underscore')?.alternative).toContain('Native ES');
    expect(getAlternativeSuggestion('object-assign')?.alternative).toContain('Object.assign()');
    expect(getAlternativeSuggestion('isarray')?.alternative).toBe('Array.isArray()');
    expect(getAlternativeSuggestion('inherits')?.alternative).toContain('class');
  });

  it('suggests native replacements for legacy lodash micro-packages and utilities', () => {
    expect(getAlternativeSuggestion('lodash.clonedeep')).toMatchObject({
      alternative: 'structuredClone()',
      minNodeVersion: '20',
    });
    expect(getAlternativeSuggestion('lodash.get')?.alternative).toContain('Optional chaining');
    expect(getAlternativeSuggestion('lodash.debounce')?.alternative).toContain('es-toolkit');
    expect(getAlternativeSuggestion('lodash.throttle')?.alternative).toContain('es-toolkit');
    expect(getAlternativeSuggestion('deep-equal')).toMatchObject({
      alternative: 'util.isDeepStrictEqual()',
      minNodeVersion: '20',
    });
    expect(getAlternativeSuggestion('pad-left')?.alternative).toBe('String.prototype.padStart()');
    expect(getAlternativeSuggestion('pad-right')?.alternative).toBe('String.prototype.padEnd()');
    expect(getAlternativeSuggestion('url-parse')).toMatchObject({
      alternative: 'Native URL / URLSearchParams',
      minNodeVersion: '20',
    });
    expect(getAlternativeSuggestion('moment-timezone')?.alternative).toContain('Intl.DateTimeFormat');
    expect(getAlternativeSuggestion('uuidv4')).toMatchObject({
      alternative: 'crypto.randomUUID()',
      minNodeVersion: '20',
    });
    expect(getAlternativeSuggestion('is-number')?.alternative).toContain('Number.isFinite');
    expect(getAlternativeSuggestion('trim')?.alternative).toBe('String.prototype.trim()');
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

    const reg = await fetchRegistryInfo('lodash', '4.17.21', {
      fetchFn: mockFetch,
      now: Date.parse('2022-01-01T00:00:00.000Z'),
    });
    expect(reg.latestVersion).toBe('4.17.21');
    expect(reg.lastPublishDate).toBe('2021-02-20T15:42:16.891Z');
    expect(reg.maintenanceStatus).toBe('active');
    expect(reg.skippedReason).toBeUndefined();

    const staleReg = await fetchRegistryInfo('lodash', '4.17.21', {
      fetchFn: mockFetch,
      now: Date.parse('2026-01-01T00:00:00.000Z'),
    });
    expect(staleReg.maintenanceStatus).toBe('stale');

    const osv = await fetchVulnerabilities('lodash', '4.17.21', { fetchFn: mockFetch });
    expect(osv.vulnerabilities).toHaveLength(1);
    expect(osv.vulnerabilities[0].id).toBe('GHSA-xxxx-yyyy-zzzz');
    expect(osv.vulnerabilities[0].severity).toBe('HIGH');
  });

  /** An OSV that knows the given advisories per version, and fails for versions set to an Error. */
  function osvFetch(byVersion: Record<string, object[] | Error>) {
    const asked: string[] = [];
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      const { version } = JSON.parse(String(init?.body)) as { version: string };
      asked.push(version);
      const answer = byVersion[version] ?? [];
      if (answer instanceof Error) throw answer;
      return new Response(JSON.stringify({ vulns: answer }), { status: 200 });
    }) as unknown as typeof fetch;
    return { asked, fetchFn };
  }

  it('queries OSV for every installed version and merges the advisories', async () => {
    const { asked, fetchFn } = osvFetch({
      '4.17.15': [{ id: 'GHSA-old' }, { id: 'GHSA-both' }],
      '4.17.20': [{ id: 'GHSA-both' }],
    });
    const osv = await fetchVulnerabilities('lodash', ['4.17.21', '4.17.15', '4.17.20', '4.17.15'], { fetchFn });
    expect(asked.sort()).toEqual(['4.17.15', '4.17.20', '4.17.21']);
    expect(osv.skippedReason).toBeUndefined();
    expect(osv.vulnerabilities.map((v) => [v.id, v.affectedVersions])).toEqual([
      ['GHSA-old', ['4.17.15']],
      ['GHSA-both', ['4.17.15', '4.17.20']],
    ]);
  });

  describe('fixed version', () => {
    const range = (type: string | undefined, ...fixes: string[]) => ({
      type,
      events: fixes.flatMap((fixed) => [{ introduced: '0' }, { fixed }]),
    });
    async function fixedFor(versions: string | string[], affected: object[]) {
      const vulns = [{ id: 'GHSA-fix', affected }];
      const asked = Array.isArray(versions) ? versions : [versions];
      const { fetchFn } = osvFetch(Object.fromEntries(asked.map((version) => [version, vulns])));
      const osv = await fetchVulnerabilities('ms', versions, { fetchFn });
      return osv.vulnerabilities[0].fixedVersion;
    }
    const npm = { name: 'ms', ecosystem: 'npm' };

    it('is an npm version, not the commit hash of a GIT range', async () => {
      const git = range('GIT', 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678');
      expect(await fixedFor('2.0.5', [{ package: npm, ranges: [git, range('SEMVER', '2.1.3')] }])).toBe('2.1.3');
      expect(await fixedFor('2.0.5', [{ package: npm, ranges: [git] }])).toBeUndefined();
    });

    it('comes from the release branch that is installed', async () => {
      const branches = [
        { package: npm, ranges: [range('SEMVER', '1.2.5')] },
        { package: npm, ranges: [range('SEMVER', '3.0.1', '2.1.3')] },
      ];
      expect(await fixedFor('1.0.0', branches)).toBe('1.2.5');
      expect(await fixedFor('2.0.5', branches)).toBe('2.1.3');
      expect(await fixedFor('2.1.3-beta.1', branches)).toBe('2.1.3');
      expect(await fixedFor('4.0.0', branches)).toBeUndefined();
      // One entry covers all installed versions, so it names the fix that works for each of them.
      expect(await fixedFor(['1.0.0', '2.0.5'], branches)).toBe('2.1.3');
      expect(await fixedFor(['2.0.5', '1.0.0'], branches)).toBe('2.1.3');
    });

    it('ignores the fixes of other packages', async () => {
      expect(
        await fixedFor('2.0.5', [
          { package: { name: 'other', ecosystem: 'npm' }, ranges: [range('SEMVER', '2.0.6')] },
          { package: { name: 'ms', ecosystem: 'PyPI' }, ranges: [range('ECOSYSTEM', '2.0.7')] },
          { package: npm, ranges: [range('SEMVER', '2.1.3')] },
        ]),
      ).toBe('2.1.3');
      expect(await fixedFor('2.0.5', [{ ranges: [range(undefined, '2.1.3')] }])).toBe('2.1.3');
    });
  });

  it('keeps what OSV found when one version could not be checked, and says which', async () => {
    const { fetchFn } = osvFetch({ '4.17.15': [{ id: 'GHSA-old' }], '4.17.21': new TypeError('fetch failed') });
    const osv = await fetchVulnerabilities('lodash', ['4.17.21', '4.17.15'], { fetchFn });
    expect(osv.vulnerabilities.map((v) => v.id)).toEqual(['GHSA-old']);
    expect(osv.skippedReason).toBe('no connection for v4.17.21');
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

