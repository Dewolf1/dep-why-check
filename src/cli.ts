#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { formatJson } from './formatters/json.js';
import { formatTerminal } from './formatters/terminal.js';
import { inspectPackage } from './index.js';

export const HELP_TEXT = `Usage: depwhy <package> [options]
       npx depwhy <package> [options]

Explain why a package is in your JS project's dependency tree, in plain English.

Options:
  --json         Output machine-readable JSON
  --offline      Skip npm registry and OSV vulnerability lookups
  --no-color     Disable ANSI colors in terminal output
  --verbose      Show full Checked / Not checked breakdown
  --all-paths    Show every dependency chain to the package, not just the shortest (up to 100 per copy)
  --cwd <dir>    Project directory to inspect (default: current directory)
  -h, --help     Show this help message
  -v, --version  Show version number

Examples:
  depwhy lodash
  depwhy debug --offline
  npx depwhy chalk --json`;

async function getVersion(): Promise<string> {
  try {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(__dirname, '..', 'package.json');
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export async function runCli(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: 'boolean', default: false },
        offline: { type: 'boolean', default: false },
        'no-color': { type: 'boolean', default: false },
        verbose: { type: 'boolean', default: false },
        'all-paths': { type: 'boolean', default: false },
        cwd: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${msg}\n`);
    console.error(HELP_TEXT);
    return 1;
  }

  const { values, positionals } = parsed;

  if (values.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  if (values.version) {
    console.log(await getVersion());
    return 0;
  }

  const packageName = positionals[0];
  if (!packageName) {
    console.error('Error: Please provide a package name.\n');
    console.error(HELP_TEXT);
    return 1;
  }

  try {
    const report = await inspectPackage(packageName, {
      cwd: values.cwd,
      offline: values.offline,
      allPaths: values['all-paths'],
    });

    if (values.json) {
      console.log(formatJson(report));
    } else {
      const color = values['no-color'] ? false : undefined;
      console.log(formatTerminal(report, { color, verbose: values.verbose }));
    }

    return report.graph.found ? 0 : 1;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${msg}`);
    return 1;
  }
}

let isMain = false;
if (process.argv[1] !== undefined) {
  try {
    isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    isMain = path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMain) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

