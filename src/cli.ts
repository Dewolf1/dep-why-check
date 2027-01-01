#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { formatJson } from './formatters/json.js';
import { formatTerminal } from './formatters/terminal.js';
import { inspectPackages } from './index.js';

export const HELP_TEXT = `Usage: depwhy <package> [package...] [options]
       npx depwhy <package> [package...] [options]

Explain why one or more packages are in your JS project's dependency tree, in plain English.

Options:
  --json           Output one JSON object or an array for multiple packages
  --offline        Skip npm registry and OSV vulnerability lookups
  --color          Use ANSI colors even when the output is piped or logged
  --no-color       Disable ANSI colors in terminal output
  --verbose        Show full Checked / Not checked breakdown
  --all-paths      Show every dependency chain to the package, not just the shortest (up to 100 per copy)
  --fail-on-vuln   Exit with code 1 if OSV reports any known vulnerabilities, or cannot be checked
  --min-severity <level>  Minimum OSV severity for --fail-on-vuln (low, moderate, high, critical)
  --fail-on-unused Exit with code 1 if a direct dependency verdict is LIKELY SAFE
  --timeout <ms>   Network timeout in milliseconds for registry/OSV lookups (default: 2500)
  --cwd <dir>      Project directory to inspect (default: current directory)
  -h, --help       Show this help message
  -v, --version    Show version number

Examples:
  depwhy lodash
  depwhy debug --offline
  npx depwhy chalk debug ms --json`;

const SEVERITY_LEVELS = {
  low: 1,
  moderate: 2,
  high: 3,
  critical: 4,
} as const;

type SeverityLevel = keyof typeof SEVERITY_LEVELS;

function parseSeverityFlag(raw: string): SeverityLevel | undefined {
  const normalized = raw.trim().toLowerCase();
  return normalized in SEVERITY_LEVELS ? (normalized as SeverityLevel) : undefined;
}

export function parseVulnerabilitySeverity(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'medium') return SEVERITY_LEVELS.moderate;
  if (normalized in SEVERITY_LEVELS) return SEVERITY_LEVELS[normalized as SeverityLevel];
  if (/^\d+(?:\.\d+)?$/.test(normalized)) {
    const score = Number.parseFloat(normalized);
    if (score >= 9.0) return SEVERITY_LEVELS.critical;
    if (score >= 7.0) return SEVERITY_LEVELS.high;
    if (score >= 4.0) return SEVERITY_LEVELS.moderate;
    if (score > 0) return SEVERITY_LEVELS.low;
  }
  return undefined;
}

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
        color: { type: 'boolean', default: false },
        'no-color': { type: 'boolean', default: false },
        verbose: { type: 'boolean', default: false },
        'all-paths': { type: 'boolean', default: false },
        'fail-on-vuln': { type: 'boolean', default: false },
        'min-severity': { type: 'string' },
        'fail-on-unused': { type: 'boolean', default: false },
        timeout: { type: 'string' },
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

  if (!positionals.length || positionals.some((name) => !name)) {
    console.error('Error: Please provide a package name.\n');
    console.error(HELP_TEXT);
    return 1;
  }

  if (values['fail-on-vuln'] && values.offline) {
    console.error('Error: --fail-on-vuln needs the OSV lookup that --offline skips. Use only one of them.');
    return 1;
  }

  let minSeverity: SeverityLevel | undefined;
  if (values['min-severity'] !== undefined) {
    minSeverity = parseSeverityFlag(values['min-severity']);
    if (!minSeverity) {
      console.error(
        `Error: Invalid --min-severity value "${values['min-severity']}". Expected one of: low, moderate, high, critical.`,
      );
      return 1;
    }
  }

  let timeoutMs: number | undefined;
  if (values.timeout !== undefined) {
    const trimmed = values.timeout.trim();
    const parsedTimeout = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
    if (!Number.isSafeInteger(parsedTimeout) || parsedTimeout <= 0) {
      console.error(
        `Error: Invalid --timeout value "${values.timeout}". Expected a positive integer in milliseconds.`,
      );
      return 1;
    }
    timeoutMs = parsedTimeout;
  }

  try {
    const reports = await inspectPackages(positionals, {
      cwd: values.cwd,
      offline: values.offline,
      timeoutMs,
      allPaths: values['all-paths'],
    });

    if (values.json) {
      console.log(formatJson(reports.length === 1 ? reports[0] : reports));
    } else {
      const color = values['no-color'] ? false : values.color || undefined;
      for (const report of reports) {
        console.log(formatTerminal(report, { color, verbose: values.verbose }));
      }
    }

    const hasMissing = reports.some((report) => !report.graph.found);
    const minRank = minSeverity ? SEVERITY_LEVELS[minSeverity] : undefined;
    const hasVuln =
      values['fail-on-vuln'] &&
      reports.some((report) =>
        report.vulnerabilities.vulnerabilities.some((vuln) => {
          if (minRank === undefined) return true;
          const rank = parseVulnerabilitySeverity(vuln.severity);
          return rank !== undefined && rank >= minRank;
        }),
      );
    const unchecked = values['fail-on-vuln']
      ? reports.filter((report) => report.graph.found && report.vulnerabilities.skippedReason)
      : [];
    for (const { packageName, vulnerabilities } of unchecked) {
      console.error(
        `Error: --fail-on-vuln could not check ${packageName}: ${vulnerabilities.skippedReason}`,
      );
    }
    const hasUnusedDirect =
      values['fail-on-unused'] &&
      reports.some(
        (report) =>
          report.graph.found &&
          report.graph.blastRadius.isDirectDependency &&
          report.verdict.safeToRemove === 'yes',
      );
    return hasMissing || hasVuln || unchecked.length > 0 || hasUnusedDirect ? 1 : 0;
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

