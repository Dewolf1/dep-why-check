import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeSize, formatBytes } from '../src/analyzers/size.js';
import { analyzeUsage } from '../src/analyzers/usage.js';
import type { InstalledInstance } from '../src/types.js';

const tempDirs: string[] = [];

async function makeTempProject(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'depcheck-why-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('size analyzer', () => {
  it('sums on-disk bytes per instance without double-counting nested node_modules', async () => {
    const dir = await makeTempProject();
    await mkdir(path.resolve(dir, 'node_modules', 'debug', 'node_modules', 'ms'), { recursive: true });
    await writeFile(path.resolve(dir, 'node_modules', 'debug', 'index.js'), 'a'.repeat(100));
    await writeFile(
      path.resolve(dir, 'node_modules', 'debug', 'node_modules', 'ms', 'index.js'),
      'b'.repeat(50),
    );

    const instances: InstalledInstance[] = [
      {
        nodeId: 'node_modules/debug',
        name: 'debug',
        version: '2.6.9',
        isDirect: false,
        shortestChain: { steps: [], rootKind: 'prod' },
        dependents: [],
        blastRadius: { directDependents: [], affectedRootDeps: [], peerAffectedRootDeps: [], requiredByPeer: [] },
      },
    ];

    const size = await analyzeSize(dir, instances);
    expect(size.bytes).toBe(100);
    expect(size.formatted).toBe('100 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
  });

  it('reports not on disk gracefully when node_modules is missing', async () => {
    const dir = await makeTempProject();
    const instances: InstalledInstance[] = [
      {
        nodeId: 'node_modules/missing',
        name: 'missing',
        version: '1.0.0',
        isDirect: true,
        shortestChain: { steps: [], rootKind: 'prod' },
        dependents: [],
        blastRadius: { directDependents: [], affectedRootDeps: [], peerAffectedRootDeps: [], requiredByPeer: [] },
      },
    ];

    const size = await analyzeSize(dir, instances);
    expect(size.bytes).toBe(0);
    expect(size.installedOnDisk).toBe(false);
    expect(size.formatted).toBe('not on disk');
  });
});

describe('usage analyzer', () => {
  it('detects ES imports, require, dynamic import, subpath imports, and script usage', async () => {
    const dir = await makeTempProject();
    await mkdir(path.resolve(dir, 'src'), { recursive: true });
    await writeFile(
      path.resolve(dir, 'package.json'),
      JSON.stringify({
        name: 'app',
        scripts: {
          lint: 'eslint src/',
        },
      }),
    );
    await writeFile(
      path.resolve(dir, 'src', 'index.ts'),
      [
        "import _ from 'lodash';",
        "import debounce from 'lodash/debounce';",
        "const lodashExtra = require('lodash-extra');",
        "const lazy = await import('lodash');",
      ].join('\n'),
    );

    const lodashUsage = await analyzeUsage(dir, 'lodash');
    expect(lodashUsage.isUsedInSource).toBe(true);
    expect(lodashUsage.isUsedInScripts).toBe(false);
    expect(lodashUsage.hits.map((h) => ({ line: h.line, kind: h.kind }))).toEqual([
      { line: 1, kind: 'import' },
      { line: 2, kind: 'import' },
      { line: 4, kind: 'dynamic-import' },
    ]);

    const eslintUsage = await analyzeUsage(dir, 'eslint');
    expect(eslintUsage.isUsedInSource).toBe(false);
    expect(eslintUsage.isUsedInScripts).toBe(true);
    expect(eslintUsage.hits[0].specifier).toBe('scripts.lint');
    expect(eslintUsage.scannedDirs).toEqual(['src']);
  });

  it('detects preloaded subpaths, local bins and quoted script arguments at package boundaries', async () => {
    const dir = await makeTempProject();
    const scripts = {
      start: 'node -r dotenv/config server.js',
      test: 'mocha -r ts-node/register',
      lint: './node_modules/.bin/eslint src',
      dev: 'NODE_OPTIONS="--import tsx" node index.js',
      clean: "'rimraf' dist",
      windows: '.\\node_modules\\.bin\\eslint src',
      unrelated: 'my-dotenv/config && rimraf-extra && tools/eslint && @other/dotenv/config',
    };
    await writeFile(path.resolve(dir, 'package.json'), JSON.stringify({ scripts }));

    const scriptsFor = async (name: string) =>
      (await analyzeUsage(dir, name)).hits.map((hit) => hit.specifier);
    expect(await scriptsFor('dotenv')).toEqual(['scripts.start']);
    expect(await scriptsFor('ts-node')).toEqual(['scripts.test']);
    expect(await scriptsFor('eslint')).toEqual(['scripts.lint', 'scripts.windows']);
    expect(await scriptsFor('tsx')).toEqual(['scripts.dev']);
    expect(await scriptsFor('rimraf')).toEqual(['scripts.clean']);
    expect(await scriptsFor('@other/dotenv')).toEqual(['scripts.unrelated']);
  });

  it('finds the command names of packages that are not in the root node_modules', async () => {
    const dir = await makeTempProject();
    const install = async (folder: string, manifest: object) => {
      await mkdir(path.resolve(dir, ...folder.split('/')), { recursive: true });
      await writeFile(path.resolve(dir, ...folder.split('/'), 'package.json'), JSON.stringify(manifest));
    };
    await writeFile(
      path.resolve(dir, 'package.json'),
      JSON.stringify({ name: 'app', scripts: { build: 'tsc -p .', e2e: 'biome check', lint: 'eslint .' } }),
    );
    // npm workspace, not hoisted: only the lockfile knows the path.
    await install('packages/web/node_modules/typescript', { name: 'typescript', bin: { tsc: 'bin/tsc' } });
    // pnpm keeps every package in its virtual store, with peers in the folder name.
    await install('node_modules/.pnpm/@biomejs+biome@2.6.9/node_modules/@biomejs/biome', {
      name: '@biomejs/biome',
      bin: { biome: 'bin/biome' },
    });
    await install('node_modules/.pnpm/eslint-cli@1.0.0_eslint@9.0.0/node_modules/eslint-cli', {
      name: 'eslint-cli',
      bin: { eslint: 'cli.js' },
    });

    const scriptsFor = async (name: string, nodeIds: string[]) =>
      (await analyzeUsage(dir, name, nodeIds)).hits.map((hit) => [hit.kind, hit.specifier]);

    expect(await scriptsFor('typescript', ['packages/web/node_modules/typescript'])).toEqual([
      ['script', 'scripts.build'],
    ]);
    expect(await scriptsFor('@biomejs/biome', ['@biomejs/biome@2.6.9'])).toEqual([['script', 'scripts.e2e']]);
    expect(await scriptsFor('eslint-cli', ['eslint-cli@1.0.0(eslint@9.0.0)'])).toEqual([
      ['script', 'scripts.lint'],
    ]);
    // A package whose name only starts the same is someone else's.
    expect(await scriptsFor('eslint', ['eslint@9.0.0'])).toEqual([['script', 'scripts.lint']]);
    expect(await scriptsFor('typescript', [])).toEqual([]);
  });

  it('scans <script> blocks in .vue and .svelte files, not their markup', async () => {
    const dir = await makeTempProject();
    await mkdir(path.resolve(dir, 'src'), { recursive: true });
    await writeFile(
      path.resolve(dir, 'src', 'App.vue'),
      [
        '<template>',
        "  <p>import('lodash') mentioned in markup is not code</p>",
        '</template>',
        '<script setup lang="ts">',
        "import _ from 'lodash';",
        "const lazy = () => import('lodash');",
        "const local = require('lodash');",
        '</script>',
      ].join('\n'),
    );
    await writeFile(
      path.resolve(dir, 'src', 'Widget.svelte'),
      [
        '<script>',
        "  import debounce from 'lodash/debounce';",
        '</script>',
        "<p>import('lodash') in markup is not code either</p>",
      ].join('\n'),
    );
    await writeFile(
      path.resolve(dir, 'src', 'Plain.svelte'),
      ["<p>import('lodash') with no script block at all</p>"].join('\n'),
    );

    const usage = await analyzeUsage(dir, 'lodash');
    expect(usage.isUsedInSource).toBe(true);
    expect(usage.hits.map((h) => ({ file: h.file, line: h.line, kind: h.kind }))).toEqual([
      { file: 'src/App.vue', line: 5, kind: 'import' },
      { file: 'src/App.vue', line: 6, kind: 'dynamic-import' },
      { file: 'src/App.vue', line: 7, kind: 'require' },
      { file: 'src/Widget.svelte', line: 2, kind: 'import' },
    ]);
    expect(usage.scannedDirs).toContain('src');
  });

  it('detects package references in config files and workflows', async () => {
    const dir = await makeTempProject();
    await mkdir(path.resolve(dir, '.github', 'workflows'), { recursive: true });
    await writeFile(path.resolve(dir, '.eslintrc.json'), '{"extends": ["eslint-config-airbnb"]}');
    await writeFile(path.resolve(dir, '.github', 'workflows', 'ci.yml'), 'run: npx rimraf dist\n');

    const eslintCfg = await analyzeUsage(dir, 'eslint-config-airbnb');
    expect(eslintCfg.isUsedInConfig).toBe(true);
    expect(eslintCfg.hits[0]).toEqual({
      file: '.eslintrc.json',
      line: 1,
      kind: 'config',
      specifier: 'eslint-config-airbnb',
    });

    const workflowCfg = await analyzeUsage(dir, 'rimraf');
    expect(workflowCfg.isUsedInConfig).toBe(true);
    expect(workflowCfg.hits[0].file).toBe('.github/workflows/ci.yml');
  });

  it.each(['vite.config.ts', '.eslintrc.js'])('ignores line and block comments in %s', async (file) => {
    const dir = await makeTempProject();
    await writeFile(
      path.resolve(dir, file),
      [
        "// require('old-plugin')",
        '/* plugins: ["old-plugin"]',
        "   'old-plugin' */",
        "export default { url: 'https://example.org', plugins: ['active-plugin'] }; // 'old-plugin'",
        'const paths = [`src/**/index.ts`, "active-plugin/subpath"];',
      ].join('\r\n'),
    );

    expect((await analyzeUsage(dir, 'old-plugin')).hits).toEqual([]);
    expect((await analyzeUsage(dir, 'active-plugin')).hits).toEqual([
      { file, line: 4, kind: 'config', specifier: 'active-plugin' },
      { file, line: 5, kind: 'config', specifier: 'active-plugin/subpath' },
    ]);
  });

  it.each([
    ['.github/workflows/ci.yml', 'run: echo "build #1" && npx rimraf dist # lodash'],
    ['.husky/pre-commit', "echo 'build #1' && npx rimraf dist # lodash"],
    ['build.config.sh', 'echo https://example.org/#docs && npx "rimraf" # "lodash"'],
    ['.prettierrc.yml', 'plugins: [rimraf] # lodash'],
    ['Dockerfile', 'RUN npx rimraf dist'],
  ])('ignores hash comments but keeps active references in %s', async (file, command) => {
    const dir = await makeTempProject();
    const target = path.resolve(dir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `  # previously used lodash\n# "lodash"\n${command}\n`);

    expect((await analyzeUsage(dir, 'lodash')).hits).toEqual([]);
    expect((await analyzeUsage(dir, 'rimraf')).hits).toEqual([
      { file, line: 3, kind: 'config', specifier: 'rimraf' },
    ]);
  });

  it('detects shared configs, plugins and types in tsconfig files', async () => {
    const dir = await makeTempProject();
    await writeFile(
      path.resolve(dir, 'tsconfig.json'),
      [
        '{',
        '  // A comment with "@tsconfig/commented" and a trailing comma below',
        '  "extends": "@tsconfig/node20/tsconfig.json",',
        '  "compilerOptions": {',
        '    "jsx": "react",',
        '    "outDir": "dist", /* "typescript" */',
        '    "types": ["node", "vitest/globals", "babel__core"],',
        '    "plugins": [{ "name": "typescript-plugin-css-modules" }],',
        '  },',
        '}',
      ].join('\n'),
    );
    await writeFile(
      path.resolve(dir, 'tsconfig.build.json'),
      '{ "extends": ["./tsconfig.json", "@tsconfig/strictest"] }\n',
    );

    const hitsOf = async (name: string) =>
      (await analyzeUsage(dir, name)).hits.map((hit) => [hit.file, hit.line, hit.kind, hit.specifier]);

    expect(await hitsOf('@tsconfig/node20')).toEqual([
      ['tsconfig.json', 3, 'config', '@tsconfig/node20/tsconfig.json'],
    ]);
    expect(await hitsOf('@tsconfig/strictest')).toEqual([
      ['tsconfig.build.json', 1, 'config', '@tsconfig/strictest'],
    ]);
    expect(await hitsOf('vitest')).toEqual([['tsconfig.json', 7, 'config', 'vitest/globals']]);
    expect(await hitsOf('@types/node')).toEqual([['tsconfig.json', 7, 'config', 'node']]);
    expect(await hitsOf('@types/babel__core')).toEqual([['tsconfig.json', 7, 'config', 'babel__core']]);
    expect(await hitsOf('typescript-plugin-css-modules')).toEqual([
      ['tsconfig.json', 8, 'config', 'typescript-plugin-css-modules'],
    ]);
    // "jsx": "react" is a compiler mode, and comments are not configuration.
    for (const name of ['react', 'typescript', '@tsconfig/commented']) {
      expect(await hitsOf(name)).toEqual([]);
    }
  });

  it('ignores a tsconfig that cannot be parsed', async () => {
    const dir = await makeTempProject();
    await writeFile(path.resolve(dir, 'tsconfig.json'), '{ "extends": "@tsconfig/node20/tsconfig.json"');
    expect((await analyzeUsage(dir, '@tsconfig/node20')).hits).toEqual([]);
  });

  it('detects Prettier and Stylelint plugins in rc files, but not Prettier parsers', async () => {
    const dir = await makeTempProject();
    await writeFile(
      path.resolve(dir, '.prettierrc'),
      'parser: babel\nplugins:\n  - prettier-plugin-svelte\n  - "@trivago/prettier-plugin-sort-imports"\n',
    );
    await writeFile(
      path.resolve(dir, '.prettierrc.json'),
      '{ "plugins": ["prettier-plugin-tailwindcss"], "overrides": [{ "files": "*.ts", "options": { "parser": "typescript" } }] }\n',
    );
    await writeFile(path.resolve(dir, '.stylelintrc.yml'), 'extends: [stylelint-config-standard, "stylelint-config-html/vue"]\n');

    const filesFor = async (name: string) => (await analyzeUsage(dir, name)).hits.map((hit) => hit.file);

    expect(await filesFor('prettier-plugin-svelte')).toEqual(['.prettierrc']);
    expect(await filesFor('@trivago/prettier-plugin-sort-imports')).toEqual(['.prettierrc']);
    expect(await filesFor('prettier-plugin-tailwindcss')).toEqual(['.prettierrc.json']);
    expect(await filesFor('stylelint-config-standard')).toEqual(['.stylelintrc.yml']);
    expect(await filesFor('stylelint-config-html')).toEqual(['.stylelintrc.yml']);
    expect(await filesFor('babel')).toEqual([]);
    expect(await filesFor('typescript')).toEqual([]);
  });

  it('detects the prettier and stylelint keys of package.json', async () => {
    const dir = await makeTempProject();
    const write = (config: object) =>
      writeFile(path.resolve(dir, 'package.json'), JSON.stringify({ name: 'app', ...config }));

    await write({ prettier: '@company/prettier-config', stylelint: { extends: 'stylelint-config-standard' } });
    expect((await analyzeUsage(dir, '@company/prettier-config')).hits).toEqual([
      { file: 'package.json', line: 1, kind: 'config', specifier: 'prettier config' },
    ]);
    expect((await analyzeUsage(dir, 'stylelint-config-standard')).hits).toEqual([
      { file: 'package.json', line: 1, kind: 'config', specifier: 'stylelint config' },
    ]);

    await write({ prettier: { overrides: [{ files: '*.ts', options: { parser: 'typescript' } }] } });
    expect((await analyzeUsage(dir, 'typescript')).hits).toEqual([]);
  });

  it('detects package references in package.json config keys, .husky/*, and Dockerfile', async () => {
    const dir = await makeTempProject();
    await mkdir(path.resolve(dir, '.husky'), { recursive: true });
    await writeFile(
      path.resolve(dir, 'package.json'),
      JSON.stringify({
        name: 'app',
        jest: { preset: 'ts-jest' },
        'lint-staged': { '*.ts': ['prettier --write'] },
      }),
    );
    await writeFile(path.resolve(dir, '.husky', 'pre-commit'), 'npx eslint .\n');
    await writeFile(path.resolve(dir, 'Dockerfile'), 'RUN npm install -g pm2\n');

    const jestUsage = await analyzeUsage(dir, 'ts-jest');
    expect(jestUsage.isUsedInConfig).toBe(true);
    expect(jestUsage.hits[0]).toMatchObject({ file: 'package.json', kind: 'config', specifier: 'jest config' });

    const huskyUsage = await analyzeUsage(dir, 'eslint');
    expect(huskyUsage.isUsedInConfig).toBe(true);
    expect(huskyUsage.hits[0].file).toBe('.husky/pre-commit');

    const dockerUsage = await analyzeUsage(dir, 'pm2');
    expect(dockerUsage.isUsedInConfig).toBe(true);
    expect(dockerUsage.hits[0].file).toBe('Dockerfile');
  });

  it('scans config dot-directories like .storybook and .vitepress while skipping other hidden directories', async () => {
    const dir = await makeTempProject();
    await mkdir(path.resolve(dir, '.storybook'), { recursive: true });
    await mkdir(path.resolve(dir, '.vitepress'), { recursive: true });
    await mkdir(path.resolve(dir, '.secret-cache'), { recursive: true });

    await writeFile(
      path.resolve(dir, '.storybook', 'main.ts'),
      [
        "import type { StorybookConfig } from '@storybook/react-vite';",
        "export default { addons: ['@storybook/addon-essentials'] };",
      ].join('\n'),
    );
    await writeFile(
      path.resolve(dir, '.vitepress', 'config.mts'),
      "import { defineConfig } from 'vitepress';\nexport default defineConfig({});\n",
    );
    await writeFile(
      path.resolve(dir, '.secret-cache', 'ignored.ts'),
      "import x from 'should-not-scan';\n",
    );

    const storybookUsage = await analyzeUsage(dir, '@storybook/react-vite');
    expect(storybookUsage.isUsedInSource).toBe(false);
    expect(storybookUsage.hits[0]).toMatchObject({
      file: '.storybook/main.ts',
      kind: 'type-import',
    });
    expect(storybookUsage.scannedDirs).toEqual(['.storybook', '.vitepress']);

    const addonUsage = await analyzeUsage(dir, '@storybook/addon-essentials');
    expect(addonUsage.isUsedInConfig).toBe(true);
    expect(addonUsage.hits[0]).toMatchObject({ file: '.storybook/main.ts', kind: 'config' });

    const vitepressUsage = await analyzeUsage(dir, 'vitepress');
    expect(vitepressUsage.isUsedInSource).toBe(true);
    expect(vitepressUsage.hits[0].file).toBe('.vitepress/config.mts');

    const ignoredUsage = await analyzeUsage(dir, 'should-not-scan');
    expect(ignoredUsage.isUsedInSource).toBe(false);
    expect(ignoredUsage.hits).toEqual([]);
  });

  it('skips top-level directory entries declared in .gitignore', async () => {
    const dir = await makeTempProject();
    await mkdir(path.resolve(dir, 'src'), { recursive: true });
    await mkdir(path.resolve(dir, 'out'), { recursive: true });
    await mkdir(path.resolve(dir, '.output'), { recursive: true });
    await mkdir(path.resolve(dir, 'storybook-static'), { recursive: true });

    await writeFile(
      path.resolve(dir, '.gitignore'),
      [
        '# build outputs',
        'out/',
        '/.output/',
        'storybook-static/',
        '*.log',
        '!important/',
      ].join('\n'),
    );
    await writeFile(path.resolve(dir, 'src', 'index.ts'), "import x from 'active-pkg';\n");
    await writeFile(path.resolve(dir, 'out', 'bundle.js'), "import y from 'generated-pkg';\n");
    await writeFile(path.resolve(dir, '.output', 'server.mjs'), "import z from 'generated-pkg';\n");
    await writeFile(path.resolve(dir, 'storybook-static', 'assets.js'), "import s from 'generated-pkg';\n");

    const activeUsage = await analyzeUsage(dir, 'active-pkg');
    expect(activeUsage.isUsedInSource).toBe(true);
    expect(activeUsage.scannedDirs).toEqual(['src']);

    const generatedUsage = await analyzeUsage(dir, 'generated-pkg');
    expect(generatedUsage.isUsedInSource).toBe(false);
    expect(generatedUsage.hits).toEqual([]);
  });

  it('detects multi-line ES imports, re-exports, require, and dynamic imports with accurate line numbers', async () => {
    const dir = await makeTempProject();
    await mkdir(path.resolve(dir, 'src'), { recursive: true });
    await writeFile(
      path.resolve(dir, 'src', 'multi.ts'),
      [
        'import {',
        '  useState,',
        '  useEffect,',
        '} from "react";',
        '',
        'export {',
        '  debounce,',
        '} from "lodash/debounce";',
        '',
        'const pkg = require(',
        '  "chalk"',
        ');',
        '',
        'const lazy = import(',
        '  "zod"',
        ');',
        '',
        'const x = "not an import";',
        'const y = "unrelated";',
      ].join('\n'),
    );

    const reactUsage = await analyzeUsage(dir, 'react');
    expect(reactUsage.isUsedInSource).toBe(true);
    expect(reactUsage.hits).toEqual([
      { file: 'src/multi.ts', line: 1, kind: 'import', specifier: 'react' },
    ]);

    const lodashUsage = await analyzeUsage(dir, 'lodash');
    expect(lodashUsage.isUsedInSource).toBe(true);
    expect(lodashUsage.hits).toEqual([
      { file: 'src/multi.ts', line: 6, kind: 'import', specifier: 'lodash/debounce' },
    ]);

    const chalkUsage = await analyzeUsage(dir, 'chalk');
    expect(chalkUsage.isUsedInSource).toBe(true);
    expect(chalkUsage.hits).toEqual([
      { file: 'src/multi.ts', line: 10, kind: 'require', specifier: 'chalk' },
    ]);

    const zodUsage = await analyzeUsage(dir, 'zod');
    expect(zodUsage.isUsedInSource).toBe(true);
    expect(zodUsage.hits).toEqual([
      { file: 'src/multi.ts', line: 14, kind: 'dynamic-import', specifier: 'zod' },
    ]);
  });

  it('does not cross newlines outside braces in semicolon-free code or match prose inside exported blocks', async () => {
    const dir = await makeTempProject();
    await mkdir(path.resolve(dir, 'src'), { recursive: true });
    await writeFile(
      path.resolve(dir, 'src', 'no-semi.ts'),
      [
        'export const x = 1',
        'import { foo } from "react"',
        '',
        'export function f() {',
        '  // copied from "lodash"',
        '}',
      ].join('\n'),
    );

    const reactUsage = await analyzeUsage(dir, 'react');
    expect(reactUsage.isUsedInSource).toBe(true);
    expect(reactUsage.hits).toEqual([
      { file: 'src/no-semi.ts', line: 2, kind: 'import', specifier: 'react' },
    ]);

    const lodashUsage = await analyzeUsage(dir, 'lodash');
    expect(lodashUsage.isUsedInSource).toBe(false);
    expect(lodashUsage.hits).toEqual([]);
  });
});

describe('commented-out source usage', () => {
  it('ignores imports and requires in line and block comments', async () => {
    const dir = await makeTempProject();
    await mkdir(path.resolve(dir, 'src'), { recursive: true });
    await writeFile(
      path.resolve(dir, 'src', 'index.ts'),
      [
        "// import foo from 'lodash';",
        "/* const x = require('chalk'); */",
        '/**',
        " * import bar from 'express';",
        " * const y = await import('ms');",
        ' */',
        'const url = "https://example.com//not-a-comment";',
        "const tpl = `https://example.com/${'x'}`;",
        "import baz from 'debug'; // import qux from 'semver';",
        "const z = require('ms'); /* require('chalk'); */",
        "const w = /* note */ require('uuid');",
      ].join('\n'),
    );

    for (const pkg of ['lodash', 'chalk', 'express', 'semver']) {
      const usage = await analyzeUsage(dir, pkg);
      expect(usage.isUsedInSource).toBe(false);
      expect(usage.hits).toEqual([]);
    }

    const debugUsage = await analyzeUsage(dir, 'debug');
    expect(debugUsage.hits.map((h) => ({ line: h.line, kind: h.kind }))).toEqual([
      { line: 9, kind: 'import' },
    ]);

    const msUsage = await analyzeUsage(dir, 'ms');
    expect(msUsage.hits.map((h) => ({ line: h.line, kind: h.kind }))).toEqual([
      { line: 10, kind: 'require' },
    ]);

    const uuidUsage = await analyzeUsage(dir, 'uuid');
    expect(uuidUsage.hits.map((h) => ({ line: h.line, kind: h.kind }))).toEqual([
      { line: 11, kind: 'require' },
    ]);
  });
});
