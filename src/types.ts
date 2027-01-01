export type DependencyKind = 'prod' | 'dev' | 'optional' | 'peer';

export interface DependencyEdge {
  /** Package name requested by the parent */
  name: string;
  /** Resolved lockfile node ID (e.g. "node_modules/lodash" or "node_modules/a/node_modules/lodash") */
  targetId: string;
  /** How the parent depends on this package */
  kind: DependencyKind;
  /** Version range specified in the parent's manifest */
  versionRange?: string;
}

export interface LockfileNode {
  /** Lockfile key, e.g. "" for root, "node_modules/foo", "node_modules/a/node_modules/foo" */
  id: string;
  name: string;
  /** Alias name if installed via npm: alias (e.g. "my-ms" for "npm:ms@2.1.2") */
  alias?: string;
  version: string;
  dev?: boolean;
  optional?: boolean;
  peer?: boolean;
  edges: DependencyEdge[];
}

export interface LockfileGraph {
  lockfileType: 'npm' | 'pnpm' | 'yarn';
  lockfileVersion: number;
  rootName: string;
  rootVersion: string;
  /** All nodes keyed by lockfile path ID ("" for root) */
  nodes: Map<string, LockfileNode>;
  /** Index of package name -> all installed node IDs (supports duplicate versions) */
  byName: Map<string, string[]>;
}

export interface ChainStep {
  nodeId: string;
  name: string;
  alias?: string;
  version: string;
  /** Relationship from the previous step to this step (undefined for root) */
  kind?: DependencyKind;
}

export interface DependencyChain {
  steps: ChainStep[];
  /** Effective dependency kind from root (prod, dev, optional, or peer) */
  rootKind: DependencyKind;
}

export interface DependentInfo {
  nodeId: string;
  name: string;
  version: string;
  kind: DependencyKind;
  requiredByPeer: boolean;
}

export interface InstanceBlastRadius {
  /** Direct dependents (names) of this specific installed instance */
  directDependents: string[];
  /** Top-level root dependencies that rely on this specific instance via non-peer edges */
  affectedRootDeps: string[];
  /** Top-level root dependencies that reach this instance only via peer edges */
  peerAffectedRootDeps: string[];
  /** Direct dependents that require this instance as a peer dependency */
  requiredByPeer: string[];
}

export interface InstalledInstance {
  nodeId: string;
  name: string;
  alias?: string;
  version: string;
  isDirect: boolean;
  directKind?: DependencyKind;
  optional?: boolean;
  shortestChain: DependencyChain;
  /**
   * Every simple (cycle-safe) root-to-instance chain, in deterministic
   * order. Only populated when all-paths analysis is requested; the first
   * chain is not necessarily the shortest.
   */
  allChains?: DependencyChain[];
  /** Packages that directly depend on this specific installed instance */
  dependents: DependentInfo[];
  /** Per-instance blast radius (isolated to this nodeId) */
  blastRadius: InstanceBlastRadius;
}

export interface BlastRadius {
  isDirectDependency: boolean;
  directKinds: DependencyKind[];
  /** Aggregated direct dependents across all installed instances */
  directDependents: string[];
  /** Aggregated top-level root dependencies across all installed instances (non-peer) */
  affectedRootDeps: string[];
  /** Top-level root dependencies that reach this package only via peer edges */
  peerAffectedRootDeps: string[];
  /** Aggregated peer dependents across all installed instances */
  requiredByPeer: string[];
}

export interface GraphAnalysis {
  lockfileType?: LockfileGraph['lockfileType'];
  packageName: string;
  rootName: string;
  found: boolean;
  instances: InstalledInstance[];
  blastRadius: BlastRadius;
}

export interface SizeInfo {
  /** Total bytes on disk in node_modules for the target package (summed across instances if duplicated) */
  bytes: number;
  formatted: string;
  /** Whether at least one instance directory was found on disk in node_modules */
  installedOnDisk: boolean;
  /** Per-instance disk size if multiple versions exist */
  byInstance: Array<{ nodeId: string; version: string; bytes: number; exists: boolean }>;
}

export interface UsageHit {
  file: string;
  line: number;
  kind: 'import' | 'require' | 'dynamic-import' | 'type-import' | 'script' | 'config';
  specifier: string;
}

export interface UsageAnalysis {
  isUsedInSource: boolean;
  isUsedInScripts: boolean;
  isUsedInConfig: boolean;
  hits: UsageHit[];
  scannedFiles: number;
  scannedDirs: string[];
}

export interface RegistryInfo {
  latestVersion?: string;
  installedPublishDate?: string;
  versionPublishDates?: Record<string, string>;
  latestPublishDate?: string;
  lastPublishDate?: string;
  deprecated?: string;
  maintenanceStatus?: 'active' | 'stale' | 'deprecated';
  skippedReason?: string;
}

export interface VulnerabilityInfo {
  id: string;
  summary?: string;
  severity?: string;
  fixedVersion?: string;
  url?: string;
  /** The installed versions that the advisory affects */
  affectedVersions?: string[];
}

export interface VulnerabilityResult {
  vulnerabilities: VulnerabilityInfo[];
  /** Why the check did not run, or which installed version it could not cover */
  skippedReason?: string;
}

export interface AlternativeSuggestion {
  packageName: string;
  alternative: string;
  note: string;
  minNodeVersion?: string;
}

export interface Verdict {
  safeToRemove: 'yes' | 'no' | 'caution' | 'unknown';
  headline: string;
  explanation: string[];
  whatWouldBreak: string[];
  checked: string[];
  notChecked: string[];
}

export interface PackageReport {
  packageName: string;
  graph: GraphAnalysis;
  size: SizeInfo;
  usage: UsageAnalysis;
  registry: RegistryInfo;
  vulnerabilities: VulnerabilityResult;
  alternative?: AlternativeSuggestion;
  verdict: Verdict;
}

