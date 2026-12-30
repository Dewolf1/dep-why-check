import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { DependencyEdge, DependencyKind, LockfileGraph, LockfileNode } from '../types.js';

interface PnpmImporterDepEntry {
  specifier?: string;
  version?: string;
}

interface PnpmImporterRaw {
  dependencies?: Record<string, string | PnpmImporterDepEntry>;
  devDependencies?: Record<string, string | PnpmImporterDepEntry>;
  optionalDependencies?: Record<string, string | PnpmImporterDepEntry>;
  peerDependencies?: Record<string, string | PnpmImporterDepEntry>;
}

interface PnpmPackageRaw {
  name?: string;
  version?: string;
  dev?: boolean;
  optional?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface PnpmSnapshotRaw {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

interface PnpmLockfileRaw {
  lockfileVersion?: string | number;
  importers?: Record<string, PnpmImporterRaw>;
  dependencies?: Record<string, string | PnpmImporterDepEntry>;
  devDependencies?: Record<string, string | PnpmImporterDepEntry>;
  optionalDependencies?: Record<string, string | PnpmImporterDepEntry>;
  peerDependencies?: Record<string, string | PnpmImporterDepEntry>;
  packages?: Record<string, PnpmPackageRaw>;
  snapshots?: Record<string, PnpmSnapshotRaw>;
}

interface YamlLine {
  indent: number;
  text: string;
}

/**
 * Strip unquoted YAML comments while preserving `#` inside single/double quotes.
 */
function stripYamlComment(line: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i++;
        } else {
          quote = null;
        }
      }
    } else if (quote === '"') {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        quote = null;
      }
    } else {
      if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t');
  }
  return trimmed;
}

function splitTopLevelFlow(inner: string): string[] {
  const items: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (quote === "'" && ch === "'") {
        if (inner[i + 1] === "'") {
          current += inner[++i];
        } else {
          quote = null;
        }
      } else if (quote === '"' && ch === '\\') {
        if (i + 1 < inner.length) current += inner[++i];
      } else if (quote === '"' && ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === '{' || ch === '[') {
      depth++;
      current += ch;
    } else if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === ',' && depth === 0) {
      if (current.trim()) items.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function splitMappingEntry(text: string): { key: string; value?: string } | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith("'") || trimmed.startsWith('"')) {
    const quote = trimmed[0];
    let i = 1;
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (quote === "'" && ch === "'") {
        if (trimmed[i + 1] === "'") {
          i += 2;
          continue;
        }
        break;
      }
      if (quote === '"' && ch === '\\') {
        i += 2;
        continue;
      }
      if (quote === '"' && ch === '"') {
        break;
      }
      i++;
    }
    if (i >= trimmed.length) return undefined;
    const key = unquoteScalar(trimmed.slice(0, i + 1));
    const rest = trimmed.slice(i + 1).trimStart();
    if (!rest.startsWith(':')) return undefined;
    const afterColon = rest.slice(1).trim();
    return afterColon ? { key, value: afterColon } : { key };
  }

  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === ':' && (i + 1 === trimmed.length || trimmed[i + 1] === ' ' || trimmed[i + 1] === '\t')) {
      const key = trimmed.slice(0, i).trim();
      const afterColon = trimmed.slice(i + 1).trim();
      return afterColon ? { key, value: afterColon } : { key };
    }
  }
  return undefined;
}

function parseScalarOrFlow(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === '{}' ) return {};
  if (trimmed === '[]') return [];
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    if (!inner) return obj;
    for (const part of splitTopLevelFlow(inner)) {
      const entry = splitMappingEntry(part);
      if (entry) {
        obj[entry.key] = entry.value !== undefined ? parseScalarOrFlow(entry.value) : null;
      }
    }
    return obj;
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelFlow(inner).map((item) => parseScalarOrFlow(item));
  }
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return unquoteScalar(trimmed);
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

/**
 * Lightweight, dependency-free YAML parser covering the block/flow subset used in `pnpm-lock.yaml`.
 */
export function parsePnpmYaml(text: string): unknown {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines: YamlLine[] = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const stripped = stripYamlComment(rawLine);
    const trimmed = stripped.trim();
    if (!trimmed || trimmed === '---' || trimmed === '...') continue;
    const indent = stripped.length - stripped.trimStart().length;
    lines.push({ indent, text: trimmed });
  }

  if (lines.length === 0) return {};

  let idx = 0;

  const parseBlock = (minIndent: number): unknown => {
    if (idx >= lines.length) return {};
    const first = lines[idx];
    if (first.indent < minIndent) return {};

    if (first.text === '-' || first.text.startsWith('- ')) {
      const listIndent = first.indent;
      const arr: unknown[] = [];
      while (idx < lines.length && lines[idx].indent === listIndent) {
        const line = lines[idx];
        if (line.text !== '-' && !line.text.startsWith('- ')) break;
        const itemText = line.text === '-' ? '' : line.text.slice(2).trim();
        idx++;
        if (!itemText) {
          arr.push(idx < lines.length && lines[idx].indent > listIndent ? parseBlock(listIndent + 1) : null);
          continue;
        }
        const entry = splitMappingEntry(itemText);
        if (entry) {
          const obj: Record<string, unknown> = {};
          obj[entry.key] =
            entry.value !== undefined
              ? parseScalarOrFlow(entry.value)
              : idx < lines.length && lines[idx].indent > listIndent
                ? parseBlock(listIndent + 1)
                : {};
          if (idx < lines.length && lines[idx].indent > listIndent) {
            const extra = parseBlock(listIndent + 1);
            if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
              Object.assign(obj, extra);
            }
          }
          arr.push(obj);
        } else {
          arr.push(parseScalarOrFlow(itemText));
        }
      }
      return arr;
    }

    const mapIndent = first.indent;
    const obj: Record<string, unknown> = {};
    while (idx < lines.length && lines[idx].indent === mapIndent) {
      const line = lines[idx];
      if (line.text === '-' || line.text.startsWith('- ')) break;
      const entry = splitMappingEntry(line.text);
      if (!entry) {
        idx++;
        continue;
      }
      idx++;
      if (entry.value !== undefined) {
        obj[entry.key] = parseScalarOrFlow(entry.value);
      } else if (idx < lines.length && lines[idx].indent > mapIndent) {
        obj[entry.key] = parseBlock(mapIndent + 1);
      } else {
        obj[entry.key] = {};
      }
    }
    return obj;
  };

  return parseBlock(0);
}

/**
 * Strip pnpm peer-dependency suffixes such as `(react@18.2.0)` or v5 `_peer@1.0.0`.
 */
export function stripPnpmPeerSuffix(spec: string): string {
  const parenIdx = spec.indexOf('(');
  const withoutParens = parenIdx !== -1 ? spec.slice(0, parenIdx) : spec;
  const underscoreIdx = withoutParens.indexOf('_');
  return underscoreIdx !== -1 ? withoutParens.slice(0, underscoreIdx) : withoutParens;
}

/**
 * Parse a pnpm `packages:` or `snapshots:` key into package name and bare version.
 * Supports v6/v9 (`lodash@4.17.21`, `/@babel/core@7.24.0(a@1)`) and v5 (`/lodash/4.17.21`).
 */
export function parsePnpmPackageKey(key: string): { name: string; version: string } {
  const strippedLeading = key.startsWith('/') ? key.slice(1) : key;
  const nameStart = strippedLeading.startsWith('@') ? strippedLeading.indexOf('/') + 1 : 0;
  const separator = strippedLeading.slice(nameStart).search(/[@/]/);
  if (separator === -1) return { name: strippedLeading, version: '0.0.0' };

  const versionIdx = nameStart + separator;
  return {
    name: strippedLeading.slice(0, versionIdx),
    version: stripPnpmPeerSuffix(strippedLeading.slice(versionIdx + 1)) || '0.0.0',
  };
}

/**
 * Parse an `npm:` alias inside a pnpm version field, e.g. `npm:ms@2.1.2` or `npm:@scope/pkg@1.0.0(p@1)`.
 */
export function parsePnpmNpmAlias(
  spec: string | undefined,
): { name: string; versionSpec: string } | undefined {
  if (!spec || !spec.startsWith('npm:')) return undefined;
  const rest = spec.slice('npm:'.length);
  const parenIdx = rest.indexOf('(');
  const beforeParen = parenIdx !== -1 ? rest.slice(0, parenIdx) : rest;
  const atIdx = beforeParen.lastIndexOf('@');
  if (atIdx > 0) {
    return {
      name: rest.slice(0, atIdx),
      versionSpec: rest.slice(atIdx + 1) || '0.0.0',
    };
  }
  return undefined;
}

function normalizePosixRel(fromDir: string, relTarget: string): string {
  const joined =
    fromDir === '.' || fromDir === ''
      ? relTarget
      : path.posix.normalize(path.posix.join(fromDir, relTarget));
  return joined === '.' ? '' : joined.replace(/^\.\//, '');
}

/**
 * Parse a `pnpm-lock.yaml` object into a normalized `LockfileGraph`.
 */
export function parsePnpmLockfile(
  rawLockfile: unknown,
  rootManifest?: { name?: string; version?: string },
  workspaceManifests: Record<string, { name?: string; version?: string }> = {},
): LockfileGraph {
  const raw = rawLockfile as PnpmLockfileRaw;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid pnpm-lock.yaml: expected a YAML mapping.');
  }

  if (raw.lockfileVersion === undefined || raw.lockfileVersion === null) {
    throw new Error('Invalid pnpm-lock.yaml: missing "lockfileVersion".');
  }
  const lockfileVersion = Number.parseFloat(String(raw.lockfileVersion));
  if (!Number.isFinite(lockfileVersion) || lockfileVersion < 5) {
    throw new Error(
      `Unsupported pnpm-lock.yaml lockfileVersion (${String(raw.lockfileVersion)}). Supported versions start at 5.x.`,
    );
  }

  const nodes = new Map<string, LockfileNode>();
  const byName = new Map<string, string[]>();

  const indexByName = (key: string, nodeId: string) => {
    const list = byName.get(key) ?? [];
    if (!list.includes(nodeId)) {
      list.push(nodeId);
      byName.set(key, list);
    }
  };

  const rootName = rootManifest?.name ?? 'root';
  const rootVersion = rootManifest?.version ?? '0.0.0';

  const importers: Record<string, PnpmImporterRaw> =
    raw.importers && typeof raw.importers === 'object'
      ? raw.importers
      : {
          '.': {
            dependencies: raw.dependencies,
            devDependencies: raw.devDependencies,
            optionalDependencies: raw.optionalDependencies,
            peerDependencies: raw.peerDependencies,
          },
        };

  // Discover workspace names from root link: specs if package.json wasn't read
  const inferredWsNames = new Map<string, string>();
  for (const [impId, imp] of Object.entries(importers)) {
    if (!imp || typeof imp !== 'object') continue;
    for (const section of [
      imp.dependencies,
      imp.devDependencies,
      imp.optionalDependencies,
      imp.peerDependencies,
    ]) {
      if (!section) continue;
      for (const [depName, specRaw] of Object.entries(section)) {
        const ver = typeof specRaw === 'string' ? specRaw : specRaw?.version;
        if (ver?.startsWith('link:')) {
          const target = normalizePosixRel(impId, ver.slice('link:'.length));
          if (target && !inferredWsNames.has(target)) {
            inferredWsNames.set(target, depName);
          }
        }
      }
    }
  }

  // Create root and workspace importer nodes
  const workspaceNodeIds: string[] = [];
  if (!importers['.']) {
    nodes.set('', {
      id: '',
      name: rootName,
      version: rootVersion,
      edges: [],
    });
  }

  for (const [impId] of Object.entries(importers)) {
    const isRoot = impId === '.';
    const nodeId = isRoot ? '' : impId.replace(/^\.\//, '');
    const wsManifest = workspaceManifests[nodeId];
    const name = isRoot
      ? rootName
      : (wsManifest?.name ?? inferredWsNames.get(nodeId) ?? path.posix.basename(nodeId));
    const version = isRoot ? rootVersion : (wsManifest?.version ?? '0.0.0');

    nodes.set(nodeId, {
      id: nodeId,
      name,
      version,
      edges: [],
    });

    if (!isRoot) {
      indexByName(name, nodeId);
      workspaceNodeIds.push(nodeId);
    }
  }

  const packagesMap = raw.packages && typeof raw.packages === 'object' ? raw.packages : {};
  const snapshotsMap = raw.snapshots && typeof raw.snapshots === 'object' ? raw.snapshots : {};
  const hasSnapshots = Object.keys(snapshotsMap).length > 0;

  // Map normalized package key ("name@version") -> base package metadata (for v9 peerDependencies, dev, optional)
  const pkgMetaByBaseKey = new Map<string, PnpmPackageRaw>();
  for (const [pkgKey, entry] of Object.entries(packagesMap)) {
    if (!entry || typeof entry !== 'object') continue;
    const parsed = parsePnpmPackageKey(pkgKey);
    const bareVer = stripPnpmPeerSuffix(parsed.version);
    pkgMetaByBaseKey.set(`${parsed.name}@${bareVer}`, entry);
    pkgMetaByBaseKey.set(pkgKey, entry);
  }

  // Create nodes for all installed graph entries (snapshots in v9, packages in v5/v6)
  const graphSource: Record<string, PnpmPackageRaw | PnpmSnapshotRaw> = hasSnapshots
    ? snapshotsMap
    : packagesMap;

  for (const [rawKey, entry] of Object.entries(graphSource)) {
    if (!entry || typeof entry !== 'object') continue;
    const pkgEntry = entry as PnpmPackageRaw;
    const parsed = parsePnpmPackageKey(rawKey);
    const meta = pkgMetaByBaseKey.get(`${parsed.name}@${stripPnpmPeerSuffix(parsed.version)}`);
    const name = pkgEntry.name ?? meta?.name ?? parsed.name;
    const version = pkgEntry.version ?? meta?.version ?? parsed.version;

    nodes.set(rawKey, {
      id: rawKey,
      name,
      version,
      dev: pkgEntry.dev ?? meta?.dev,
      optional: pkgEntry.optional ?? meta?.optional,
      edges: [],
    });
    indexByName(name, rawKey);
  }

  // Resolve a dependency declared by a parent importer or snapshot/package node
  const resolveTargetId = (
    parentImporterDir: string | undefined,
    depName: string,
    versionSpec: string,
  ): { targetId: string; aliasRealName?: string } | undefined => {
    if (versionSpec.startsWith('link:')) {
      const target = normalizePosixRel(parentImporterDir ?? '.', versionSpec.slice('link:'.length));
      return nodes.has(target) ? { targetId: target } : undefined;
    }

    const npmAlias = parsePnpmNpmAlias(versionSpec);
    const lookupName = npmAlias ? npmAlias.name : depName;
    const lookupVer = npmAlias ? npmAlias.versionSpec : versionSpec;

    const bareVer = stripPnpmPeerSuffix(lookupVer);
    const candidates = [
      `${lookupName}@${lookupVer}`,
      `/${lookupName}@${lookupVer}`,
      `${lookupName}@${bareVer}`,
      `/${lookupName}@${bareVer}`,
      `/${lookupName}/${lookupVer}`,
      `${lookupName}/${lookupVer}`,
      `/${lookupName}/${bareVer}`,
      lookupVer,
    ];

    for (const candidate of candidates) {
      if (nodes.has(candidate)) {
        return {
          targetId: candidate,
          aliasRealName: npmAlias && npmAlias.name !== depName ? npmAlias.name : undefined,
        };
      }
    }

    // Fallback: match by package name and stripped version across parsed nodes
    const sameNameIds = byName.get(lookupName);
    if (sameNameIds) {
      const exact = sameNameIds.find((id) => nodes.get(id)?.version === bareVer);
      if (exact) {
        return {
          targetId: exact,
          aliasRealName: npmAlias && npmAlias.name !== depName ? npmAlias.name : undefined,
        };
      }
      if (sameNameIds.length === 1) {
        return {
          targetId: sameNameIds[0],
          aliasRealName: npmAlias && npmAlias.name !== depName ? npmAlias.name : undefined,
        };
      }
    }

    return undefined;
  };

  const recordAlias = (targetId: string, aliasName: string, realName: string) => {
    const target = nodes.get(targetId);
    if (!target || target.alias !== undefined) return;
    target.name = realName;
    target.alias = aliasName;
    indexByName(realName, targetId);
    indexByName(aliasName, targetId);
  };

  // Wire importer edges
  for (const [impId, imp] of Object.entries(importers)) {
    if (!imp || typeof imp !== 'object') continue;
    const nodeId = impId === '.' ? '' : impId.replace(/^\.\//, '');
    const node = nodes.get(nodeId);
    if (!node) continue;

    const seenDeps = new Set<string>();
    const addImporterEdges = (
      deps: Record<string, string | PnpmImporterDepEntry> | undefined,
      kind: DependencyKind,
    ) => {
      if (!deps || typeof deps !== 'object') return;
      for (const [depName, specRaw] of Object.entries(deps)) {
        if (seenDeps.has(depName)) continue;
        const versionSpec = typeof specRaw === 'string' ? specRaw : specRaw?.version;
        const versionRange = typeof specRaw === 'string' ? specRaw : specRaw?.specifier;
        if (!versionSpec) continue;

        const resolved = resolveTargetId(impId, depName, versionSpec);
        if (resolved) {
          seenDeps.add(depName);
          if (resolved.aliasRealName) {
            recordAlias(resolved.targetId, depName, resolved.aliasRealName);
          }
          node.edges.push({
            name: depName,
            targetId: resolved.targetId,
            kind,
            versionRange,
          });
        }
      }
    };

    addImporterEdges(imp.dependencies, 'prod');
    addImporterEdges(imp.optionalDependencies, 'optional');
    addImporterEdges(imp.peerDependencies, 'peer');
    addImporterEdges(imp.devDependencies, 'dev');

    if (nodeId === '') {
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

  // Wire transitive package / snapshot edges
  for (const [rawKey, entry] of Object.entries(graphSource)) {
    const node = nodes.get(rawKey);
    if (!node || !entry || typeof entry !== 'object') continue;

    const pkgEntry = entry as PnpmPackageRaw;
    const parsed = parsePnpmPackageKey(rawKey);
    const meta = pkgMetaByBaseKey.get(`${parsed.name}@${stripPnpmPeerSuffix(parsed.version)}`);
    const peerNames = new Set(Object.keys(meta?.peerDependencies ?? pkgEntry.peerDependencies ?? {}));

    const seenDeps = new Set<string>();
    const addPkgEdges = (deps: Record<string, string> | undefined, defaultKind: DependencyKind) => {
      if (!deps || typeof deps !== 'object') return;
      for (const [depName, versionSpec] of Object.entries(deps)) {
        if (seenDeps.has(depName) || typeof versionSpec !== 'string') continue;
        const resolved = resolveTargetId(undefined, depName, versionSpec);
        if (resolved) {
          seenDeps.add(depName);
          if (resolved.aliasRealName) {
            recordAlias(resolved.targetId, depName, resolved.aliasRealName);
          }
          const kind: DependencyKind =
            defaultKind === 'prod' && peerNames.has(depName) ? 'peer' : defaultKind;
          node.edges.push({
            name: depName,
            targetId: resolved.targetId,
            kind,
            versionRange: versionSpec,
          });
        }
      }
    };

    addPkgEdges(pkgEntry.dependencies, 'prod');
    addPkgEdges(pkgEntry.optionalDependencies, 'optional');
    addPkgEdges(pkgEntry.peerDependencies, 'peer');
  }

  return {
    lockfileType: 'pnpm',
    lockfileVersion,
    rootName,
    rootVersion,
    nodes,
    byName,
  };
}

/**
 * Load and parse `pnpm-lock.yaml` (and optional root/workspace `package.json`) from a project directory.
 */
export async function loadPnpmLockfile(cwd: string): Promise<LockfileGraph> {
  const lockfilePath = path.join(cwd, 'pnpm-lock.yaml');
  let rawLockText: string;
  try {
    rawLockText = await readFile(lockfilePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new Error(`No pnpm-lock.yaml found in ${cwd}.`);
    }
    throw err;
  }

  let rootManifest: { name?: string; version?: string } | undefined;
  try {
    const pkgText = await readFile(path.join(cwd, 'package.json'), 'utf8');
    rootManifest = JSON.parse(pkgText) as { name?: string; version?: string };
  } catch {
    // package.json is optional
  }

  const parsedYaml = parsePnpmYaml(rawLockText);
  const workspaceManifests: Record<string, { name?: string; version?: string }> = {};
  if (parsedYaml && typeof parsedYaml === 'object' && !Array.isArray(parsedYaml)) {
    const importers = (parsedYaml as PnpmLockfileRaw).importers;
    if (importers && typeof importers === 'object') {
      for (const impId of Object.keys(importers)) {
        if (impId === '.') continue;
        const rel = impId.replace(/^\.\//, '');
        try {
          const wsPkg = await readFile(path.join(cwd, ...rel.split('/'), 'package.json'), 'utf8');
          workspaceManifests[rel] = JSON.parse(wsPkg) as { name?: string; version?: string };
        } catch {
          // workspace package.json is optional
        }
      }
    }
  }

  return parsePnpmLockfile(parsedYaml, rootManifest, workspaceManifests);
}
