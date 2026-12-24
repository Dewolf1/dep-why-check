import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
        --json           Output one JSON object or an array for multiple packages
        --offline        Skip npm registry and OSV vulnerability lookups
        --no-color       Disable ANSI colors in terminal output
        --verbose        Show full Checked / Not checked breakdown
        --all-paths      Show every dependency chain to the package, not just the shortest (up to 100 per copy)
        --timeout <ms>   Network timeout in milliseconds for registry/OSV lookups (default: 2500)
        --cwd <dir>      Project directory to inspect (default: current directory)
        -h, --help       Show this help message
        -v, --version    Show version number

      Examples:
        depwhy lodash
        depwhy debug --offline
        npx depwhy chalk debug ms --json"
    `);
    logSpy.mockRestore();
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

  it('exits with code 1 when package is not in lockfile', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await runCli(['nonexistent-pkg', '--cwd', fixtureDir, '--offline', '--no-color']);
    expect(code).toBe(1);
    expect(logSpy.mock.calls[0][0]).toContain('not in your lockfile');
    logSpy.mockRestore();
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
});
