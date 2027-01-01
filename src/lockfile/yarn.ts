import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DependencyEdge, DependencyKind, LockfileGraph, LockfileNode } from '../types.js';
import { parsePnpmYaml } from './pnpm.js';

export interface YarnManifestLike {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
}

interface ParsedYarnEntry {
  descriptors: string[];
  version: string;
  resolution?: string;
  dependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  optionalMeta: Set<string>;
}

interface YarnBerryEntryRaw {
  version?: string | number;
  resolution?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  dependenciesMeta?: Record<string, { optional?: boolean }>;
}

function unquoteYarn(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Split a Yarn header key like `"debug@^2.6.9, debug@^4.0.0"` or `"@babel/core@^7.0.0"`
 * into individual trimmed descriptor strings.
 */
export function splitYarnDescriptors(headerKey: string): string[] {
  const clean = unquoteYarn(headerKey);
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',') {
      if (current.trim()) parts.push(unquoteYarn(current));
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(unquoteYarn(current));
  return parts;
}

/**
 * Parse a Yarn descriptor (`pkg@^1.0.0`, `@scope/pkg@npm:^1.0.0`, `alias@npm:real@^1.0.0`)
 * into `{ requestedName, range, realName?, resolution? }`.
 */
export function parseYarnDescriptor(descriptor: string): {
  requestedName: string;
  range: string;
  realName?: string;
} {
  const clean = unquoteYarn(descriptor);
  const atIdx = clean.startsWith('@') ? clean.indexOf('@', 1) : clean.indexOf('@');
  if (atIdx === -1) {
    return { requestedName: clean, range: '*' };
  }
  const requestedName = clean.slice(0, atIdx);
  const rawRange = clean.slice(atIdx + 1) || '*';

  if (rawRange.startsWith('npm:')) {
    const afterNpm = rawRange.slice('npm:'.length);
    const aliasAt = afterNpm.startsWith('@') ? afterNpm.indexOf('@', 1) : afterNpm.indexOf('@');
    if (aliasAt > 0) {
      const candidateName = afterNpm.slice(0, aliasAt);
      if (candidateName && candidateName !== requestedName) {
        return {
          requestedName,
          range: rawRange,
          realName: candidateName,
        };
      }
    }
  }

  return { requestedName, range: rawRange };
}

function parseYarnBerryResolution(resolution: string | undefined): {
  name?: string;
  workspacePath?: string;
} {
  if (!resolution) return {};
  const clean = unquoteYarn(resolution);
  const wsIdx = clean.indexOf('@workspace:');
  if (wsIdx > 0) {
    const name = clean.slice(0, wsIdx);
    const rel = clean.slice(wsIdx + '@workspace:'.length).replace(/^\.\//, '');
    return { name, workspacePath: rel === '.' ? '' : rel };
  }
  const npmIdx = clean.indexOf('@npm:');
  if (npmIdx > 0) {
    return { name: clean.slice(0, npmIdx) };
  }
  const atIdx = clean.startsWith('@') ? clean.indexOf('@', 1) : clean.indexOf('@');
  if (atIdx > 0) {
    return { name: clean.slice(0, atIdx) };
  }
  return {};
}

function parseYarnV1KeyValue(line: string): { key: string; value: string } | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    const endQuote = trimmed.indexOf(quote, 1);
    if (endQuote === -1) return undefined;
    const key = trimmed.slice(1, endQuote);
    const rest = trimmed.slice(endQuote + 1).trim();
    return { key, value: unquoteYarn(rest) };
  }

  const wsMatch = /^(\S+)\s+(.+)$/.exec(trimmed);
  if (!wsMatch) return undefined;
  return { key: wsMatch[1], value: unquoteYarn(wsMatch[2]) };
}

/**
 * Parse Yarn Classic (v1) `yarn.lock` text into raw entries.
 */
export function parseYarnV1Text(text: string): ParsedYarnEntry[] {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/);
  const entries: ParsedYarnEntry[] = [];

  let current: ParsedYarnEntry | undefined;
  let activeSection: 'dependencies' | 'optionalDependencies' | 'peerDependencies' | null = null;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) continue;

    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (indent === 0 && trimmed.endsWith(':')) {
      const header = trimmed.slice(0, -1);
      current = {
        descriptors: splitYarnDescriptors(header),
        version: '0.0.0',
        dependencies: {},
        optionalDependencies: {},
        peerDependencies: {},
        optionalMeta: new Set<string>(),
      };
      entries.push(current);
      activeSection = null;
      continue;
    }

    if (!current) continue;

    if (indent <= 2) {
      activeSection = null;
      if (trimmed === 'dependencies:') {
        activeSection = 'dependencies';
      } else if (trimmed === 'optionalDependencies:') {
        activeSection = 'optionalDependencies';
      } else if (trimmed === 'peerDependencies:') {
        activeSection = 'peerDependencies';
      } else {
        const kv = parseYarnV1KeyValue(trimmed);
        if (kv?.key === 'version') {
          current.version = kv.value;
        }
      }
      continue;
    }

    if (activeSection) {
      const kv = parseYarnV1KeyValue(trimmed);
      if (kv) {
        current[activeSection][kv.key] = kv.value;
      }
    }
  }

  return entries;
}

function isYarnBerryFormat(rawText: string, parsedYaml?: Record<string, unknown>): boolean {
  if (/^\s*__metadata\s*:/m.test(rawText)) return true;
  if (parsedYaml && typeof parsedYaml.__metadata === 'object' && parsedYaml.__metadata !== null) {
    return true;
  }
  return false;
}

/**
 * Parse a `yarn.lock` (Yarn v1 or Yarn Berry v2+) string into a normalized `LockfileGraph`.
 */
export function parseYarnLockfile(
  rawLockText: string,
  rootManifest?: YarnManifestLike,
  workspaceManifests: Record<string, YarnManifestLike> = {},
): LockfileGraph {
  if (typeof rawLockText !== 'string') {
    throw new Error('Invalid yarn.lock: expected lockfile text.');
  }

  const trimmed = rawLockText.trim();
  if (!trimmed) {
    throw new Error('Invalid yarn.lock: lockfile is empty.');
  }

  let lockfileVersion = 1;
  let entries: ParsedYarnEntry[] = [];

  if (isYarnBerryFormat(rawLockText)) {
    const parsed = parsePnpmYaml(rawLockText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid yarn.lock: expected a YAML mapping for Yarn Berry lockfile.');
    }
    const obj = parsed as Record<string, unknown>;
    const meta = obj.__metadata as Record<string, unknown> | undefined;
    if (meta?.version !== undefined) {
      const parsedVer = Number.parseFloat(String(meta.version));
      if (Number.isFinite(parsedVer)) lockfileVersion = parsedVer;
    } else {
      lockfileVersion = 2;
    }

    for (const [key, val] of Object.entries(obj)) {
      if (key === '__metadata' || !val || typeof val !== 'object' || Array.isArray(val)) continue;
      const entry = val as YarnBerryEntryRaw;
      const optMeta = new Set<string>();
      if (entry.dependenciesMeta && typeof entry.dependenciesMeta === 'object') {
        for (const [depName, metaObj] of Object.entries(entry.dependenciesMeta)) {
          if (metaObj?.optional) optMeta.add(depName);
        }
      }
      entries.push({
        descriptors: splitYarnDescriptors(key),
        version: entry.version !== undefined ? String(entry.version) : '0.0.0',
        resolution: entry.resolution,
        dependencies: entry.dependencies ?? {},
        optionalDependencies: entry.optionalDependencies ?? {},
        peerDependencies: entry.peerDependencies ?? {},
        optionalMeta: optMeta,
      });
    }
  } else {
    if (!rawLockText.includes('yarn lockfile v1') && !/^\S.+:\s*$/m.test(rawLockText)) {
      throw new Error('Invalid yarn.lock: unrecognized lockfile format.');
    }
    entries = parseYarnV1Text(rawLockText);
  }

  const rootName = rootManifest?.name ?? 'root';
  const rootVersion = rootManifest?.version ?? '0.0.0';
  const nodes = new Map<string, LockfileNode>();
  const byName = new Map<string, string[]>();
  const descriptorToNodeId = new Map<string, string>();
  const workspaceNodeIds: string[] = [];

  const indexByName = (key: string, nodeId: string) => {
    const list = byName.get(key) ?? [];
    if (!list.includes(nodeId)) {
      list.push(nodeId);
      byName.set(key, list);
    }
  };

  nodes.set('', {
    id: '',
    name: rootName,
    version: rootVersion,
    edges: [],
  });

  // Register workspace manifests passed directly (for v1 or Berry without workspace entries)
  for (const [wsPath, wsManifest] of Object.entries(workspaceManifests)) {
    const cleanPath = wsPath.replace(/^\.\//, '');
    if (!cleanPath) continue;
    const name = wsManifest.name ?? path.posix.basename(cleanPath);
    const version = wsManifest.version ?? '0.0.0';
    nodes.set(cleanPath, {
      id: cleanPath,
      name,
      version,
      edges: [],
    });
    indexByName(name, cleanPath);
    workspaceNodeIds.push(cleanPath);
  }

  // First pass: create nodes from lockfile entries and index descriptor lookup keys
  const entryNodes: Array<{ entry: ParsedYarnEntry; nodeId: string }> = [];

  for (const entry of entries) {
    const firstDesc = entry.descriptors[0];
    if (!firstDesc) continue;
    const parsedDesc = parseYarnDescriptor(firstDesc);
    const resInfo = parseYarnBerryResolution(entry.resolution);

    if (resInfo.workspacePath !== undefined) {
      const wsId = resInfo.workspacePath;
      const wsName =
        wsId === ''
          ? rootName
          : (workspaceManifests[wsId]?.name ?? resInfo.name ?? parsedDesc.requestedName);
      const wsVersion =
        wsId === ''
          ? rootVersion
          : (workspaceManifests[wsId]?.version ?? entry.version ?? '0.0.0');

      if (!nodes.has(wsId)) {
        nodes.set(wsId, {
          id: wsId,
          name: wsName,
          version: wsVersion,
          edges: [],
        });
        if (wsId !== '') {
          indexByName(wsName, wsId);
          workspaceNodeIds.push(wsId);
        }
      }
      for (const d of entry.descriptors) {
        descriptorToNodeId.set(d, wsId);
      }
      entryNodes.push({ entry, nodeId: wsId });
      continue;
    }

    const realName = resInfo.name ?? parsedDesc.realName ?? parsedDesc.requestedName;
    const alias = parsedDesc.realName ? parsedDesc.requestedName : undefined;
    const nodeId = `${realName}@${entry.version}`;

    if (!nodes.has(nodeId)) {
      nodes.set(nodeId, {
        id: nodeId,
        name: realName,
        alias,
        version: entry.version,
        edges: [],
      });
      indexByName(realName, nodeId);
      if (alias) {
        indexByName(alias, nodeId);
      }
    } else if (alias) {
      const existing = nodes.get(nodeId)!;
      if (existing.alias === undefined && existing.name === realName) {
        existing.alias = alias;
        indexByName(alias, nodeId);
      }
    }

    for (const d of entry.descriptors) {
      descriptorToNodeId.set(d, nodeId);
      const info = parseYarnDescriptor(d);
      if (info.range.startsWith('npm:')) {
        descriptorToNodeId.set(`${info.requestedName}@${info.range.slice('npm:'.length)}`, nodeId);
      } else {
        descriptorToNodeId.set(`${info.requestedName}@npm:${info.range}`, nodeId);
      }
    }

    entryNodes.push({ entry, nodeId });
  }

  const resolveDepTarget = (depName: string, range: string): string | undefined => {
    const cleanRange = unquoteYarn(range);
    const candidates = [
      `${depName}@${cleanRange}`,
      `${depName}@npm:${cleanRange}`,
      cleanRange.startsWith('npm:') ? `${depName}@${cleanRange.slice('npm:'.length)}` : '',
    ].filter(Boolean);

    for (const cand of candidates) {
      const found = descriptorToNodeId.get(cand);
      if (found !== undefined) return found;
    }

    if (cleanRange.startsWith('workspace:')) {
      const wsSpec = cleanRange.slice('workspace:'.length).replace(/^\.\//, '');
      if (wsSpec === '.' || wsSpec === '') return '';
      if (nodes.has(wsSpec)) return wsSpec;
      const wsByName = byName.get(depName);
      if (wsByName && wsByName.length > 0) return wsByName[0];
    }

    // Fallback when a single version of depName is installed (e.g. "workspace:*" or bare match)
    const sameName = byName.get(depName);
    if (sameName && sameName.length === 1) {
      return sameName[0];
    }
    return undefined;
  };

  const wireManifestDeps = (nodeId: string, manifest: YarnManifestLike | undefined) => {
    const node = nodes.get(nodeId);
    if (!node || !manifest) return;
    const seen = new Set(node.edges.map((e) => e.name));
    const add = (deps: Record<string, string> | undefined, kind: DependencyKind) => {
      if (!deps) return;
      for (const [depName, range] of Object.entries(deps)) {
        if (seen.has(depName)) continue;
        const targetId = resolveDepTarget(depName, range);
        if (targetId !== undefined) {
          seen.add(depName);
          node.edges.push({
            name: depName,
            targetId,
            kind,
            versionRange: range,
          });
        }
      }
    };
    add(manifest.dependencies, 'prod');
    add(manifest.optionalDependencies, 'optional');
    add(manifest.peerDependencies, 'peer');
    if (nodeId === '') {
      add(manifest.devDependencies, 'dev');
    }
  };

  // Second pass: wire transitive edges from lockfile entries
  const rootKindsFromManifest = new Map<string, DependencyKind>();
  for (const [dep, kind] of [
    ...Object.entries(rootManifest?.dependencies ?? {}).map(([d]) => [d, 'prod'] as const),
    ...Object.entries(rootManifest?.optionalDependencies ?? {}).map(([d]) => [d, 'optional'] as const),
    ...Object.entries(rootManifest?.peerDependencies ?? {}).map(([d]) => [d, 'peer'] as const),
    ...Object.entries(rootManifest?.devDependencies ?? {}).map(([d]) => [d, 'dev'] as const),
  ]) {
    if (!rootKindsFromManifest.has(dep)) {
      rootKindsFromManifest.set(dep, kind);
    }
  }

  for (const { entry, nodeId } of entryNodes) {
    const node = nodes.get(nodeId);
    if (!node) continue;
    const seen = new Set(node.edges.map((e) => e.name));

    const addSection = (deps: Record<string, string>, baseKind: DependencyKind) => {
      for (const [depName, range] of Object.entries(deps)) {
        if (seen.has(depName)) continue;
        const targetId = resolveDepTarget(depName, range);
        if (targetId !== undefined) {
          seen.add(depName);
          const kind: DependencyKind =
            nodeId === '' && rootKindsFromManifest.has(depName)
              ? rootKindsFromManifest.get(depName)!
              : baseKind === 'prod' && entry.optionalMeta.has(depName)
                ? 'optional'
                : baseKind;
          node.edges.push({
            name: depName,
            targetId,
            kind,
            versionRange: range,
          });
        }
      }
    };

    addSection(entry.dependencies, 'prod');
    addSection(entry.optionalDependencies, 'optional');
    addSection(entry.peerDependencies, 'peer');
  }

  // Wire root and workspace manifest edges (primary source in Yarn v1; augments Berry dev/peer kinds)
  wireManifestDeps('', rootManifest);
  for (const [wsPath, wsManifest] of Object.entries(workspaceManifests)) {
    const cleanPath = wsPath.replace(/^\.\//, '');
    wireManifestDeps(cleanPath, wsManifest);
  }

  // Connect root to workspace nodes so transitive chains traverse workspaces
  const rootNode = nodes.get('')!;
  const rootSeen = new Set(rootNode.edges.map((e) => e.targetId));
  for (const wsId of workspaceNodeIds) {
    if (rootSeen.has(wsId)) continue;
    const wsNode = nodes.get(wsId);
    if (wsNode) {
      rootSeen.add(wsId);
      rootNode.edges.push({
        name: wsNode.name,
        targetId: wsId,
        kind: 'prod',
      });
    }
  }

  return {
    lockfileType: 'yarn',
    lockfileVersion,
    rootName,
    rootVersion,
    nodes,
    byName,
  };
}

async function discoverWorkspacePaths(cwd: string, patterns: string[]): Promise<Set<string>> {
  const includes: string[] = [];
  const excludes = new Set<string>();
  for (const pattern of patterns) {
    const clean = pattern.replace(/^!/, '').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!clean) continue;
    if (pattern.startsWith('!')) excludes.add(clean);
    else includes.push(clean);
  }

  const excludedTrees = [...excludes]
    .filter((pattern) => pattern.endsWith('/**'))
    .map((pattern) => pattern.slice(0, -2));
  function excludedTree(rel: string): boolean {
    return excludes.has('**') || excludedTrees.some((prefix) => rel.startsWith(prefix));
  }

  const paths = new Set<string>();
  function add(rel: string) {
    const parent = path.posix.dirname(rel);
    const siblings = parent === '.' ? '*' : `${parent}/*`;
    if (!excludes.has(rel) && !excludes.has(siblings)) paths.add(rel);
  }

  async function visit(dir: string, recursive: boolean): Promise<void> {
    const entries = await readdir(path.join(cwd, dir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === '.git') continue;
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      add(rel);
      if (recursive && !excludes.has(`${rel}/**`)) await visit(rel, true);
    }
  }

  for (const pattern of includes) {
    const glob = path.posix.basename(pattern);
    const parent = path.posix.dirname(pattern);
    if (excludedTree(pattern)) continue;
    if (glob === '*' || glob === '**') {
      await visit(parent === '.' ? '' : parent, glob === '**');
    } else {
      add(pattern);
    }
  }
  return paths;
}

/**
 * Load and parse `yarn.lock` (and root/workspace `package.json` manifests) from a project directory.
 */
export async function loadYarnLockfile(cwd: string): Promise<LockfileGraph> {
  const lockfilePath = path.join(cwd, 'yarn.lock');
  let rawLockText: string;
  try {
    rawLockText = await readFile(lockfilePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new Error(`No yarn.lock found in ${cwd}.`);
    }
    throw err;
  }

  let rootManifest: YarnManifestLike | undefined;
  try {
    const pkgText = await readFile(path.join(cwd, 'package.json'), 'utf8');
    rootManifest = JSON.parse(pkgText) as YarnManifestLike;
  } catch {
    // package.json is optional if lockfile already carries metadata
  }

  const workspaceManifests: Record<string, YarnManifestLike> = {};
  const patterns = Array.isArray(rootManifest?.workspaces)
    ? rootManifest.workspaces
    : (rootManifest?.workspaces?.packages ?? []);

  for (const rel of await discoverWorkspacePaths(cwd, patterns)) {
    try {
      const wsPkg = await readFile(path.join(cwd, rel, 'package.json'), 'utf8');
      workspaceManifests[rel] = JSON.parse(wsPkg) as YarnManifestLike;
    } catch {
      // Directories without a readable manifest are not workspaces.
    }
  }

  return parseYarnLockfile(rawLockText, rootManifest, workspaceManifests);
}
