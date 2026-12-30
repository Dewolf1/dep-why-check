import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeGraph } from '../src/analyzers/graph.js';
import {
  loadLockfile,
  loadPnpmLockfile,
  parsePnpmLockfile,
  parsePnpmPackageKey,
  parsePnpmYaml,
} from '../src/lockfile/index.js';

describe('pnpm-lock.yaml YAML and key helpers', () => {
  it('parses block maps, quoted keys, flow maps, arrays, and comments cleanly', () => {
    const yaml = `
lockfileVersion: '9.0'
# top-level comment
importers:
  .:
    dependencies:
      '@babel/core':
        specifier: ^7.24.0 # keep inline comment outside quotes
        version: '7.24.0(#not-a-comment)'
      lodash: {specifier: ^4.17.21, version: 4.17.21}
packages:
  '@babel/core@7.24.0':
    resolution: {integrity: sha512-abc}
    engines: [node>=16, npm>=8]
`;
    const doc = parsePnpmYaml(yaml) as Record<string, any>;
    expect(doc.lockfileVersion).toBe('9.0');
    expect(doc.importers['.'].dependencies['@babel/core']).toEqual({
      specifier: '^7.24.0',
      version: '7.24.0(#not-a-comment)',
    });
    expect(doc.importers['.'].dependencies.lodash).toEqual({
      specifier: '^4.17.21',
      version: '4.17.21',
    });
    expect(doc.packages['@babel/core@7.24.0'].engines).toEqual(['node>=16', 'npm>=8']);
  });

  it.each([
    ['/es6_promise/1.2.3', 'es6_promise'],
    ['/@my_scope/my_pkg/1.2.3_peer@1.0.0', '@my_scope/my_pkg'],
    ['lodash._reinterpolate@1.2.3', 'lodash._reinterpolate'],
    ['/@scope/my_pkg@1.2.3(@peer/lib@2.0.0)', '@scope/my_pkg'],
  ])('preserves underscores in the package name for %s', (key, name) => {
    expect(parsePnpmPackageKey(key)).toEqual({ name, version: '1.2.3' });
  });

  it('parses v5, v6, and v9 package keys including scoped packages and peer suffixes', () => {
    expect(parsePnpmPackageKey('lodash@4.17.21')).toEqual({ name: 'lodash', version: '4.17.21' });
    expect(parsePnpmPackageKey('/@babel/core@7.24.0(react@18.2.0)')).toEqual({
      name: '@babel/core',
      version: '7.24.0',
    });
    expect(parsePnpmPackageKey('/@scope/pkg/1.2.3_peer@1.0.0')).toEqual({
      name: '@scope/pkg',
      version: '1.2.3',
    });
  });
});

describe('parsePnpmLockfile and loadLockfile', () => {
  it('parses pnpm v9 lockfiles with snapshots, peers, dev/optional, and npm aliases', () => {
    const rawYaml = `
lockfileVersion: '9.0'

importers:
  .:
    dependencies:
      express:
        specifier: ^4.21.0
        version: 4.21.0
      react:
        specifier: ^18.3.1
        version: 18.3.1
      react-dom:
        specifier: ^18.3.1
        version: 18.3.1(react@18.3.1)
      my-ms:
        specifier: npm:ms@^2.1.0
        version: npm:ms@2.1.2
    devDependencies:
      vitest:
        specifier: ^3.0.0
        version: 3.0.0
    optionalDependencies:
      fsevents:
        specifier: ^2.3.3
        version: 2.3.3

packages:
  express@4.21.0:
    resolution: {integrity: sha512-express}
  debug@4.3.7:
    resolution: {integrity: sha512-debug}
  ms@2.1.2:
    resolution: {integrity: sha512-ms}
  react@18.3.1:
    resolution: {integrity: sha512-react}
  react-dom@18.3.1:
    resolution: {integrity: sha512-rdom}
    peerDependencies:
      react: ^18.3.1
  vitest@3.0.0:
    resolution: {integrity: sha512-vitest}
  fsevents@2.3.3:
    resolution: {integrity: sha512-fsevents}

snapshots:
  express@4.21.0:
    dependencies:
      debug: 4.3.7
  debug@4.3.7:
    dependencies:
      ms: 2.1.2
  ms@2.1.2: {}
  react@18.3.1: {}
  react-dom@18.3.1(react@18.3.1):
    dependencies:
      react: 18.3.1
  vitest@3.0.0: {}
  fsevents@2.3.3: {}
`;

    const graph = parsePnpmLockfile(parsePnpmYaml(rawYaml), { name: 'pnpm-app', version: '1.0.0' });
    expect(graph.lockfileType).toBe('pnpm');
    expect(graph.lockfileVersion).toBe(9);
    expect(graph.rootName).toBe('pnpm-app');

    const debugAnalysis = analyzeGraph(graph, 'debug');
    expect(debugAnalysis.lockfileType).toBe('pnpm');
    expect(debugAnalysis.found).toBe(true);
    expect(debugAnalysis.instances[0].shortestChain.steps.map((s) => s.name)).toEqual([
      'pnpm-app',
      'express',
      'debug',
    ]);

    const aliasAnalysis = analyzeGraph(graph, 'ms');
    expect(aliasAnalysis.found).toBe(true);
    expect(aliasAnalysis.instances[0].alias).toBe('my-ms');
    expect(analyzeGraph(graph, 'my-ms').found).toBe(true);

    const reactAnalysis = analyzeGraph(graph, 'react');
    expect(reactAnalysis.blastRadius.requiredByPeer).toEqual(['react-dom']);

    expect(analyzeGraph(graph, 'vitest').instances[0].directKind).toBe('dev');
    expect(analyzeGraph(graph, 'fsevents').instances[0].directKind).toBe('optional');
  });

  it('parses pnpm v5/v6 lockfiles without snapshots and supports workspace link: dependencies', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'depwhy-pnpm-'));
    try {
      await mkdir(path.join(tmpDir, 'packages', 'core'), { recursive: true });
      await writeFile(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ name: 'monorepo-root', version: '2.0.0' }),
        'utf8',
      );
      await writeFile(
        path.join(tmpDir, 'packages', 'core', 'package.json'),
        JSON.stringify({ name: '@ws/core', version: '0.1.0' }),
        'utf8',
      );
      await writeFile(
        path.join(tmpDir, 'pnpm-lock.yaml'),
        `lockfileVersion: '6.0'

importers:
  .:
    dependencies:
      '@ws/core':
        specifier: workspace:*
        version: link:packages/core
  packages/core:
    dependencies:
      ms:
        specifier: ^2.1.3
        version: 2.1.3

packages:
  /ms@2.1.3:
    resolution: {integrity: sha512-ms}
`,
        'utf8',
      );

      const graph = await loadLockfile(tmpDir);
      expect(graph.lockfileType).toBe('pnpm');
      expect(graph.rootName).toBe('monorepo-root');
      expect(graph.rootVersion).toBe('2.0.0');

      const ms = analyzeGraph(graph, 'ms');
      expect(ms.found).toBe(true);
      expect(ms.instances[0].shortestChain.steps.map((s) => s.name)).toEqual([
        'monorepo-root',
        '@ws/core',
        'ms',
      ]);

      // Direct v5 top-level format
      const v5Graph = parsePnpmLockfile(
        parsePnpmYaml(`
lockfileVersion: 5.4
dependencies:
  debug: 4.3.4
packages:
  /debug/4.3.4:
    dependencies:
      ms: 2.1.2
  /ms/2.1.2: {}
`),
        { name: 'v5-app', version: '1.0.0' },
      );
      expect(v5Graph.lockfileVersion).toBe(5.4);
      expect(analyzeGraph(v5Graph, 'ms').instances[0].shortestChain.steps.map((s) => s.name)).toEqual([
        'v5-app',
        'debug',
        'ms',
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('throws clear errors for missing or unsupported pnpm lockfiles', async () => {
    const emptyDir = await mkdtemp(path.join(os.tmpdir(), 'depwhy-empty-'));
    try {
      await expect(loadLockfile(emptyDir)).rejects.toThrow(/package-lock\.json, pnpm-lock\.yaml, or yarn\.lock/);
      await expect(loadPnpmLockfile(emptyDir)).rejects.toThrow(/No pnpm-lock\.yaml/);
      expect(() => parsePnpmLockfile({ lockfileVersion: 4 })).toThrow(/Unsupported pnpm-lock\.yaml/);
      expect(() => parsePnpmLockfile(null)).toThrow(/Invalid pnpm-lock\.yaml/);
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });
});
