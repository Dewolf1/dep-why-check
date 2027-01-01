import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { analyzeGraph } from '../src/analyzers/graph.js';
import { loadLockfile, parseNpmLockfile } from '../src/lockfile/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const expressDir = path.join(__dirname, 'fixtures', 'express-app');
const reactPeerDir = path.join(__dirname, 'fixtures', 'react-peer-app');
const workspacesDir = path.join(__dirname, 'fixtures', 'workspaces-app');

describe('lockfile + graph analyzer (real fixtures)', () => {
  it('traces transitive dependency chains back to root in express-app', async () => {
    const graph = await loadLockfile(expressDir);
    const analysis = analyzeGraph(graph, 'debug');

    expect(analysis.lockfileType).toBe('npm');
    expect(analysis.found).toBe(true);
    expect(analysis.instances).toHaveLength(1);
    expect(analysis.instances[0].isDirect).toBe(false);
    expect(analysis.instances[0].shortestChain.steps.map((s) => s.name)).toEqual([
      'express-app',
      'express',
      'debug',
    ]);
    expect(analysis.blastRadius.affectedRootDeps).toContain('express');
  });

  it('computes blast radius per instance for duplicate versions and npm: aliases in express-app', async () => {
    const graph = await loadLockfile(expressDir);
    const analysis = analyzeGraph(graph, 'ms');

    expect(analysis.found).toBe(true);
    expect(analysis.instances.length).toBeGreaterThanOrEqual(2);

    const hoisted = analysis.instances.find((i) => i.nodeId === 'node_modules/ms')!;
    expect(hoisted.blastRadius.directDependents).toEqual(['debug']);
    expect(hoisted.blastRadius.affectedRootDeps).toEqual(['express']);

    const aliased = analysis.instances.find((i) => i.nodeId === 'node_modules/my-ms')!;
    expect(aliased.isDirect).toBe(false);
    expect(aliased.alias).toBe('my-ms');
    expect(analysis.blastRadius.isDirectDependency).toBe(false);

    // Also resolvable by alias name, where it IS a direct dependency
    const byAlias = analyzeGraph(graph, 'my-ms');
    expect(byAlias.found).toBe(true);
    expect(byAlias.instances.map((i) => i.nodeId)).toEqual(['node_modules/my-ms']);
    expect(byAlias.instances[0].isDirect).toBe(true);
  });

  it('handles dev-only and optional dependencies in express-app', async () => {
    const graph = await loadLockfile(expressDir);

    const rimraf = analyzeGraph(graph, 'rimraf');
    expect(rimraf.found).toBe(true);
    expect(rimraf.instances[0].directKind).toBe('dev');
    expect(rimraf.instances[0].shortestChain.rootKind).toBe('dev');

    const fsevents = analyzeGraph(graph, 'fsevents');
    expect(fsevents.found).toBe(true);
    expect(fsevents.instances[0].directKind).toBe('optional');
    expect(fsevents.instances[0].shortestChain.rootKind).toBe('optional');
  });

  it('resolves peer dependents via nearest-ancestor lookup in react-peer-app', async () => {
    const graph = await loadLockfile(reactPeerDir);
    const analysis = analyzeGraph(graph, 'react');

    expect(analysis.found).toBe(true);
    expect(analysis.instances[0].isDirect).toBe(true);
    expect(analysis.blastRadius.requiredByPeer).toEqual(['react-dom']);
    expect(analysis.blastRadius.affectedRootDeps).toEqual([]);
    expect(analysis.blastRadius.peerAffectedRootDeps).toEqual(['react-dom']);
    expect(analysis.instances[0].dependents).toContainEqual(
      expect.objectContaining({
        name: 'react-dom',
        kind: 'peer',
        requiredByPeer: true,
      }),
    );
  });

  it('handles "link": true workspace entries in workspaces-app', async () => {
    const graph = await loadLockfile(workspacesDir);
    const ms = analyzeGraph(graph, 'ms');

    expect(ms.found).toBe(true);
    expect(ms.instances[0].shortestChain.steps.map((s) => s.name)).toEqual([
      'workspaces-app',
      '@ws/core',
      'ms',
    ]);

    const core = analyzeGraph(graph, '@ws/core');
    expect(core.found).toBe(true);
    expect(core.blastRadius.directDependents).toContain('@ws/cli');
  });

  it('returns clear not-found result when package is not in lockfile', async () => {
    const graph = await loadLockfile(expressDir);
    const analysis = analyzeGraph(graph, 'nonexistent-pkg');

    expect(analysis.found).toBe(false);
    expect(analysis.instances).toEqual([]);
  });

  it('resolves hoisted and nested dependencies from an npm v1 tree', () => {
    const graph = parseNpmLockfile(
      {
        name: 'legacy-app',
        lockfileVersion: 1,
        requires: true,
        dependencies: {
          shared: { version: '1.0.0' },
          app: { version: '2.0.0', requires: { shared: '^1' } },
          tool: {
            version: '3.0.0',
            dev: true,
            requires: { '@scope/plugin': '^1' },
            dependencies: {
              '@scope/plugin': {
                version: '1.2.0',
                dev: true,
                requires: { shared: '^2' },
                dependencies: { shared: { version: '2.1.0', dev: true } },
              },
            },
          },
        },
      },
      { dependencies: { app: '^2' }, devDependencies: { tool: '^3' } },
    );

    expect(graph.lockfileVersion).toBe(1);
    const { instances } = analyzeGraph(graph, 'shared');
    expect(instances).toHaveLength(2);
    const hoisted = instances.find((i) => i.version === '1.0.0')!;
    expect(hoisted.isDirect).toBe(false);
    expect(hoisted.shortestChain.steps.map((s) => s.name)).toEqual(['legacy-app', 'app', 'shared']);
    const nested = instances.find((i) => i.version === '2.1.0')!;
    expect(nested.nodeId).toBe('node_modules/tool/node_modules/@scope/plugin/node_modules/shared');
    expect(nested.shortestChain.rootKind).toBe('dev');
    expect(nested.blastRadius.affectedRootDeps).toEqual(['tool']);
  });

  it('preserves optional npm v1 aliases and their installed versions', () => {
    const graph = parseNpmLockfile(
      { lockfileVersion: 1, dependencies: { timer: { version: 'npm:ms@2.1.3', optional: true } } },
      { optionalDependencies: { timer: 'npm:ms@^2' } },
    );
    expect(analyzeGraph(graph, 'timer').instances[0]).toMatchObject({
      alias: 'timer',
      version: '2.1.3',
      directKind: 'optional',
    });
    expect(analyzeGraph(graph, 'ms').found).toBe(true);
  });

  it('keeps npm v1 edges without guessing direct dependencies when package.json is absent', () => {
    const graph = parseNpmLockfile({
      lockfileVersion: 1,
      dependencies: {
        parent: { version: '1.0.0', requires: { child: '^2' } },
        child: { version: '2.0.0' },
      },
    });
    expect(graph.nodes.get('')!.edges).toEqual([]);
    expect(analyzeGraph(graph, 'child').blastRadius.directDependents).toEqual(['parent']);
  });

  it('breaks ties deterministically (alphabetically) for equal-length paths', () => {
    const graph = parseNpmLockfile({
      name: 'tie-app',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'tie-app', version: '1.0.0', dependencies: { 'beta-parent': '1.0.0', 'alpha-parent': '1.0.0' } },
        'node_modules/alpha-parent': { version: '1.0.0', dependencies: { 'tie-pkg': '1.0.0' } },
        'node_modules/beta-parent': { version: '1.0.0', dependencies: { 'tie-pkg': '1.0.0' } },
        'node_modules/tie-pkg': { version: '1.0.0' },
      },
    });
    const analysis = analyzeGraph(graph, 'tie-pkg');
    expect(analysis.instances[0].shortestChain.steps.map((s) => s.name)).toEqual([
      'tie-app',
      'alpha-parent',
      'tie-pkg',
    ]);
  });

  it('terminates cleanly on dependency cycles', () => {
    const graph = parseNpmLockfile({
      name: 'cycle-app',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'cycle-app', version: '1.0.0', dependencies: { 'cycle-a': '1.0.0' } },
        'node_modules/cycle-a': { version: '1.0.0', dependencies: { 'cycle-b': '1.0.0' } },
        'node_modules/cycle-b': { version: '1.0.0', dependencies: { 'cycle-a': '1.0.0' } },
      },
    });
    const analysis = analyzeGraph(graph, 'cycle-b');
    expect(analysis.found).toBe(true);
    expect(analysis.instances[0].shortestChain.steps.map((s) => s.name)).toEqual([
      'cycle-app',
      'cycle-a',
      'cycle-b',
    ]);
  });

  it('splits peer-only affectedRootDeps from non-peer affectedRootDeps', () => {
    const graph = parseNpmLockfile({
      name: 'peer-split-app',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'peer-split-app',
          version: '1.0.0',
          dependencies: { 'express-session': '1.0.0' },
          devDependencies: { 'connect-redis': '1.0.0' },
        },
        'node_modules/connect-redis': {
          version: '1.0.0',
          dev: true,
          peerDependencies: { 'express-session': '^1.0.0' },
        },
        'node_modules/express-session': {
          version: '1.0.0',
          dependencies: { ms: '2.0.0' },
        },
        'node_modules/ms': { version: '2.0.0' },
      },
    });
    const analysis = analyzeGraph(graph, 'ms');
    expect(analysis.blastRadius.affectedRootDeps).toEqual(['express-session']);
    expect(analysis.blastRadius.peerAffectedRootDeps).toEqual(['connect-redis']);
  });

  it('enumerates every simple chain with allPaths, and none by default', () => {
    const graph = parseNpmLockfile({
      name: 'tie-app',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'tie-app', version: '1.0.0', dependencies: { 'beta-parent': '1.0.0', 'alpha-parent': '1.0.0' } },
        'node_modules/alpha-parent': { version: '1.0.0', dependencies: { 'tie-pkg': '1.0.0' } },
        'node_modules/beta-parent': { version: '1.0.0', dependencies: { 'tie-pkg': '1.0.0' } },
        'node_modules/tie-pkg': { version: '1.0.0' },
      },
    });

    expect(analyzeGraph(graph, 'tie-pkg').instances[0].allChains).toBeUndefined();

    const analysis = analyzeGraph(graph, 'tie-pkg', { allPaths: true });
    expect(analysis.instances[0].allChains?.map((c) => c.steps.map((s) => s.name))).toEqual([
      ['tie-app', 'alpha-parent', 'tie-pkg'],
      ['tie-app', 'beta-parent', 'tie-pkg'],
    ]);
    expect(analysis.instances[0].allChains?.every((c) => c.rootKind === 'prod')).toBe(true);
  });

  it('allPaths stays cycle-safe and falls back when no route to root exists', () => {
    const cyclic = parseNpmLockfile({
      name: 'cycle-app',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'cycle-app', version: '1.0.0', dependencies: { 'cycle-a': '1.0.0' } },
        'node_modules/cycle-a': { version: '1.0.0', dependencies: { 'cycle-b': '1.0.0' } },
        'node_modules/cycle-b': { version: '1.0.0', dependencies: { 'cycle-a': '1.0.0' } },
      },
    });
    const cyclicAnalysis = analyzeGraph(cyclic, 'cycle-b', { allPaths: true });
    expect(cyclicAnalysis.instances[0].allChains?.map((c) => c.steps.map((s) => s.name))).toEqual([
      ['cycle-app', 'cycle-a', 'cycle-b'],
    ]);

    const orphaned = parseNpmLockfile({
      name: 'orphan-app',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'orphan-app', version: '1.0.0', dependencies: {} },
        'node_modules/orphan-pkg': { version: '1.0.0' },
      },
    });
    const orphanAnalysis = analyzeGraph(orphaned, 'orphan-pkg', { allPaths: true });
    expect(orphanAnalysis.instances[0].allChains).toEqual([orphanAnalysis.instances[0].shortestChain]);
  });

  it('caps enumerated chains at 100 per instance', () => {
    // 10 layers of 2 fully-connected nodes between root and tie-pkg give
    // 2^10 = 1024 simple paths; enumeration must stop at the cap.
    const packages: Record<
      string,
      { name?: string; version: string; dependencies?: Record<string, string> }
    > = {};
    const layerNames = (layer: number) => [`a${layer}`, `b${layer}`];
    packages[''] = {
      name: 'cap-app',
      version: '1.0.0',
      dependencies: Object.fromEntries(layerNames(0).map((n) => [n, '1.0.0'])),
    };
    for (let layer = 0; layer < 10; layer++) {
      const next = layer < 9 ? layerNames(layer + 1) : ['tie-pkg'];
      for (const name of layerNames(layer)) {
        packages[`node_modules/${name}`] = {
          version: '1.0.0',
          dependencies: Object.fromEntries(next.map((n) => [n, '1.0.0'])),
        };
      }
    }
    packages['node_modules/tie-pkg'] = { version: '1.0.0' };
    const graph = parseNpmLockfile({ name: 'cap-app', version: '1.0.0', lockfileVersion: 3, packages });
    const analysis = analyzeGraph(graph, 'tie-pkg', { allPaths: true });
    expect(analysis.instances[0].allChains).toHaveLength(100);
  });
});

describe('npm: aliases declared by transitive dependencies', () => {
  it('resolves a nested alias edge to the nested package and records alias info (v3)', () => {
    const graph = parseNpmLockfile({
      name: 'nested-alias-app',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'nested-alias-app',
          version: '1.0.0',
          dependencies: { 'pkg-a': '^1.0.0' },
        },
        'node_modules/pkg-a': {
          version: '1.0.0',
          dependencies: { 'my-ms': 'npm:ms@^2.0.0' },
        },
        'node_modules/pkg-a/node_modules/my-ms': { name: 'ms', version: '2.1.3' },
      },
    });

    const pkgA = graph.nodes.get('node_modules/pkg-a')!;
    expect(pkgA.edges).toContainEqual({
      name: 'my-ms',
      targetId: 'node_modules/pkg-a/node_modules/my-ms',
      kind: 'prod',
      versionRange: 'npm:ms@^2.0.0',
    });

    const aliased = graph.nodes.get('node_modules/pkg-a/node_modules/my-ms')!;
    expect(aliased.name).toBe('ms');
    expect(aliased.alias).toBe('my-ms');
    expect(graph.byName.get('ms')).toEqual(['node_modules/pkg-a/node_modules/my-ms']);
    expect(graph.byName.get('my-ms')).toEqual(['node_modules/pkg-a/node_modules/my-ms']);

    const analysis = analyzeGraph(graph, 'ms');
    expect(analysis.found).toBe(true);
    expect(analysis.instances.map((i) => i.nodeId)).toEqual([
      'node_modules/pkg-a/node_modules/my-ms',
    ]);
    expect(analysis.instances[0].isDirect).toBe(false);
    expect(analysis.instances[0].alias).toBe('my-ms');
    expect(analysis.instances[0].shortestChain.steps.map((s) => s.name)).toEqual([
      'nested-alias-app',
      'pkg-a',
      'ms',
    ]);
    expect(analysis.instances[0].shortestChain.steps[1].kind).toBe('prod');
    expect(analysis.instances[0].shortestChain.steps[2].alias).toBe('my-ms');
    expect(analysis.instances[0].dependents).toContainEqual(
      expect.objectContaining({ nodeId: 'node_modules/pkg-a', name: 'pkg-a', kind: 'prod' }),
    );
    expect(analysis.blastRadius.affectedRootDeps).toEqual(['pkg-a']);
  });

  it('resolves a hoisted alias declared by a transitive dependency (v3)', () => {
    const graph = parseNpmLockfile({
      name: 'hoisted-alias-app',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'hoisted-alias-app',
          version: '1.0.0',
          dependencies: { 'pkg-a': '^1.0.0' },
        },
        'node_modules/pkg-a': {
          version: '1.0.0',
          dependencies: { 'my-ms': 'npm:ms@^2.0.0' },
        },
        'node_modules/my-ms': { name: 'ms', version: '2.1.3' },
      },
    });

    expect(graph.nodes.get('node_modules/pkg-a')!.edges).toContainEqual({
      name: 'my-ms',
      targetId: 'node_modules/my-ms',
      kind: 'prod',
      versionRange: 'npm:ms@^2.0.0',
    });

    const analysis = analyzeGraph(graph, 'ms');
    expect(analysis.instances.map((i) => i.nodeId)).toEqual(['node_modules/my-ms']);
    expect(analysis.instances[0].shortestChain.steps.map((s) => s.name)).toEqual([
      'hoisted-alias-app',
      'pkg-a',
      'ms',
    ]);
  });

  it('infers alias metadata from the npm: spec when a v2 package entry omits name', () => {
    const graph = parseNpmLockfile({
      name: 'alias-v2-app',
      version: '1.0.0',
      lockfileVersion: 2,
      requires: true,
      packages: {
        '': { name: 'alias-v2-app', version: '1.0.0', dependencies: { 'pkg-a': '^1.0.0' } },
        'node_modules/pkg-a': {
          version: '1.0.0',
          dependencies: { 'my-ms': 'npm:ms@2.0.0' },
        },
        'node_modules/pkg-a/node_modules/my-ms': {
          version: '2.0.0',
          resolved: 'https://registry.npmjs.org/ms/-/ms-2.0.0.tgz',
        },
      },
      dependencies: {
        'pkg-a': {
          version: '1.0.0',
          requires: { 'my-ms': 'npm:ms@2.0.0' },
          dependencies: {
            'my-ms': {
              version: 'npm:ms@2.0.0',
              resolved: 'https://registry.npmjs.org/ms/-/ms-2.0.0.tgz',
            },
          },
        },
      },
    });

    const aliased = graph.nodes.get('node_modules/pkg-a/node_modules/my-ms')!;
    expect(aliased.name).toBe('ms');
    expect(aliased.alias).toBe('my-ms');
    expect(graph.byName.get('ms')).toEqual(['node_modules/pkg-a/node_modules/my-ms']);
    expect(graph.byName.get('my-ms')).toEqual(['node_modules/pkg-a/node_modules/my-ms']);

    const analysis = analyzeGraph(graph, 'ms');
    expect(analysis.found).toBe(true);
    expect(analysis.instances[0].shortestChain.steps.map((s) => s.name)).toEqual([
      'alias-v2-app',
      'pkg-a',
      'ms',
    ]);
  });

  it('prefers the nearest nested alias over a hoisted copy and keeps both indexed', () => {
    const graph = parseNpmLockfile({
      name: 'deep-alias-app',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'deep-alias-app', version: '1.0.0', dependencies: { 'pkg-a': '^1.0.0' } },
        'node_modules/pkg-a': { version: '1.0.0', dependencies: { 'pkg-b': '^1.0.0' } },
        'node_modules/pkg-a/node_modules/pkg-b': {
          version: '1.0.0',
          dependencies: { 'my-ms': 'npm:ms@^2.0.0' },
        },
        // Nested alias hoisted to pkg-a's node_modules, without a `name` field.
        'node_modules/pkg-a/node_modules/my-ms': { version: '2.1.3' },
        // Same alias hoisted at the root as well.
        'node_modules/my-ms': { name: 'ms', version: '2.0.0' },
      },
    });

    const pkgB = graph.nodes.get('node_modules/pkg-a/node_modules/pkg-b')!;
    expect(pkgB.edges).toContainEqual({
      name: 'my-ms',
      targetId: 'node_modules/pkg-a/node_modules/my-ms',
      kind: 'prod',
      versionRange: 'npm:ms@^2.0.0',
    });

    const nested = graph.nodes.get('node_modules/pkg-a/node_modules/my-ms')!;
    expect(nested.name).toBe('ms');
    expect(nested.alias).toBe('my-ms');
    expect([...(graph.byName.get('ms') ?? [])].sort()).toEqual([
      'node_modules/my-ms',
      'node_modules/pkg-a/node_modules/my-ms',
    ]);

    const analysis = analyzeGraph(graph, 'ms');
    expect(analysis.instances.map((i) => i.nodeId).sort()).toEqual([
      'node_modules/my-ms',
      'node_modules/pkg-a/node_modules/my-ms',
    ]);
    const nestedInstance = analysis.instances.find(
      (i) => i.nodeId === 'node_modules/pkg-a/node_modules/my-ms',
    )!;
    expect(nestedInstance.shortestChain.steps.map((s) => s.name)).toEqual([
      'deep-alias-app',
      'pkg-a',
      'pkg-b',
      'ms',
    ]);
  });
});
