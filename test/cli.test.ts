import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HELP_TEXT, runCli } from '../src/cli.js';
import { formatTerminal } from '../src/formatters/terminal.js';
import { inspectPackage } from '../src/index.js';

vi.mock('node:fs/promises', { spy: true });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(__dirname, 'fixtures', 'express-app');
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CLI', () => {
  it('matches --help output snapshot', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await runCli(['--help']);
    expect(code).toBe(0);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls[0][0]).toBe(HELP_TEXT);
    expect(logSpy.mock.calls[0][0]).toMatchInlineSnapshot(`
      "Usage: depwhy <package> [package...] [options]
             npx depwhy <package> [package...] [options]

      Explain why one or more packages are in your JS project's dependency tree, in plain English.

      Options:
        --format <terminal|json|markdown>  Output format (default: terminal)
        --json           Alias for --format json (one object or an array for multiple packages)
        --offline        Skip npm registry and OSV vulnerability lookups
        --color          Use ANSI colors even when the output is piped or logged
        --no-color       Disable ANSI colors in terminal output
        --verbose        Show full Checked / Not checked breakdown
        --all-paths      Show every dependency chain to the package, not just the shortest (up to 100 per copy)
        --fail-on-vuln   Exit with code 1 if OSV reports any known vulnerabilities, or cannot be checked
        --fail-on-unused Exit with code 1 if a direct dependency verdict is LIKELY SAFE
        --timeout <ms>   Network timeout in milliseconds for registry/OSV lookups (default: 2500)
        --cwd <dir>      Project directory to inspect (default: current directory)
        -h, --help       Show this help message
        -v, --version    Show version number

      Examples:
        depwhy lodash
        depwhy debug --offline
        depwhy lodash --format markdown
        npx depwhy chalk debug ms --json"
    `);
    logSpy.mockRestore();
  });

  it.each([
    ['terminal', [], ['express']],
    ['json', ['--json'], ['express']],
    ['json', ['--json'], ['express', 'ms']],
  ] as const)('matches legacy output for --format %s (%s, %s)', async (format, flags, names) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const args = [...names, '--cwd', fixtureDir, '--offline', '--no-color'];
    expect(await runCli([...args, ...flags])).toBe(0);
    const legacy = log.mock.calls.slice();
    log.mockClear();
    expect(await runCli([...args, '--format', format])).toBe(0);
    expect(log.mock.calls).toEqual(legacy);
  });

  it.each([['--format', 'html'], ['--json', '--format', 'markdown']])(
    'rejects invalid or conflicting formats (%s %s)',
    async (...flags) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await runCli(['express', '--offline', ...flags])).toBe(1);
      expect(error.mock.calls[0][0]).toMatch(/^Error: (Invalid --format|--json cannot be combined)/);
    },
  );

  it('renders Markdown reports in order with usage, alternatives and missing packages', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await runCli([
      'express', 'lodash', 'missing-pkg', '--cwd', fixtureDir, '--format=markdown', '--offline', '--color',
    ]);
    expect(code).toBe(1);
    const output = log.mock.calls.map(([text]) => text).join('\n');
    expect(output.match(/^## `[^\n`]+`/gm)).toEqual(['## `express`', '## `lodash`', '## `missing-pkg`']);
    expect(output).toMatch(/## `express` v4\.\d+\.\d+ · [\d.]+ \w+B/);
    expect(output).toContain('**DO NOT REMOVE**');
    expect(output).toContain('```text\nexpress-app@1.0.0 -> express@');
    expect(output).toContain('`src/index.js:1`');
    expect(output).toContain('offline mode');
    expect(output).not.toContain('No known OSV vulnerabilities');
    expect(output).toContain('Native ES methods or es-toolkit');
    expect(output).toContain('missing-pkg is not in your lockfile');
    expect(output).not.toContain('\x1b');
  });

  it('shows all requested chains and linked OSV findings even when the vulnerability gate fails', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const vulns = [
      { id: 'GHSA-example', summary: 'Example advisory' },
      { id: 'GHSA-link', references: [{ type: 'ADVISORY', url: 'https://example.org/a(b)' }] },
    ];
    vi.stubGlobal('fetch', async (url: string) =>
      Response.json(url.includes('osv.dev') ? { vulns } : {}),
    );
    try {
      const code = await runCli([
        'ms', '--cwd', fixtureDir, '--format', 'markdown', '--all-paths', '--fail-on-vuln',
      ]);
      expect(code).toBe(1);
      const output = log.mock.calls[0][0];
      expect(output).toContain('[GHSA-example](https://osv.dev/vulnerability/GHSA-example)');
      expect(output).toContain('[GHSA-link](https://example.org/a%28b%29)');
      expect(output).toContain('Example advisory');
      expect(output).toContain('my-ms (alias of ms@2.1.3)');
      expect(output).toMatch(/send@\S+ -> ms@/);
      expect(output).toMatch(/body-parser@\S+ -> debug@\S+ -> ms@/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('outputs valid JSON with --json --offline on fixture', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await runCli(['ms', '--cwd', fixtureDir, '--offline', '--json']);
    expect(code).toBe(0);

    const parsed = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(parsed.packageName).toBe('ms');
    expect(parsed.graph.instances.length).toBeGreaterThanOrEqual(2);
    expect(parsed.registry.skippedReason).toBe('offline mode');
    logSpy.mockRestore();
  });

  it('reports packages in argument order as one JSON array with a shared project scan', async () => {
    const read = vi.mocked(readFile).mockClear();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await runCli(['ms', 'express', '--cwd', fixtureDir, '--offline', '--json', '--all-paths']);

    expect(code).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    const reports = JSON.parse(log.mock.calls[0][0]);
    expect(reports).toMatchObject([
      { packageName: 'ms', usage: { isUsedInSource: false } },
      { packageName: 'express', usage: { isUsedInSource: true } },
    ]);
    for (const report of reports) {
      expect(report.graph.instances[0].allChains).toBeDefined();
      expect(report.registry.skippedReason).toBe('offline mode');
    }
    for (const file of ['package-lock.json', 'src/index.js']) {
      expect(read.mock.calls.filter(([name]) => name === path.join(fixtureDir, file))).toHaveLength(1);
    }
  });

  it('prints every terminal report and exits with code 1 if any package is missing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await runCli([
      'express', 'nonexistent-pkg', 'ms', '--cwd', fixtureDir, '--offline', '--no-color', '--verbose',
    ]);

    expect(code).toBe(1);
    const output = log.mock.calls.map(([text]) => text).join('\n');
    expect(output.match(/^depwhy \S+/gm)).toEqual(['depwhy express', 'depwhy nonexistent-pkg', 'depwhy ms']);
    expect(output).toContain('not in your lockfile');
    expect(output.match(/Checked \/ Not checked/g)).toHaveLength(2);
  });

  it('keeps script, config and import matches separate in a shared scan', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'depwhy-multi-'));
    tempDirs.push(dir);
    await cp(path.join(fixtureDir, 'package-lock.json'), path.join(dir, 'package-lock.json'));
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { clean: 'rimraf dist' } }));
    const config = path.join(dir, 'app.config.ts');
    await writeFile(config, "import debounce from 'lodash/debounce'; const plugin = 'express';\n");

    const read = vi.mocked(readFile).mockClear();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await runCli(['lodash', 'express', 'rimraf', '--cwd', dir, '--offline', '--json']);

    expect(code).toBe(0);
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject([
      { usage: { hits: [{ kind: 'import', specifier: 'lodash/debounce' }] } },
      { usage: { hits: [{ kind: 'config', specifier: 'express' }] } },
      { usage: { hits: [{ kind: 'script', specifier: 'scripts.clean' }] } },
    ]);
    expect(read.mock.calls.filter(([name]) => name === config)).toHaveLength(1);
  });

  it('renders "registry check skipped: <reason>" when network fails', async () => {
    const failingFetch = (async () => {
      throw new Error('network unreachable');
    }) as unknown as typeof fetch;

    const report = await inspectPackage('debug', {
      cwd: fixtureDir,
      fetchFn: failingFetch,
    });
    const rendered = formatTerminal(report, { color: false });
    expect(rendered).toContain('registry check skipped: registry error (network unreachable)');
  });

  it('lets --color, --no-color, FORCE_COLOR and NO_COLOR decide about colors', async () => {
    const isTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const isColored = async (
      flags: string[],
      env: { FORCE_COLOR?: string; NO_COLOR?: string },
      tty = false,
    ): Promise<boolean> => {
      vi.stubEnv('FORCE_COLOR', env.FORCE_COLOR);
      vi.stubEnv('NO_COLOR', env.NO_COLOR);
      Object.defineProperty(process.stdout, 'isTTY', { value: tty, configurable: true });
      logSpy.mockClear();
      await runCli(['ms', '--cwd', fixtureDir, '--offline', ...flags]);
      return String(logSpy.mock.calls[0][0]).includes('\x1b[');
    };

    try {
      expect(await isColored([], {})).toBe(false);
      expect(await isColored([], {}, true)).toBe(true);
      expect(await isColored([], { NO_COLOR: '1' }, true)).toBe(false);

      expect(await isColored(['--color'], {})).toBe(true);
      expect(await isColored(['--color'], { NO_COLOR: '1' })).toBe(true);
      expect(await isColored(['--color'], { FORCE_COLOR: '0' })).toBe(true);
      expect(await isColored(['--no-color'], { FORCE_COLOR: '1' }, true)).toBe(false);
      expect(await isColored(['--color', '--no-color'], {}, true)).toBe(false);

      for (const value of ['1', '3', 'true']) {
        expect(await isColored([], { FORCE_COLOR: value })).toBe(true);
        expect(await isColored([], { FORCE_COLOR: value, NO_COLOR: '1' })).toBe(true);
      }
      expect(await isColored([], { FORCE_COLOR: '' })).toBe(false);
      expect(await isColored([], { FORCE_COLOR: '0' }, true)).toBe(false);
      expect(await isColored([], { FORCE_COLOR: 'false' }, true)).toBe(false);
    } finally {
      if (isTTY) Object.defineProperty(process.stdout, 'isTTY', isTTY);
      else Reflect.deleteProperty(process.stdout, 'isTTY');
      logSpy.mockRestore();
    }
  });

  it('exits with code 1 when package is not in lockfile', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await runCli(['nonexistent-pkg', '--cwd', fixtureDir, '--offline', '--no-color']);
    expect(code).toBe(1);
    expect(logSpy.mock.calls[0][0]).toContain('not in your lockfile');
    logSpy.mockRestore();
  });

  it.each([
    ['registry', 'OSV'],
    ['OSV', 'registry'],
  ])('reports a successful %s lookup separately from a skipped %s lookup', async (checked, skipped) => {
    const report = await inspectPackage('ms', { cwd: fixtureDir, offline: true });
    if (checked === 'registry') delete report.registry.skippedReason;
    else delete report.vulnerabilities.skippedReason;

    const output = formatTerminal(report, { color: false });
    expect(output).toContain(
      `scripts, config, ${checked} · Not checked: dynamic imports, runtime plugins, ${skipped} (--verbose`,
    );
  });

  it('detects lodash when imported, shows on-disk size, pluralizes file(s), and prints Checked/Not checked', async () => {
    const msReport = await inspectPackage('ms', { cwd: fixtureDir, offline: true });
    const msRendered = formatTerminal(msReport, { color: false });
    expect(msRendered).toContain('total');
    expect(msRendered).toContain('my-ms (alias of ms@');
    expect(msRendered).toContain('express-app (via my-ms)');
    expect(msRendered).toContain('scanned 1 file across 1 directory');
    expect(msRendered).toContain('Affects 1 direct dependency.');
    expect(msRendered).not.toContain('3 of 3 copies');
    expect(msRendered).toContain('(--verbose for details)');
    expect(msRendered).not.toContain('Checked / Not checked');

    const msVerbose = formatTerminal(msReport, { color: false, verbose: true });
    expect(msVerbose).toContain('Checked / Not checked');
    expect(msVerbose).toContain('Affects 1 direct dependency: express.');
    expect(msVerbose).toContain('scanned 1 file across 1 directory (src)');

    const rimrafReport = await inspectPackage('rimraf', { cwd: fixtureDir, offline: true });
    const rimrafRendered = formatTerminal(rimrafReport, { color: false });
    expect(rimrafRendered).toContain('LIKELY SAFE');

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'depcheck-why-lodash-'));
    tempDirs.push(tmpDir);
    await cp(path.join(fixtureDir, 'package.json'), path.join(tmpDir, 'package.json'));
    await cp(path.join(fixtureDir, 'package-lock.json'), path.join(tmpDir, 'package-lock.json'));
    await symlink(path.join(fixtureDir, 'node_modules'), path.join(tmpDir, 'node_modules'), 'junction');
    await writeFile(path.join(tmpDir, 'index.js'), "const _ = require('lodash');\n");

    const lodashReport = await inspectPackage('lodash', { cwd: tmpDir, offline: true });
    expect(lodashReport.usage.isUsedInSource).toBe(true);
    expect(lodashReport.verdict.safeToRemove).toBe('no');
    expect(lodashReport.size.installedOnDisk).toBe(true);
    expect(lodashReport.size.bytes).toBeGreaterThan(0);
    const lodashRendered = formatTerminal(lodashReport, { color: false });
    expect(lodashRendered).not.toContain('DO NOT REMOVE — DO NOT REMOVE');
  });

  it('uses the lockfile paths to find the command of a nested package', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'depcheck-why-bin-'));
    tempDirs.push(tmpDir);
    await writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'app', workspaces: ['web'], scripts: { build: 'tsc -p web' } }),
    );
    await writeFile(
      path.join(tmpDir, 'package-lock.json'),
      JSON.stringify({
        name: 'app',
        lockfileVersion: 3,
        packages: {
          '': { name: 'app', workspaces: ['web'] },
          'node_modules/web': { resolved: 'web', link: true },
          web: { name: 'web', devDependencies: { typescript: '^5.0.0' } },
          'web/node_modules/typescript': { version: '5.7.2', dev: true, bin: { tsc: 'bin/tsc' } },
        },
      }),
    );
    const installed = path.join(tmpDir, 'web', 'node_modules', 'typescript');
    await mkdir(installed, { recursive: true });
    await writeFile(
      path.join(installed, 'package.json'),
      JSON.stringify({ name: 'typescript', version: '5.7.2', bin: { tsc: 'bin/tsc' } }),
    );

    const report = await inspectPackage('typescript', { cwd: tmpDir, offline: true });
    expect(report.usage.isUsedInScripts).toBe(true);
  });

  it('labels chains by root kind and collapses directory list unless --verbose is passed', async () => {
    const msReport = await inspectPackage('ms', { cwd: fixtureDir, offline: true });
    const rendered = formatTerminal(msReport, { color: false });
    expect(rendered).toContain('express-app@1.0.0 -> express@4.22.3 -> debug@2.6.9 -> ms@2.0.0 [prod]');
    expect(rendered).not.toContain('express@4.22.3 [prod] ->');
  });

  it('reports how many copies ship to production when reachable by both prod and dev paths', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'depcheck-why-prod-dev-'));
    tempDirs.push(tmpDir);
    await writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'prod-dev-app',
        version: '1.0.0',
        dependencies: { 'prod-parent': '1.0.0' },
        devDependencies: { 'dev-parent': '1.0.0' },
      }),
    );
    await writeFile(
      path.join(tmpDir, 'package-lock.json'),
      JSON.stringify({
        name: 'prod-dev-app',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': {
            name: 'prod-dev-app',
            version: '1.0.0',
            dependencies: { 'prod-parent': '1.0.0' },
            devDependencies: { 'dev-parent': '1.0.0' },
          },
          'node_modules/prod-parent': {
            version: '1.0.0',
            dependencies: { shared: '2.0.0' },
          },
          'node_modules/dev-parent': {
            version: '1.0.0',
            dev: true,
            dependencies: { shared: '1.0.0' },
          },
          'node_modules/shared': { version: '2.0.0' },
          'node_modules/dev-parent/node_modules/shared': { version: '1.0.0', dev: true },
        },
      }),
    );

    const report = await inspectPackage('shared', { cwd: tmpDir, offline: true });
    const rendered = formatTerminal(report, { color: false });
    expect(rendered).toContain('1 of 2 copies ships to production.');
    expect(rendered).toContain('Affects 2 direct dependencies.');
  });

  it('renders every chain with allPaths and exposes them in JSON via --all-paths', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'depcheck-why-all-paths-'));
    tempDirs.push(tmpDir);
    await writeFile(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'multi-path-app',
        version: '1.0.0',
        dependencies: { 'alpha-parent': '1.0.0', 'beta-parent': '1.0.0' },
      }),
    );
    await writeFile(
      path.join(tmpDir, 'package-lock.json'),
      JSON.stringify({
        name: 'multi-path-app',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': {
            name: 'multi-path-app',
            version: '1.0.0',
            dependencies: { 'alpha-parent': '1.0.0', 'beta-parent': '1.0.0' },
          },
          'node_modules/alpha-parent': { version: '1.0.0', dependencies: { shared: '1.0.0' } },
          'node_modules/beta-parent': { version: '1.0.0', dependencies: { shared: '1.0.0' } },
          'node_modules/shared': { version: '1.0.0' },
        },
      }),
    );

    const report = await inspectPackage('shared', { cwd: tmpDir, offline: true, allPaths: true });
    expect(report.graph.instances[0].allChains).toHaveLength(2);
    const rendered = formatTerminal(report, { color: false });
    expect(rendered).toContain('multi-path-app@1.0.0 -> alpha-parent@1.0.0 -> shared@1.0.0 [prod]');
    expect(rendered).toContain('multi-path-app@1.0.0 -> beta-parent@1.0.0 -> shared@1.0.0 [prod]');

    const defaultReport = await inspectPackage('shared', { cwd: tmpDir, offline: true });
    expect(defaultReport.graph.instances[0].allChains).toBeUndefined();

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await runCli(['shared', '--cwd', tmpDir, '--offline', '--json', '--all-paths']);
    expect(code).toBe(0);
    const parsed = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(parsed.graph.instances[0].allChains).toHaveLength(2);
    logSpy.mockRestore();
  });

  it('shows publish dates per installed version when multiple versions exist', async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('registry.npmjs.org')) {
        return new Response(
          JSON.stringify({
            'dist-tags': { latest: '2.1.3' },
            time: {
              '2.0.0': '2017-05-16T12:26:06.610Z',
              '2.1.3': '2020-12-08T13:54:35.223Z',
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ vulns: [] }), { status: 200 });
    }) as typeof fetch;

    const report = await inspectPackage('ms', { cwd: fixtureDir, fetchFn: mockFetch });
    const rendered = formatTerminal(report, { color: false });
    expect(rendered).toContain('depwhy ms');
    expect(rendered).toContain('Installed: v2.0.0 (2017-05-16), v2.1.3 (2020-12-08)');
  });

  it('truncates long Required by and What Would Break dependent lists unless --verbose is passed', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'depwhy-many-deps-'));
    tempDirs.push(tmpDir);
    const parentNames = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'];
    const packages: Record<string, { name?: string; version: string; dependencies?: Record<string, string> }> = {
      '': {
        name: 'many-deps-app',
        version: '1.0.0',
        dependencies: Object.fromEntries(parentNames.map((n) => [n, '1.0.0'])),
      },
      'node_modules/target': { version: '1.0.0' },
    };
    for (const p of parentNames) {
      packages[`node_modules/${p}`] = { version: '1.0.0', dependencies: { target: '1.0.0' } };
    }
    await writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'many-deps-app', version: '1.0.0' }));
    await writeFile(
      path.join(tmpDir, 'package-lock.json'),
      JSON.stringify({ name: 'many-deps-app', version: '1.0.0', lockfileVersion: 3, packages }),
    );

    const report = await inspectPackage('target', { cwd: tmpDir, offline: true });
    const compact = formatTerminal(report, { color: false });
    expect(compact).toContain('p1, p2, p3, p4, p5 (+2 more; --verbose for all)');
    expect(compact).not.toContain('p7');

    const verbose = formatTerminal(report, { color: false, verbose: true });
    expect(verbose).toContain('p1, p2, p3, p4, p5, p6, p7');
    expect(verbose).not.toContain('--verbose for all');
  });

  it('rejects invalid --timeout values and forwards valid timeoutMs', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runCli(['ms', '--cwd', fixtureDir, '--timeout', 'abc'])).toBe(1);
    expect(await runCli(['ms', '--cwd', fixtureDir, '--timeout', '0'])).toBe(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid --timeout value'));
    errSpy.mockRestore();

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({}), { status: 200 }));
    await inspectPackage('ms', { cwd: fixtureDir, timeoutMs: 5000, fetchFn: fetchMock as typeof fetch });
    // One registry lookup, and an OSV lookup for each of the two installed versions
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('reports a vulnerable nested copy next to a safe hoisted one', async () => {
    const osv = (vulnerable: string, broken?: string) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes('registry.npmjs.org')) return new Response('{}', { status: 200 });
        const { version } = JSON.parse(String(init?.body)) as { version: string };
        if (version === broken) return new Response('', { status: 503 });
        const vulns = version === vulnerable ? [{ id: 'GHSA-nested', summary: 'ReDoS' }] : [];
        return new Response(JSON.stringify({ vulns }), { status: 200 });
      }) as typeof fetch;

    // The fixture installs ms 2.0.0 and 2.1.3.
    const report = await inspectPackage('ms', { cwd: fixtureDir, fetchFn: osv('2.1.3') });
    expect(report.vulnerabilities.vulnerabilities[0].affectedVersions).toEqual(['2.1.3']);
    expect(report.verdict.explanation).toContain('1 known OSV vulnerability found in installed v2.1.3.');
    const rendered = formatTerminal(report, { color: false });
    expect(rendered).toContain('GHSA-nested (v2.1.3) ReDoS');
    expect(rendered).not.toContain('No known OSV vulnerabilities');

    const partial = await inspectPackage('ms', { cwd: fixtureDir, fetchFn: osv('2.1.3', '2.0.0') });
    const partialRendered = formatTerminal(partial, { color: false });
    expect(partialRendered).toContain('vulnerability check skipped: OSV error (HTTP 503) for v2.0.0');
    expect(partialRendered).toContain('GHSA-nested (v2.1.3) ReDoS');
  });

  it('exits 1 under --fail-on-unused only when a direct dependency is LIKELY SAFE', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await runCli(['rimraf', '--cwd', fixtureDir, '--offline', '--fail-on-unused'])).toBe(1);
      expect(await runCli(['express', '--cwd', fixtureDir, '--offline', '--fail-on-unused'])).toBe(0);
      expect(await runCli(['ms', '--cwd', fixtureDir, '--offline', '--fail-on-unused'])).toBe(0);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('exits 1 under --fail-on-vuln when OSV reports vulnerabilities and 0 when clean', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let returnVuln = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('osv.dev')) {
          return new Response(
            JSON.stringify({
              vulns: returnVuln ? [{ id: 'GHSA-test-1', summary: 'Test advisory' }] : [],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ 'dist-tags': { latest: '4.22.3' }, time: {} }), {
          status: 200,
        });
      }),
    );
    try {
      expect(await runCli(['express', '--cwd', fixtureDir, '--fail-on-vuln'])).toBe(1);
      returnVuln = false;
      expect(await runCli(['express', '--cwd', fixtureDir, '--fail-on-vuln'])).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      logSpy.mockRestore();
    }
  });

  it('rejects --fail-on-vuln together with --offline', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runCli(['express', '--cwd', fixtureDir, '--offline', '--fail-on-vuln'])).toBe(1);
    expect(errorSpy.mock.calls).toEqual([
      ['Error: --fail-on-vuln needs the OSV lookup that --offline skips. Use only one of them.'],
    ]);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('exits 1 under --fail-on-vuln when OSV could not be checked', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) =>
        String(input).includes('osv.dev')
          ? new Response('', { status: 503 })
          : new Response(JSON.stringify({ 'dist-tags': { latest: '4.22.3' }, time: {} })),
      ),
    );
    try {
      const args = ['express', 'ms', '--cwd', fixtureDir, '--json'];
      expect(await runCli([...args, '--fail-on-vuln'])).toBe(1);
      expect(errorSpy.mock.calls.flat()).toEqual([
        'Error: --fail-on-vuln could not check express: OSV error (HTTP 503)',
        'Error: --fail-on-vuln could not check ms: OSV error (HTTP 503)',
      ]);
      expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toHaveLength(2);

      errorSpy.mockClear();
      expect(await runCli(args)).toBe(0);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('displays OSV advisory URLs in terminal output and uses OSC 8 links on TTY', async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('registry.npmjs.org')) {
        return new Response(
          JSON.stringify({
            'dist-tags': { latest: '2.1.3' },
            time: { '2.0.0': '2017-05-16T12:26:06.610Z', '2.1.3': '2020-12-08T13:54:35.223Z' },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          vulns: [
            {
              id: 'GHSA-1111-2222-3333',
              summary: 'Example ReDoS vulnerability',
              database_specific: { severity: 'HIGH' },
              references: [{ type: 'ADVISORY', url: 'https://github.com/advisories/GHSA-1111-2222-3333' }],
            },
            {
              id: 'GHSA-4444-5555-6666',
              summary: 'Fallback OSV URL vulnerability',
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const report = await inspectPackage('ms', { cwd: fixtureDir, fetchFn: mockFetch });
    const plain = formatTerminal(report, { color: false });
    expect(plain).toContain('GHSA-1111-2222-3333 (v2.0.0, v2.1.3) [HIGH] Example ReDoS vulnerability');
    expect(plain).toContain('https://github.com/advisories/GHSA-1111-2222-3333');
    expect(plain).toContain('GHSA-4444-5555-6666 (v2.0.0, v2.1.3) Fallback OSV URL vulnerability');
    expect(plain).toContain('https://osv.dev/vulnerability/GHSA-4444-5555-6666');
    expect(plain).not.toContain('\x1b]8;;');

    const origDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      const ttyRendered = formatTerminal(report, { color: true });
      expect(ttyRendered).toContain(
        '\x1b]8;;https://github.com/advisories/GHSA-1111-2222-3333\x07',
      );
    } finally {
      if (origDescriptor) {
        Object.defineProperty(process.stdout, 'isTTY', origDescriptor);
      } else {
        delete (process.stdout as { isTTY?: boolean }).isTTY;
      }
    }
  });
});
