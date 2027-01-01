import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DependencyEdge, DependencyKind, LockfileGraph, LockfileNode } from '../types.js';

interface NpmLockPackageEntry {
  name?: string;
  version?: string;
  dev?: boolean;
  optional?: boolean;
  peer?: boolean;
  link?: boolean;
  resolved?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

type NpmManifest = Pick<NpmLockPackageEntry,
  'name' | 'version' | 'dependencies' | 'devDependencies' | 'optionalDependencies' | 'peerDependencies'
>;

interface NpmV1Dependency {
  version?: string;
  dev?: boolean;
  optional?: boolean;
  requires?: Record<string, string>;
  dependencies?: Record<string, NpmV1Dependency>;
}

interface NpmLockfileRaw {
  name?: string;
  version?: string;
  lockfileVersion?: number;
  dependencies?: Record<string, NpmV1Dependency>;
  packages?: Record<string, NpmLockPackageEntry>;
}

export interface NpmAliasSpec {
  /** Real package name the alias points at, e.g. "ms" for "npm:ms@^2.0.0". */
  name: string;
  /** Version range after the real package name, e.g. "^2.0.0". */
  range: string;
}

/**
 * Parse an `npm:` alias specifier as declared in a dependency map.
 * Examples:
 * - "npm:ms@^2.0.0" -> { name: "ms", range: "^2.0.0" }
 * - "npm:@scope/pkg@1.2.3" -> { name: "@scope/pkg", range: "1.2.3" }
 * - "npm:ms" -> { name: "ms", range: "*" }
 * Returns undefined when the specifier is not an alias.
 */
export function parseNpmAliasSpec(spec: string | undefined): NpmAliasSpec | undefined {
  if (!spec || !spec.startsWith('npm:')) return undefined;
  const rest = spec.slice('npm:'.length);
  const at = rest.lastIndexOf('@');
  if (at > 0) {
    return { name: rest.slice(0, at), range: rest.slice(at + 1) || '*' };
  }
  return rest ? { name: rest, range: '*' } : undefined;
}

/**
 * Extract the package name from a lockfile `packages` key.
 * Examples:
 * - "node_modules/lodash" -> "lodash"
 * - "node_modules/@babel/core" -> "@babel/core"
 * - "node_modules/a/node_modules/@scope/b" -> "@scope/b"
 */
export function extractPackageNameFromPath(nodeId: string): string {
  const marker = 'node_modules/';
  const idx = nodeId.lastIndexOf(marker);
  if (idx === -1) {
    return nodeId;
  }
  return nodeId.slice(idx + marker.length);
}

/**
 * Resolve a dependency name from a parent node ID by walking up `node_modules` directories,
 * matching Node/npm's hoisted nearest-ancestor resolution algorithm (including workspace links).
 */
export function resolveNpmDependency(
  parentId: string,
  depName: string,
  nodes: Map<string, LockfileNode>,
  linkMap: Map<string, string> = new Map(),
): string | undefined {
  const lookup = (candidate: string): string | undefined => {
    const target = linkMap.get(candidate) ?? candidate;
    return nodes.has(target) ? target : undefined;
  };

  if (parentId === '') {
    return lookup(`node_modules/${depName}`);
  }

  let current = parentId;
  while (current.length > 0) {
    const found = lookup(`${current}/node_modules/${depName}`);
    if (found) return found;

    const lastNm = current.lastIndexOf('/node_modules/');
    if (lastNm !== -1) {
      current = current.slice(0, lastNm);
    } else {
      current = '';
    }
  }

  return lookup(`node_modules/${depName}`);
}

/** In v1, `dependencies` records install locations and `requires` records dependency edges. */
function flattenV1(
  raw: NpmLockfileRaw,
  manifest?: NpmManifest,
): Record<string, NpmLockPackageEntry> {
  // Hoisted transitive packages also appear at the top level. Only the manifest identifies direct deps.
  const packages: Record<string, NpmLockPackageEntry> = {
    '': {
      dependencies: manifest?.dependencies,
      devDependencies: manifest?.devDependencies,
      optionalDependencies: manifest?.optionalDependencies,
      peerDependencies: manifest?.peerDependencies,
    },
  };
  function visit(prefix: string, dependencies: Record<string, NpmV1Dependency>) {
    for (const [name, dep] of Object.entries(dependencies)) {
      if (!dep || typeof dep !== 'object') continue;
      const id = `${prefix}node_modules/${name}`;
      const alias = parseNpmAliasSpec(dep.version);
      packages[id] = {
        name: alias?.name,
        version: alias?.range ?? dep.version,
        dev: dep.dev,
        optional: dep.optional,
        dependencies: dep.requires,
      };
      if (dep.dependencies) visit(`${id}/`, dep.dependencies);
    }
  }
  visit('', raw.dependencies ?? {});
  return packages;
}

/** Parse a `package-lock.json` (v1, v2 or v3) into a normalized `LockfileGraph`. */
export function parseNpmLockfile(
  rawLockfile: unknown,
  rootManifest?: NpmManifest,
): LockfileGraph {
  const raw = rawLockfile as NpmLockfileRaw;
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid package-lock.json: expected a JSON object.');
  }

  const lockfileVersion = raw.lockfileVersion ?? 0;
  if (lockfileVersion < 1) {
    throw new Error(
      `Unsupported package-lock.json lockfileVersion (${lockfileVersion}). Expected v1, v2 or v3.`,
    );
  }

  const packages = lockfileVersion === 1 ? flattenV1(raw, rootManifest) : raw.packages;
  if (!packages || typeof packages !== 'object') {
    throw new Error('Invalid package-lock.json: missing "packages" map.');
  }

  const nodes = new Map<string, LockfileNode>();
  const byName = new Map<string, string[]>();
  const linkMap = new Map<string, string>();
  const workspaceNodeIds: string[] = [];

  const rootEntry = packages[''] ?? {};
  const rootName = rootEntry.name ?? raw.name ?? rootManifest?.name ?? 'root';
  const rootVersion = rootEntry.version ?? raw.version ?? rootManifest?.version ?? '0.0.0';

  const indexByName = (key: string, nodeId: string) => {
    const list = byName.get(key) ?? [];
    if (!list.includes(nodeId)) {
      list.push(nodeId);
      byName.set(key, list);
    }
  };

  // First pass: collect workspace symlinks and create all real nodes
  for (const [nodeId, entry] of Object.entries(packages)) {
    if (!entry || typeof entry !== 'object') continue;

    if (entry.link) {
      if (entry.resolved) {
        linkMap.set(nodeId, entry.resolved);
      }
      continue;
    }

    const isRoot = nodeId === '';
    const pathName = isRoot ? rootName : extractPackageNameFromPath(nodeId);
    const name = isRoot ? rootName : (entry.name ?? pathName);
    const alias = !isRoot && nodeId.includes('node_modules/') && pathName !== name ? pathName : undefined;
    const version = isRoot ? rootVersion : (entry.version ?? '0.0.0');

    nodes.set(nodeId, {
      id: nodeId,
      name,
      alias,
      version,
      dev: entry.dev,
      optional: entry.optional,
      peer: entry.peer,
      edges: [],
    });

    if (!isRoot) {
      indexByName(name, nodeId);
      if (alias) {
        indexByName(alias, nodeId);
      }
      // Track workspace package directories (entries outside node_modules/)
      if (!nodeId.includes('node_modules/')) {
        workspaceNodeIds.push(nodeId);
      }
    }
  }

  // Second pass: resolve dependency edges
  for (const [nodeId, entry] of Object.entries(packages)) {
    const node = nodes.get(nodeId);
    if (!node || !entry || entry.link) continue;

    /**
     * Recover alias metadata for package entries that omit the real package
     * name. npm normally writes `"name": "<real>"` on aliased entries, but
     * older/hand-written lockfiles may only record the alias directory. The
     * declaring dependency's `npm:<real>@<range>` spec still tells us what the
     * alias points at, so label the node exactly like a root-level alias.
     */
    const recordAliasMetadata = (targetId: string, requestedName: string, realName: string) => {
      const target = nodes.get(targetId);
      if (!target || target.alias !== undefined || realName === requestedName) return;
      if (!target.id.includes('node_modules/')) return;
      // Only fill in missing metadata; never rewrite a name the lockfile states.
      if (target.name !== requestedName) return;
      target.name = realName;
      target.alias = requestedName;
      indexByName(realName, targetId);
      indexByName(requestedName, targetId);
    };

    const seenDeps = new Set<string>();
    const addEdges = (deps: Record<string, string> | undefined, kind: DependencyKind) => {
      if (!deps) return;
      for (const [depName, versionRange] of Object.entries(deps)) {
        if (seenDeps.has(depName)) continue;
        const targetId = resolveNpmDependency(nodeId, depName, nodes, linkMap);
        if (targetId) {
          seenDeps.add(depName);
          const aliasSpec = parseNpmAliasSpec(versionRange);
          if (aliasSpec) {
            recordAliasMetadata(targetId, depName, aliasSpec.name);
          }
          const edge: DependencyEdge = {
            name: depName,
            targetId,
            kind,
            versionRange,
          };
          node.edges.push(edge);
        }
      }
    };

    // Order of precedence if a package appears in multiple sections
    addEdges(entry.dependencies, 'prod');
    addEdges(entry.optionalDependencies, 'optional');
    addEdges(entry.peerDependencies, 'peer');
    if (nodeId === '') {
      addEdges(entry.devDependencies, 'dev');
      // Connect root to workspace packages so transitive chains traverse workspaces
      for (const wsId of workspaceNodeIds) {
        const wsNode = nodes.get(wsId);
        if (wsNode && !seenDeps.has(wsNode.name)) {
          seenDeps.add(wsNode.name);
          node.edges.push({
            name: wsNode.name,
            targetId: wsId,
            kind: 'prod',
          });
        }
      }
    }
  }

  return {
    lockfileType: 'npm',
    lockfileVersion,
    rootName,
    rootVersion,
    nodes,
    byName,
  };
}

/**
 * Load and parse `package-lock.json` (and optional `package.json`) from a project directory.
 */
export async function loadNpmLockfile(cwd: string): Promise<LockfileGraph> {
  const lockfilePath = path.join(cwd, 'package-lock.json');
  let rawLockText: string;
  try {
    rawLockText = await readFile(lockfilePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new Error(`No package-lock.json found in ${cwd}.`);
    }
    throw err;
  }

  let rootManifest: NpmManifest | undefined;
  try {
    const pkgText = await readFile(path.join(cwd, 'package.json'), 'utf8');
    rootManifest = JSON.parse(pkgText) as NpmManifest;
  } catch {
    // Without package.json, v1 has no explicit list of direct dependencies.
  }

  const parsed = JSON.parse(rawLockText) as unknown;
  return parseNpmLockfile(parsed, rootManifest);
}
