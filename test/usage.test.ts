import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeUsage } from '../src/analyzers/usage.js';
import { buildVerdict } from '../src/formatters/plain-english.js';
import type { GraphAnalysis, RegistryInfo, VulnerabilityResult } from '../src/types.js';

const tempDirs: string[] = [];

async function makeTempProject(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'depcheck-why-usage-'));
  tempDirs.push(dir);
  for (const [relFile, content] of Object.entries(files)) {
    const fullPath = path.resolve(dir, relFile);
    await mkdir(path.dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content);
  }
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('usage analyzer type-only imports', () => {
  it('classifies TypeScript type-only import forms as type-import', async () => {
    const dir = await makeTempProject({
      'src/named.ts': "import type { Foo } from 'named-type-pkg';\n",
      'src/default.ts': "import type Foo from 'default-type-pkg';\n",
      'src/namespace.ts': "import type * as Foo from 'namespace-type-pkg';\n",
      'src/inline.ts': "import { type Foo } from 'inline-type-pkg';\n",
      'src/inline-many.ts': "import { type Foo, type Bar } from 'inline-many-type-pkg';\n",
      'src/inline-renamed.ts': "import { type Foo as Bar } from 'inline-renamed-type-pkg';\n",
      'src/export.ts': "export type { Foo } from 'export-type-pkg';\n",
      'src/export-inline.ts':
        "export { type Foo, type Bar } from 'export-inline-type-pkg';\n",
      'src/multiline.ts': [
        'import {',
        '  type Foo,',
        '  type Bar,',
        "} from 'multiline-type-pkg';",
        '',
      ].join('\n'),
    });

    const cases: Array<[string, string, number]> = [
      ['named-type-pkg', 'src/named.ts', 1],
      ['default-type-pkg', 'src/default.ts', 1],
      ['namespace-type-pkg', 'src/namespace.ts', 1],
      ['inline-type-pkg', 'src/inline.ts', 1],
      ['inline-many-type-pkg', 'src/inline-many.ts', 1],
      ['inline-renamed-type-pkg', 'src/inline-renamed.ts', 1],
      ['export-type-pkg', 'src/export.ts', 1],
      ['export-inline-type-pkg', 'src/export-inline.ts', 1],
      ['multiline-type-pkg', 'src/multiline.ts', 1],
    ];

    for (const [packageName, file, line] of cases) {
      const usage = await analyzeUsage(dir, packageName);
      expect(usage.isUsedInSource, packageName).toBe(false);
      expect(usage.hits, packageName).toEqual([
        { file, line, kind: 'type-import', specifier: packageName },
      ]);
    }
  });

  it('keeps mixed and runtime imports classified as runtime import', async () => {
    const dir = await makeTempProject({
      'src/mixed.ts': "import { type Foo, bar } from 'mixed-pkg';\n",
      'src/mixed-renamed.ts': "import { type Foo, bar as baz } from 'mixed-renamed-pkg';\n",
      'src/default-mixed.ts': "import Foo, { type Bar } from 'default-mixed-pkg';\n",
      'src/export-mixed.ts': "export { type Foo, bar } from 'export-mixed-pkg';\n",
      'src/export-star.ts': "export * from 'export-star-pkg';\n",
      'src/side-effect.ts': "import 'side-effect-pkg';\n",
      'src/type-binding.ts': "import { type as Foo } from 'type-binding-pkg';\n",
    });

    const cases: Array<[string, string]> = [
      ['mixed-pkg', 'src/mixed.ts'],
      ['mixed-renamed-pkg', 'src/mixed-renamed.ts'],
      ['default-mixed-pkg', 'src/default-mixed.ts'],
      ['export-mixed-pkg', 'src/export-mixed.ts'],
      ['export-star-pkg', 'src/export-star.ts'],
      ['side-effect-pkg', 'src/side-effect.ts'],
      ['type-binding-pkg', 'src/type-binding.ts'],
    ];

    for (const [packageName, file] of cases) {
      const usage = await analyzeUsage(dir, packageName);
      expect(usage.isUsedInSource, packageName).toBe(true);
      expect(usage.hits, packageName).toEqual([
        { file, line: 1, kind: 'import', specifier: packageName },
      ]);
    }
  });

  it('ignores commented imports while preserving line numbers', async () => {
    const dir = await makeTempProject({
      'src/index.ts': [
        "// import type { Foo } from 'line-comment-pkg';",
        "/* import type { Bar } from 'block-comment-pkg'; */",
        'import {',
        "  // type Baz from 'commented-specifier-pkg',",
        "  type Real,",
        "} from 'real-type-pkg';",
        "const url = 'https://example.com/not-a-comment';",
        "import value from 'real-runtime-pkg';",
        '',
      ].join('\n'),
    });

    for (const packageName of ['line-comment-pkg', 'block-comment-pkg', 'commented-specifier-pkg']) {
      const usage = await analyzeUsage(dir, packageName);
      expect(usage.isUsedInSource, packageName).toBe(false);
      expect(usage.hits, packageName).toEqual([]);
    }

    const realType = await analyzeUsage(dir, 'real-type-pkg');
    expect(realType.isUsedInSource).toBe(false);
    expect(realType.hits).toEqual([
      { file: 'src/index.ts', line: 3, kind: 'type-import', specifier: 'real-type-pkg' },
    ]);

    const realRuntime = await analyzeUsage(dir, 'real-runtime-pkg');
    expect(realRuntime.isUsedInSource).toBe(true);
    expect(realRuntime.hits).toEqual([
      { file: 'src/index.ts', line: 8, kind: 'import', specifier: 'real-runtime-pkg' },
    ]);
  });

  it('does not flag a devDependency imported only via import type as a runtime breaking change', async () => {
    const dir = await makeTempProject({
      'src/index.ts': "import type { Foo } from '@types/example';\n",
    });
    const usage = await analyzeUsage(dir, '@types/example');
    expect(usage.isUsedInSource).toBe(false);

    const graph: GraphAnalysis = {
      packageName: '@types/example',
      rootName: 'app',
      found: true,
      instances: [
        {
          nodeId: 'node_modules/@types/example',
          name: '@types/example',
          version: '1.0.0',
          isDirect: true,
          directKind: 'dev',
          shortestChain: {
            steps: [
              { nodeId: '', name: 'app', version: '1.0.0' },
              {
                nodeId: 'node_modules/@types/example',
                name: '@types/example',
                version: '1.0.0',
                kind: 'dev',
              },
            ],
            rootKind: 'dev',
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
        directKinds: ['dev'],
        directDependents: [],
        affectedRootDeps: [],
        peerAffectedRootDeps: [],
        requiredByPeer: [],
      },
    };
    const registry: RegistryInfo = { latestVersion: '1.0.0' };
    const vulnerabilities: VulnerabilityResult = { vulnerabilities: [] };

    const verdict = buildVerdict(graph, usage, registry, vulnerabilities);
    expect(verdict.safeToRemove).toBe('yes');
    expect(verdict.whatWouldBreak).toEqual([]);
    expect(verdict.explanation).toContain(
      'Referenced only via TypeScript type-only imports (not needed at runtime, but still required for typechecking).',
    );
  });
});
