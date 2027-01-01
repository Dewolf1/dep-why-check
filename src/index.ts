import { getAlternativeSuggestion } from './analyzers/alternatives.js';
import { analyzeGraph } from './analyzers/graph.js';
import { fetchRegistryInfo, fetchVulnerabilities, type FetchLike } from './analyzers/registry.js';
import { analyzeSize } from './analyzers/size.js';
import { analyzeUsageForPackages } from './analyzers/usage.js';
import { buildVerdict } from './formatters/plain-english.js';
import { loadLockfile } from './lockfile/index.js';
import type { GraphAnalysis, PackageReport, UsageAnalysis } from './types.js';

export interface InspectOptions {
  cwd?: string;
  offline?: boolean;
  timeoutMs?: number;
  fetchFn?: FetchLike;
  /** Enumerate every simple root-to-package chain (see analyzeGraph). */
  allPaths?: boolean;
}

/**
 * Run full dependency analysis for `packageName` in `options.cwd` (defaults to `process.cwd()`).
 */
export async function inspectPackage(
  packageName: string,
  options: InspectOptions = {},
): Promise<PackageReport> {
  const [report] = await inspectPackages([packageName], options);
  return report;
}

/** Inspect one project once and return a report for each name in the requested order. */
export async function inspectPackages(
  packageNames: string[],
  options: InspectOptions = {},
): Promise<PackageReport[]> {
  const cwd = options.cwd ?? process.cwd();
  const graph = await loadLockfile(cwd);
  const analyses = [...new Set(packageNames)].map((name) =>
    analyzeGraph(graph, name, { allPaths: options.allPaths }),
  );
  const found = new Map(
    analyses
      .filter((analysis) => analysis.found)
      .map((analysis) => [analysis.packageName, analysis.instances.map((i) => i.nodeId)]),
  );
  const usage = analyzeUsageForPackages(cwd, found);

  const reports = new Map<string, PackageReport>();
  for (const analysis of analyses) {
    reports.set(analysis.packageName, await buildReport(cwd, analysis, usage, options));
  }
  return packageNames.map((name) => reports.get(name)!);
}

async function buildReport(
  cwd: string,
  graphAnalysis: GraphAnalysis,
  usageByPackage: Promise<Map<string, UsageAnalysis>>,
  options: InspectOptions,
): Promise<PackageReport> {
  const { packageName } = graphAnalysis;
  if (!graphAnalysis.found) {
    const emptyUsage = {
      isUsedInSource: false,
      isUsedInScripts: false,
      isUsedInConfig: false,
      hits: [],
      scannedFiles: 0,
      scannedDirs: [],
    };
    const emptySize = { bytes: 0, formatted: 'not on disk', installedOnDisk: false, byInstance: [] };
    const skipped = options.offline ? { skippedReason: 'offline mode' } : {};
    const emptyVulns = { vulnerabilities: [], ...(options.offline ? { skippedReason: 'offline mode' } : {}) };
    return {
      packageName,
      graph: graphAnalysis,
      size: emptySize,
      usage: emptyUsage,
      registry: skipped,
      vulnerabilities: emptyVulns,
      verdict: buildVerdict(graphAnalysis, emptyUsage, skipped, emptyVulns),
    };
  }

  const uniqueVersions = [...new Set(graphAnalysis.instances.map((i) => i.version))];

  const [size, usages, registry, vulnerabilities] = await Promise.all([
    analyzeSize(cwd, graphAnalysis.instances),
    usageByPackage,
    fetchRegistryInfo(packageName, uniqueVersions, {
      offline: options.offline,
      timeoutMs: options.timeoutMs,
      fetchFn: options.fetchFn,
    }),
    fetchVulnerabilities(packageName, uniqueVersions, {
      offline: options.offline,
      timeoutMs: options.timeoutMs,
      fetchFn: options.fetchFn,
    }),
  ]);

  const usage = usages.get(packageName)!;
  const alternative = getAlternativeSuggestion(packageName);
  const verdict = buildVerdict(graphAnalysis, usage, registry, vulnerabilities);

  return {
    packageName,
    graph: graphAnalysis,
    size,
    usage,
    registry,
    vulnerabilities,
    alternative,
    verdict,
  };
}

export * from './types.js';
export { loadLockfile } from './lockfile/index.js';
export { analyzeGraph } from './analyzers/graph.js';
export { analyzeSize } from './analyzers/size.js';
export { analyzeUsage } from './analyzers/usage.js';
export { getAlternativeSuggestion } from './analyzers/alternatives.js';
export { fetchRegistryInfo, fetchVulnerabilities } from './analyzers/registry.js';
export { buildVerdict } from './formatters/plain-english.js';
export { formatTerminal } from './formatters/terminal.js';
export { formatJson } from './formatters/json.js';
export { formatMarkdown } from './formatters/markdown.js';
