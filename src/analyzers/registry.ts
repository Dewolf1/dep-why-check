import { compareSemver } from '../formatters/plain-english.js';
import type { RegistryInfo, VulnerabilityInfo, VulnerabilityResult } from '../types.js';

export type FetchLike = typeof fetch;

const DEFAULT_TIMEOUT_MS = 2500;

interface NpmPackument {
  'dist-tags'?: { latest?: string };
  time?: Record<string, string>;
  versions?: Record<string, { deprecated?: string }>;
}

interface OsvAffected {
  package?: { name?: string; ecosystem?: string };
  ranges?: Array<{
    type?: string;
    events?: Array<{ introduced?: string; fixed?: string }>;
  }>;
}

interface OsvResponse {
  vulns?: Array<{
    id: string;
    summary?: string;
    details?: string;
    severity?: Array<{ type: string; score: string }>;
    database_specific?: { severity?: string };
    affected?: OsvAffected[];
    references?: Array<{ type: string; url: string }>;
  }>;
}

const NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ECONNRESET',
  'EHOSTUNREACH',
]);

function formatErrorReason(err: unknown, source: 'registry' | 'OSV', timeoutMs: number): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      const secs = (timeoutMs / 1000).toFixed(1).replace(/\.0$/, '');
      return `timeout (${secs}s)`;
    }
    const errWithCode = err as Error & { code?: string; cause?: { code?: string } };
    const code = errWithCode.code ?? errWithCode.cause?.code;
    if (
      err.message === 'fetch failed' ||
      (code !== undefined && NETWORK_ERROR_CODES.has(code)) ||
      NETWORK_ERROR_CODES.has(err.message)
    ) {
      return 'no connection';
    }
    return `${source} error (${err.message})`;
  }
  return `${source} error (${String(err)})`;
}

/**
 * Fetch package maintenance & publish metadata from the npm registry.
 * Never throws; returns `skippedReason` if offline or if the request fails.
 */
const STALE_THRESHOLD_MS = 2 * 365 * 24 * 60 * 60 * 1000;

export function computeMaintenanceStatus(
  latestPublishDate: string | undefined,
  deprecated: string | undefined,
  now: number = Date.now(),
): RegistryInfo['maintenanceStatus'] {
  if (deprecated) return 'deprecated';
  if (!latestPublishDate) return undefined;
  const ts = Date.parse(latestPublishDate);
  if (Number.isNaN(ts)) return undefined;
  return now - ts > STALE_THRESHOLD_MS ? 'stale' : 'active';
}

export async function fetchRegistryInfo(
  packageName: string,
  installedVersions: string | string[],
  options: { offline?: boolean; timeoutMs?: number; fetchFn?: FetchLike; now?: number } = {},
): Promise<RegistryInfo> {
  if (options.offline) {
    return { skippedReason: 'offline mode' };
  }

  const versions = Array.isArray(installedVersions) ? [...new Set(installedVersions)] : [installedVersions];
  const primaryVersion = versions[0] ?? '0.0.0';
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = `https://registry.npmjs.org/${encodeURIComponent(packageName)}`;

  try {
    const res = await fetchFn(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      return { skippedReason: `registry error (HTTP ${res.status})` };
    }

    const data = (await res.json()) as NpmPackument;
    const latestVersion = data['dist-tags']?.latest;
    const versionPublishDates: Record<string, string> = {};
    const deprecations: string[] = [];
    for (const v of versions) {
      if (data.time?.[v]) {
        versionPublishDates[v] = data.time[v];
      }
      const message = data.versions?.[v]?.deprecated;
      if (message) {
        deprecations.push(versions.length === 1 ? message : `v${v}: ${message}`);
      }
    }
    const installedPublishDate = versionPublishDates[primaryVersion];
    const latestPublishDate = latestVersion ? data.time?.[latestVersion] : undefined;
    const lastPublishDate = installedPublishDate ?? latestPublishDate ?? data.time?.modified;
    const deprecated = deprecations.join('; ') || undefined;
    const maintenanceStatus = computeMaintenanceStatus(
      latestPublishDate ?? lastPublishDate,
      deprecated,
      options.now,
    );

    return {
      latestVersion,
      installedPublishDate,
      versionPublishDates: Object.keys(versionPublishDates).length > 0 ? versionPublishDates : undefined,
      latestPublishDate,
      lastPublishDate,
      deprecated,
      maintenanceStatus,
    };
  } catch (err) {
    return { skippedReason: formatErrorReason(err, 'registry', timeoutMs) };
  }
}

/**
 * Query OSV (https://api.osv.dev/v1/query) for known vulnerabilities affecting any installed version of
 * `packageName`. An advisory that affects several versions is listed once, with all of them.
 * Never throws; returns `skippedReason` if offline or if a request fails.
 */
export async function fetchVulnerabilities(
  packageName: string,
  installedVersions: string | string[],
  options: { offline?: boolean; timeoutMs?: number; fetchFn?: FetchLike } = {},
): Promise<VulnerabilityResult> {
  if (options.offline) {
    return { vulnerabilities: [], skippedReason: 'offline mode' };
  }

  const versions = [
    ...new Set(Array.isArray(installedVersions) ? installedVersions : [installedVersions]),
  ];
  const results = await Promise.all(
    versions.map((version) => queryOsv(packageName, version, options)),
  );

  const byId = new Map<string, VulnerabilityInfo & { affectedVersions: string[] }>();
  results.forEach((result, i) => {
    for (const vulnerability of result.vulnerabilities) {
      const known = byId.get(vulnerability.id);
      if (known) {
        known.affectedVersions.push(versions[i]);
        // Only the highest of the fixes covers every installed version.
        const { fixedVersion } = vulnerability;
        if (fixedVersion && (!known.fixedVersion || compareSemver(fixedVersion, known.fixedVersion) > 0)) {
          known.fixedVersion = fixedVersion;
        }
      } else byId.set(vulnerability.id, { ...vulnerability, affectedVersions: [versions[i]] });
    }
  });

  const failed = versions.filter((_, i) => results[i].skippedReason);
  let skippedReason = results.find((result) => result.skippedReason)?.skippedReason;
  if (skippedReason && failed.length < versions.length) {
    skippedReason += ` for ${failed.map((version) => `v${version}`).join(', ')}`;
  }
  return { vulnerabilities: [...byId.values()], ...(skippedReason ? { skippedReason } : {}) };
}

/**
 * The first release after `installedVersion` that fixes the advisory. An advisory can list a fix per
 * release branch, fixes of other packages, and `GIT` ranges, whose events are commit hashes.
 */
function findFixedVersion(
  affected: OsvAffected[],
  packageName: string,
  installedVersion: string,
): string | undefined {
  const ranges = affected
    .filter(({ package: pkg }) => !pkg || (pkg.name === packageName && (pkg.ecosystem ?? 'npm') === 'npm'))
    .flatMap((entry) => entry.ranges ?? []);
  const semver = ranges.filter((range) => range.type === 'SEMVER');
  return (semver.length > 0 ? semver : ranges.filter((range) => range.type !== 'GIT'))
    .flatMap((range) => range.events ?? [])
    .flatMap((event) => event.fixed ?? [])
    .filter((fixed) => compareSemver(fixed, installedVersion) > 0)
    .sort(compareSemver)[0];
}

async function queryOsv(
  packageName: string,
  installedVersion: string,
  options: { timeoutMs?: number; fetchFn?: FetchLike },
): Promise<VulnerabilityResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  try {
    const res = await fetchFn('https://api.osv.dev/v1/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        package: { name: packageName, ecosystem: 'npm' },
        version: installedVersion,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      return { vulnerabilities: [], skippedReason: `OSV error (HTTP ${res.status})` };
    }

    const data = (await res.json()) as OsvResponse;
    const vulnerabilities: VulnerabilityInfo[] = (data.vulns ?? []).map((v) => {
      const severity =
        v.database_specific?.severity ??
        v.severity?.[0]?.score;
      const fixedVersion = findFixedVersion(v.affected ?? [], packageName, installedVersion);
      const advisoryUrl =
        v.references?.find((r) => r.type === 'ADVISORY')?.url ??
        v.references?.[0]?.url ??
        `https://osv.dev/vulnerability/${v.id}`;

      return {
        id: v.id,
        summary: v.summary ?? v.details?.slice(0, 120),
        severity,
        fixedVersion,
        url: advisoryUrl,
      };
    });

    return { vulnerabilities };
  } catch (err) {
    return { vulnerabilities: [], skippedReason: formatErrorReason(err, 'OSV', timeoutMs) };
  }
}
