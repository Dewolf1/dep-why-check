import { describe, expect, it } from 'vitest';
import { buildVerdict, compareSemver } from '../src/formatters/plain-english.js';
import type { GraphAnalysis, RegistryInfo, UsageAnalysis, VulnerabilityResult } from '../src/types.js';

const cleanRegistry: RegistryInfo = {
  latestVersion: '1.0.0',
  lastPublishDate: '2025-01-01T00:00:00.000Z',
};

const noVulns: VulnerabilityResult = { vulnerabilities: [] };

const unusedUsage: UsageAnalysis = {
  isUsedInSource: false,
  isUsedInScripts: false,
  isUsedInConfig: false,
  hits: [],
  scannedFiles: 10,
  scannedDirs: ['src'],
};

function makeGraph(overrides: Partial<GraphAnalysis> = {}): GraphAnalysis {
  return {
    lockfileType: 'npm',
    packageName: 'example-pkg',
    rootName: 'app',
    found: true,
    instances: [
      {
        nodeId: 'node_modules/example-pkg',
        name: 'example-pkg',
        version: '1.0.0',
        isDirect: true,
        directKind: 'prod',
        shortestChain: {
          steps: [
            { nodeId: '', name: 'app', version: '1.0.0' },
            { nodeId: 'node_modules/example-pkg', name: 'example-pkg', version: '1.0.0', kind: 'prod' },
          ],
          rootKind: 'prod',
        },
        dependents: [],
        blastRadius: {
          directDependents: [],
          affectedRootDeps: [],
          peerAffectedRootDeps: [],
          requiredByPeer: [],
        },
      },
    ],
    blastRadius: {
      isDirectDependency: true,
      directKinds: ['prod'],
      directDependents: [],
      affectedRootDeps: [],
      peerAffectedRootDeps: [],
      requiredByPeer: [],
    },
    ...overrides,
  };
}

describe('verdict engine (plain-english)', () => {
  it.each([
    ['npm', 'package-lock.json'],
    ['pnpm', 'pnpm-lock.yaml'],
    ['yarn', 'yarn.lock'],
  ] as const)(
    'names the %s lockfile in the checked and not-found details',
    (lockfileType, fileName) => {
      const foundGraph = Object.assign(makeGraph(), { lockfileType });
      const foundVerdict = buildVerdict(foundGraph, unusedUsage, cleanRegistry, noVulns);
      expect(foundVerdict.checked.filter((item) => item.includes('dependency tree'))).toEqual([
        `${fileName} dependency tree`,
      ]);

      const missingGraph = Object.assign(
        makeGraph({ found: false, instances: [] }),
        { lockfileType },
      );
      const missingVerdict = buildVerdict(missingGraph, unusedUsage, cleanRegistry, noVulns);
      expect(missingVerdict.explanation).toEqual([
        `No installed instances of example-pkg were found in ${fileName}.`,
      ]);
      expect(missingVerdict.checked).toEqual([`${fileName} dependency tree`]);
    },
  );

  it('keeps npm wording for graph analyses created without a lockfile type', () => {
    const graph = makeGraph();
    delete graph.lockfileType;

    const verdict = buildVerdict(graph, unusedUsage, cleanRegistry, noVulns);
    expect(verdict.checked).toContain('package-lock.json dependency tree');
  });

  it('marks unused direct dependency with no dependents as likely safe to remove', () => {
    const verdict = buildVerdict(makeGraph(), unusedUsage, cleanRegistry, noVulns);
    expect(verdict.safeToRemove).toBe('yes');
    expect(verdict.whatWouldBreak).toEqual([]);
    expect(verdict.headline.toLowerCase()).toContain('likely safe to remove');
    expect(verdict.checked.length).toBeGreaterThan(0);
    expect(verdict.notChecked.length).toBeGreaterThan(0);
  });

  it('marks direct dependency imported in source as unsafe to remove', () => {
    const usage: UsageAnalysis = {
      isUsedInSource: true,
      isUsedInScripts: false,
      isUsedInConfig: false,
      hits: [{ file: 'src/index.ts', line: 3, kind: 'import', specifier: 'example-pkg' }],
      scannedFiles: 10,
      scannedDirs: ['src'],
    };
    const verdict = buildVerdict(makeGraph(), usage, cleanRegistry, noVulns);
    expect(verdict.safeToRemove).toBe('no');
    expect(verdict.headline).toBe('imported in src/index.ts:3');
    expect(verdict.headline).not.toContain('DO NOT REMOVE');
    expect(verdict.headline).not.toContain('peer');
    expect(verdict.whatWouldBreak.some((w) => w.includes('src/index.ts'))).toBe(true);
  });

  it('marks direct dependency used in package.json scripts as unsafe to remove', () => {
    const usage: UsageAnalysis = {
      isUsedInSource: false,
      isUsedInScripts: true,
      isUsedInConfig: false,
      hits: [{ file: 'package.json', line: 1, kind: 'script', specifier: 'scripts.lint' }],
      scannedFiles: 10,
      scannedDirs: ['src'],
    };
    const verdict = buildVerdict(makeGraph(), usage, cleanRegistry, noVulns);
    expect(verdict.safeToRemove).toBe('no');
    expect(verdict.whatWouldBreak.some((w) => w.includes('scripts.lint'))).toBe(true);
  });

  it('marks direct dependency required by a peer as unsafe to remove', () => {
    const graph = makeGraph({
      packageName: 'react',
      blastRadius: {
        isDirectDependency: true,
        directKinds: ['prod'],
        directDependents: ['react-widget'],
        affectedRootDeps: ['react-widget'],
        peerAffectedRootDeps: [],
        requiredByPeer: ['react-widget'],
      },
    });
    const verdict = buildVerdict(graph, unusedUsage, cleanRegistry, noVulns);
    expect(verdict.safeToRemove).toBe('no');
    expect(verdict.whatWouldBreak.some((w) => w.includes('react-widget') && w.includes('peer'))).toBe(true);
  });

  it('marks transitive-only dependency as caution and lists affected parents', () => {
    const graph = makeGraph({
      packageName: 'debug',
      instances: [
        {
          nodeId: 'node_modules/debug',
          name: 'debug',
          version: '2.6.9',
          isDirect: false,
          shortestChain: {
            steps: [
              { nodeId: '', name: 'app', version: '1.0.0' },
              { nodeId: 'node_modules/express', name: 'express', version: '4.18.2', kind: 'prod' },
              { nodeId: 'node_modules/debug', name: 'debug', version: '2.6.9', kind: 'prod' },
            ],
            rootKind: 'prod',
          },
          dependents: [
            { nodeId: 'node_modules/express', name: 'express', version: '4.18.2', kind: 'prod', requiredByPeer: false },
          ],
          blastRadius: {
            directDependents: ['express'],
            affectedRootDeps: ['express'],
            peerAffectedRootDeps: [],
            requiredByPeer: [],
          },
        },
      ],
      blastRadius: {
        isDirectDependency: false,
        directKinds: [],
        directDependents: ['express'],
        affectedRootDeps: ['express'],
        peerAffectedRootDeps: [],
        requiredByPeer: [],
      },
    });

    const verdict = buildVerdict(graph, unusedUsage, cleanRegistry, noVulns);
    expect(verdict.safeToRemove).toBe('caution');
    expect(verdict.whatWouldBreak.some((w) => w.includes('express'))).toBe(true);
  });

  it('flags transitive dependency imported in source as a phantom dependency', () => {
    const graph = makeGraph({
      packageName: 'debug',
      blastRadius: {
        isDirectDependency: false,
        directKinds: [],
        directDependents: ['express'],
        affectedRootDeps: ['express'],
        peerAffectedRootDeps: [],
        requiredByPeer: [],
      },
    });
    const usage: UsageAnalysis = {
      isUsedInSource: true,
      isUsedInScripts: false,
      isUsedInConfig: false,
      hits: [{ file: 'src/log.ts', line: 1, kind: 'import', specifier: 'debug' }],
      scannedFiles: 5,
      scannedDirs: ['src'],
    };
    const verdict = buildVerdict(graph, usage, cleanRegistry, noVulns);
    expect(verdict.safeToRemove).toBe('no');
    expect(verdict.explanation.some((line) => line.toLowerCase().includes('phantom'))).toBe(true);
  });

  it('returns unknown when 0 source files were scanned', () => {
    const zeroScanned: UsageAnalysis = {
      isUsedInSource: false,
      isUsedInScripts: false,
      isUsedInConfig: false,
      hits: [],
      scannedFiles: 0,
      scannedDirs: ['src'],
    };
    const verdict = buildVerdict(makeGraph(), zeroScanned, cleanRegistry, noVulns);
    expect(verdict.safeToRemove).toBe('unknown');
    expect(verdict.headline.toLowerCase()).toContain('no source files found');
  });

  it('never marks optional/platform-specific deps as safe to remove from unused-import check alone', () => {
    const optionalGraph = makeGraph({
      packageName: 'fsevents',
      instances: [
        {
          nodeId: 'node_modules/fsevents',
          name: 'fsevents',
          version: '2.3.3',
          isDirect: true,
          directKind: 'optional',
          optional: true,
          shortestChain: {
            steps: [
              { nodeId: '', name: 'app', version: '1.0.0' },
              { nodeId: 'node_modules/fsevents', name: 'fsevents', version: '2.3.3', kind: 'optional' },
            ],
            rootKind: 'optional',
          },
          dependents: [],
          blastRadius: { directDependents: [], affectedRootDeps: [], peerAffectedRootDeps: [], requiredByPeer: [] },
        },
      ],
      blastRadius: {
        isDirectDependency: true,
        directKinds: ['optional'],
        directDependents: [],
        affectedRootDeps: [],
        peerAffectedRootDeps: [],
        requiredByPeer: [],
      },
    });
    const verdict = buildVerdict(optionalGraph, unusedUsage, cleanRegistry, noVulns);
    expect(verdict.safeToRemove).toBe('caution');
    expect(verdict.explanation.some((e) => e.toLowerCase().includes('optional'))).toBe(true);
  });

  it('states dev tools were checked against package.json scripts', () => {
    const devGraph = makeGraph({
      packageName: 'rimraf',
      instances: [
        {
          nodeId: 'node_modules/rimraf',
          name: 'rimraf',
          version: '6.1.5',
          isDirect: true,
          directKind: 'dev',
          shortestChain: {
            steps: [
              { nodeId: '', name: 'app', version: '1.0.0' },
              { nodeId: 'node_modules/rimraf', name: 'rimraf', version: '6.1.5', kind: 'dev' },
            ],
            rootKind: 'dev',
          },
          dependents: [],
          blastRadius: { directDependents: [], affectedRootDeps: [], peerAffectedRootDeps: [], requiredByPeer: [] },
        },
      ],
      blastRadius: {
        isDirectDependency: true,
        directKinds: ['dev'],
        directDependents: [],
        affectedRootDeps: [],
        peerAffectedRootDeps: [],
        requiredByPeer: [],
      },
    });
    const verdict = buildVerdict(devGraph, unusedUsage, cleanRegistry, noVulns);
    expect(verdict.safeToRemove).toBe('yes');
    expect(verdict.explanation.some((e) => e.includes('package.json scripts'))).toBe(true);
  });

  it('explains combined transitive + direct alias and includes root in whatWouldBreak', () => {
    const aliasGraph = makeGraph({
      packageName: 'ms',
      instances: [
        {
          nodeId: 'node_modules/ms',
          name: 'ms',
          version: '2.0.0',
          isDirect: false,
          shortestChain: { steps: [], rootKind: 'prod' },
          dependents: [
            { nodeId: 'node_modules/debug', name: 'debug', version: '2.6.9', kind: 'prod', requiredByPeer: false },
          ],
          blastRadius: { directDependents: ['debug'], affectedRootDeps: ['express'], peerAffectedRootDeps: [], requiredByPeer: [] },
        },
        {
          nodeId: 'node_modules/my-ms',
          name: 'ms',
          alias: 'my-ms',
          version: '2.1.3',
          isDirect: false,
          shortestChain: { steps: [], rootKind: 'prod' },
          dependents: [],
          blastRadius: { directDependents: [], affectedRootDeps: [], peerAffectedRootDeps: [], requiredByPeer: [] },
        },
      ],
      blastRadius: {
        isDirectDependency: false,
        directKinds: [],
        directDependents: ['debug'],
        affectedRootDeps: ['express'],
        peerAffectedRootDeps: [],
        requiredByPeer: [],
      },
    });
    const verdict = buildVerdict(aliasGraph, unusedUsage, cleanRegistry, noVulns);
    expect(verdict.headline).toContain('ms is pulled in by debug');
    expect(verdict.headline).toContain('direct alias my-ms can be removed independently');
    expect(verdict.explanation.some((e) => e.includes('both transitively') && e.includes('my-ms'))).toBe(true);
    expect(verdict.whatWouldBreak.some((w) => w.includes('app (via my-ms)'))).toBe(true);
  });

  it('marks package referenced in config files as unsafe to remove', () => {
    const configUsage: UsageAnalysis = {
      isUsedInSource: false,
      isUsedInScripts: false,
      isUsedInConfig: true,
      hits: [{ file: '.eslintrc.json', line: 2, kind: 'config', specifier: 'example-pkg' }],
      scannedFiles: 3,
      scannedDirs: ['.', 'src'],
    };
    const verdict = buildVerdict(makeGraph(), configUsage, cleanRegistry, noVulns);
    expect(verdict.safeToRemove).toBe('no');
    expect(verdict.whatWouldBreak.some((w) => w.includes('Referenced in config'))).toBe(true);
  });

  it('truncates transitive headline at 3 direct dependents with (+N more)', () => {
    const manyDepsGraph = makeGraph({
      packageName: 'ms',
      blastRadius: {
        isDirectDependency: false,
        directKinds: [],
        directDependents: ['a', 'b', 'c', 'd', 'e'],
        affectedRootDeps: ['root-a', 'root-b'],
        peerAffectedRootDeps: [],
        requiredByPeer: [],
      },
    });
    const verdict = buildVerdict(manyDepsGraph, unusedUsage, cleanRegistry, noVulns);
    expect(verdict.safeToRemove).toBe('caution');
    expect(verdict.headline).toBe('ms is pulled in by a, b, c (+2 more).');
  });

  it('mentions vulnerabilities and fixed version in verdict headline when OSV finds issues', () => {
    const vulns: VulnerabilityResult = {
      vulnerabilities: [
        { id: 'GHSA-1', summary: 'Issue', fixedVersion: '4.18.1' },
        { id: 'GHSA-2', summary: 'Issue 2', fixedVersion: '4.18.1' },
      ],
    };
    const usage: UsageAnalysis = {
      isUsedInSource: true,
      isUsedInScripts: false,
      isUsedInConfig: false,
      hits: [{ file: 'src/index.ts', line: 1, kind: 'import', specifier: 'example-pkg' }],
      scannedFiles: 5,
      scannedDirs: ['src'],
    };
    const verdict = buildVerdict(makeGraph(), usage, cleanRegistry, vulns);
    expect(verdict.safeToRemove).toBe('no');
    expect(verdict.headline).toContain('upgrade to 4.18.1');
    expect(verdict.headline).toContain('2 known vulnerabilities');
  });

  it('picks max semver fixedVersion and notes when an advisory has no fix available', () => {
    const vulns: VulnerabilityResult = {
      vulnerabilities: [
        { id: 'GHSA-1', summary: 'Issue 1', fixedVersion: '4.17.21' },
        { id: 'GHSA-2', summary: 'Issue 2', fixedVersion: '4.17.19' },
        { id: 'GHSA-3', summary: 'Unfixed issue' },
      ],
    };
    const verdict = buildVerdict(makeGraph(), unusedUsage, cleanRegistry, vulns);
    expect(verdict.headline).toContain('upgrade to 4.17.21 (1 with no fix available)');
    expect(verdict.headline).toContain('3 known vulnerabilities');
  });

  it('adds a maintenance warning when registry maintenanceStatus is stale', () => {
    const staleRegistry: RegistryInfo = {
      latestVersion: '1.0.0',
      latestPublishDate: '2020-01-01T00:00:00.000Z',
      maintenanceStatus: 'stale',
    };
    const verdict = buildVerdict(makeGraph(), unusedUsage, staleRegistry, noVulns);
    expect(verdict.explanation.some((e) => e.includes('2+ years') && e.includes('2020-01-01'))).toBe(true);
  });
});

describe('compareSemver', () => {
  it('ranks release above pre-release for the same core version', () => {
    expect(compareSemver('3.0.0-beta.1', '3.0.0')).toBe(-1);
    expect(compareSemver('3.0.0', '3.0.0-beta.1')).toBe(1);
    expect(compareSemver('1.0.0-alpha', '1.0.0')).toBe(-1);
  });

  it('orders pre-release identifiers: alpha.1 < beta.1 < beta.2 < beta.10 < release', () => {
    const versions = ['3.0.0', '3.0.0-beta.10', '3.0.0-beta.2', '3.0.0-alpha.1', '3.0.0-beta.1'];
    const sorted = [...versions].sort(compareSemver);
    expect(sorted).toEqual([
      '3.0.0-alpha.1',
      '3.0.0-beta.1',
      '3.0.0-beta.2',
      '3.0.0-beta.10',
      '3.0.0',
    ]);
  });

  it('compares numeric pre-release identifiers numerically and numeric < alphanumeric', () => {
    expect(compareSemver('3.0.0-beta.2', '3.0.0-beta.10')).toBe(-1);
    expect(compareSemver('1.0.0-1', '1.0.0-alpha')).toBe(-1);
    expect(compareSemver('1.0.0-alpha', '1.0.0-1')).toBe(1);
  });

  it('treats a shorter pre-release identifier list as lower precedence when prefixes match', () => {
    expect(compareSemver('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1);
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-alpha')).toBe(1);
  });

  it('ignores build metadata when comparing versions', () => {
    expect(compareSemver('1.0.0+build.2', '1.0.0+build.1')).toBe(0);
    expect(compareSemver('1.0.0-beta.1+exp.sha.5114f85', '1.0.0-beta.1+build.99')).toBe(0);
    expect(compareSemver('1.0.0+build.1', '1.0.0-beta.1')).toBe(1);
  });

  it('picks the highest pre-release fixed version when no release fix exists', () => {
    const vulns: VulnerabilityResult = {
      vulnerabilities: [
        { id: 'GHSA-1', summary: 'Issue 1', fixedVersion: '3.0.0-beta.1' },
        { id: 'GHSA-2', summary: 'Issue 2', fixedVersion: '3.0.0-beta.10' },
        { id: 'GHSA-3', summary: 'Issue 3', fixedVersion: '3.0.0-alpha.1' },
      ],
    };
    const verdict = buildVerdict(makeGraph(), unusedUsage, cleanRegistry, vulns);
    expect(verdict.headline).toContain('upgrade to 3.0.0-beta.10');
  });
});

