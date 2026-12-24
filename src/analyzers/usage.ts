import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { UsageAnalysis, UsageHit } from '../types.js';

const SOURCE_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
]);

// Single-file components: only their <script> blocks are source code, so
// markup text that merely looks like an import must not count as usage.
const SFC_EXTENSIONS = new Set(['.vue', '.svelte']);

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
]);

const ALLOWED_DOT_DIRS = new Set([
  '.github',
  '.husky',
  '.storybook',
  '.vitepress',
  '.docusaurus',
  '.vuepress',
  '.circleci',
  '.devcontainer',
  '.changeset',
  '.vscode',
  '.config',
]);

async function loadSkipDirs(rootDir: string): Promise<Set<string>> {
  const skipDirs = new Set(SKIP_DIRS);
  let raw: string;
  try {
    raw = await readFile(path.resolve(rootDir, '.gitignore'), 'utf8');
  } catch {
    return skipDirs;
  }

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    let entry = line.replace(/^\.\//, '').replace(/^\/+/, '');
    if (!entry.endsWith('/')) continue;
    entry = entry.slice(0, -1);
    if (!entry || entry === '.' || entry === '..') continue;
    if (entry.includes('/') || /[*?[\]]/.test(entry)) continue;
    skipDirs.add(entry);
  }

  return skipDirs;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesPackageSpecifier(specifier: string, packageName: string): boolean {
  return specifier === packageName || specifier.startsWith(`${packageName}/`);
}

const TSCONFIG_RE = /^tsconfig(?:\..+)?\.json$/i;
const PRETTIERRC_RE = /^\.prettierrc(?:\.[^.]+)?$/i;
// A parser is a name built into Prettier, such as "babel" or "typescript", not a package.
const PRETTIER_PARSER_RE = /(['"]?)\bparser\1\s*[:=]\s*(['"]?)[\w-]+\2/g;
// Without an extension, these files are YAML or JSON.
const YAML_RC_RE = /^\.(?:prettier|stylelint)rc(?:\.ya?ml)?$/i;

function isConfigFile(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  if (/\.config\.[^.]+$/i.test(base)) return true;
  if (/^\.babelrc(?:\.[^.]+)?$/i.test(base)) return true;
  if (/^\.eslintrc(?:\.[^.]+)?$/i.test(base)) return true;
  if (/^\.(?:prettier|stylelint)rc(?:\.[^.]+)?$/i.test(base)) return true;
  if (TSCONFIG_RE.test(base)) return true;
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(relPath)) return true;
  if (/^\.husky\/[^/]+$/i.test(relPath)) return true;
  if (/^\.(?:storybook|vitepress)\/.+\.(?:[cm]?[jt]sx?|json|ya?ml)$/i.test(relPath)) return true;
  if (/^Dockerfile(?:\..+)?$/i.test(base)) return true;
  return false;
}

interface ProjectFile {
  path: string;
  isSrc: boolean;
  isCfg: boolean;
}

async function collectFiles(
  rootDir: string,
  currentDir: string,
  files: ProjectFile[],
  scannedDirs: Set<string>,
  skipDirs: Set<string>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  let hasScannedFileInDir = false;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      if (entry.name.startsWith('.') && !ALLOWED_DOT_DIRS.has(entry.name)) continue;
      await collectFiles(
        rootDir,
        path.resolve(currentDir, entry.name),
        files,
        scannedDirs,
        skipDirs,
      );
    } else if (entry.isFile()) {
      const fullPath = path.resolve(currentDir, entry.name);
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      const ext = path.extname(entry.name);
      const isSrc = SOURCE_EXTENSIONS.has(ext) || SFC_EXTENSIONS.has(ext);
      const isCfg = isConfigFile(rel);

      if (isSrc || isCfg) {
        files.push({ path: fullPath, isSrc, isCfg });
        hasScannedFileInDir = true;
      }
    }
  }

  if (hasScannedFileInDir) {
    const relDir = path.relative(rootDir, currentDir).replace(/\\/g, '/') || '.';
    scannedDirs.add(relDir);
  }
}

// Blank out everything outside <script> blocks (keeping newlines, so line
// numbers still match the original file) for .vue/.svelte scanning.
function blankOutsideScriptBlocks(content: string): string {
  const chars: string[] = content.split('').map((c) => (c === '\n' || c === '\r' ? c : ' '));
  for (const match of content.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const start = (match.index ?? 0) + match[0].indexOf('>') + 1;
    for (let i = start; i < start + match[1].length; i++) {
      chars[i] = content[i];
    }
  }
  return chars.join('');
}

function scanSourceContent(relFile: string, content: string): UsageHit[] {
  const hits: UsageHit[] = [];
  const lines = content.split(/\r?\n/);

  const staticImportRe = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"`]([^'"`]+)['"`]/g;
  const requireRe = /\brequire(?:\.resolve)?\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
  const dynamicImportRe = /\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    for (const match of line.matchAll(staticImportRe)) {
      hits.push({ file: relFile, line: lineNum, kind: 'import', specifier: match[1] });
    }
    for (const match of line.matchAll(requireRe)) {
      hits.push({ file: relFile, line: lineNum, kind: 'require', specifier: match[1] });
    }
    for (const match of line.matchAll(dynamicImportRe)) {
      hits.push({ file: relFile, line: lineNum, kind: 'dynamic-import', specifier: match[1] });
    }
  }

  return hits;
}

/** Blank out the comments and trailing commas that tsconfig files allow, keeping every offset. */
function blankJsonExtras(content: string): string {
  const blank = (text: string) => text.replace(/[^\r\n]/g, ' ');
  return content
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (match) =>
      match.startsWith('"') ? match : blank(match),
    )
    .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[\]}])/g, (match) => (match === ',' ? ' ' : match));
}

/** `types: ["babel__core"]` loads `@types/babel__core`, which holds the types of `@babel/core`. */
function matchesTypeReference(reference: string, packageName: string): boolean {
  return (
    matchesPackageSpecifier(reference, packageName) ||
    (packageName.startsWith('@types/') &&
      matchesPackageSpecifier(reference, packageName.slice('@types/'.length)))
  );
}

/**
 * Only the keys that name packages count: `"jsx": "react"` is a compiler mode, not a use of react.
 */
function scanTsconfigContent(relFile: string, rawLines: string[], packageName: string): UsageHit[] {
  const text = blankJsonExtras(rawLines.join('\n'));
  let config: { extends?: unknown; compilerOptions?: { plugins?: unknown; types?: unknown } } | null;
  try {
    config = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return [];
  }

  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);
  const isText = (value: unknown): value is string => typeof value === 'string';
  const options = config?.compilerOptions;
  const specifiers = [
    ...list(config?.extends)
      .filter(isText)
      .filter((name) => matchesPackageSpecifier(name, packageName)),
    ...list(options?.plugins)
      .map((plugin) => (plugin as { name?: unknown } | null | undefined)?.name)
      .filter(isText)
      .filter((name) => matchesPackageSpecifier(name, packageName)),
    ...list(options?.types)
      .filter(isText)
      .filter((name) => matchesTypeReference(name, packageName)),
  ];

  const lines = text.split('\n');
  return [...new Set(specifiers)].map((specifier) => ({
    file: relFile,
    line: lines.findIndex((line) => line.includes(JSON.stringify(specifier))) + 1 || 1,
    kind: 'config',
    specifier,
  }));
}

function scanConfigContent(
  relFile: string,
  lines: string[],
  packageName: string,
  existingHitLines: Set<number>,
): UsageHit[] {
  const base = path.posix.basename(relFile);
  if (TSCONFIG_RE.test(base)) return scanTsconfigContent(relFile, lines, packageName);

  const hits: UsageHit[] = [];
  const isPrettierrc = PRETTIERRC_RE.test(base);
  const escaped = escapeRegExp(packageName);
  const quotedRe = new RegExp(`['"\`](${escaped}(?:/[^'"\`]*)?)['"\`]`);
  const unquotedRe = new RegExp(`(?:^|[\\s:'"\`/,[])(${escaped})(?:$|[\\s:'"\`/,\\]])`);
  const allowUnquoted =
    /^\.github\/workflows\//i.test(relFile) ||
    /^\.husky\//i.test(relFile) ||
    /^Dockerfile/i.test(base) ||
    YAML_RC_RE.test(base);

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    if (existingHitLines.has(lineNum)) continue;
    const line = isPrettierrc ? lines[i].replace(PRETTIER_PARSER_RE, '') : lines[i];
    const match = line.match(quotedRe) ?? (allowUnquoted ? line.match(unquotedRe) : null);
    if (match) {
      hits.push({
        file: relFile,
        line: lineNum,
        kind: 'config',
        specifier: match[1],
      });
    }
  }

  return hits;
}

async function getPackageBinNames(cwd: string, packageName: string): Promise<string[]> {
  const segments = ['node_modules', ...packageName.split('/')];
  const pkgJsonPath = path.resolve(cwd, ...segments, 'package.json');
  try {
    const raw = JSON.parse(await readFile(pkgJsonPath, 'utf8')) as {
      bin?: string | Record<string, string>;
    };
    if (typeof raw.bin === 'string') {
      const fallback = packageName.includes('/') ? packageName.split('/').pop()! : packageName;
      return [fallback];
    }
    if (raw.bin && typeof raw.bin === 'object') {
      return Object.keys(raw.bin);
    }
  } catch {
    // Fall back to package base name
  }
  const baseName = packageName.includes('/') ? packageName.split('/').pop()! : packageName;
  return [baseName];
}

const PKG_CONFIG_KEYS = [
  'jest',
  'babel',
  'eslintConfig',
  'lint-staged',
  'husky',
  'prettier',
  'stylelint',
] as const;

/** A copy of a Prettier config without its `parser` options, which name no package. */
function withoutParsers(config: unknown): unknown {
  return JSON.parse(
    JSON.stringify(config ?? null, (key, value) => (key === 'parser' ? undefined : value)),
  );
}

function containsPackageString(value: unknown, packageName: string): boolean {
  if (typeof value === 'string') {
    return value === packageName || value.startsWith(`${packageName}/`) || new RegExp(`(?:^|\\s)${escapeRegExp(packageName)}(?:$|\\s)`).test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsPackageString(item, packageName));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).some(
      ([k, v]) => k === packageName || containsPackageString(v, packageName),
    );
  }
  return false;
}

async function readPackageJson(cwd: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await readFile(path.resolve(cwd, 'package.json'), 'utf8'));
  } catch {
    return {};
  }
}

async function scanPackageJson(
  cwd: string,
  parsed: Record<string, unknown>,
  packageName: string,
): Promise<UsageHit[]> {
  const hits: UsageHit[] = [];
  const scripts = parsed.scripts as Record<string, unknown> | undefined;
  if (scripts && typeof scripts === 'object') {
    const binNames = await getPackageBinNames(cwd, packageName);
    const candidates = [...new Set([packageName, ...binNames])];
    const pattern = new RegExp(
      `(?:^|[\\s&|;(])(?:npx\\s+)?(${candidates.map(escapeRegExp).join('|')})(?:$|[\\s&|;)])`,
    );

    for (const [scriptName, scriptCmd] of Object.entries(scripts)) {
      if (typeof scriptCmd === 'string' && pattern.test(scriptCmd)) {
        hits.push({
          file: 'package.json',
          line: 1,
          kind: 'script',
          specifier: `scripts.${scriptName}`,
        });
      }
    }
  }

  for (const key of PKG_CONFIG_KEYS) {
    const value = key === 'prettier' ? withoutParsers(parsed[key]) : parsed[key];
    if (key in parsed && containsPackageString(value, packageName)) {
      hits.push({
        file: 'package.json',
        line: 1,
        kind: 'config',
        specifier: `${key} config`,
      });
    }
  }

  return hits;
}

/**
 * Scan project source files, config files, and `package.json` scripts for references to `packageName`.
 */
export async function analyzeUsage(cwd: string, packageName: string): Promise<UsageAnalysis> {
  const results = await analyzeUsageForPackages(cwd, [packageName]);
  return results.get(packageName)!;
}

/** Read each project file once and keep each package's source and config matches separate. */
export async function analyzeUsageForPackages(
  cwd: string,
  packageNames: string[],
): Promise<Map<string, UsageAnalysis>> {
  const results = new Map<string, UsageAnalysis>();
  if (packageNames.length === 0) return results;

  const files: ProjectFile[] = [];
  const scannedDirsSet = new Set<string>();
  const skipDirs = await loadSkipDirs(cwd);
  await collectFiles(cwd, cwd, files, scannedDirsSet, skipDirs);

  const matches = new Map<string, { source: UsageHit[]; config: UsageHit[] }>();
  for (const name of packageNames) {
    matches.set(name, { source: [], config: [] });
  }

  for (const file of files) {
    let raw: string;
    try {
      raw = await readFile(file.path, 'utf8');
    } catch {
      continue;
    }

    const rel = path.relative(cwd, file.path).replace(/\\/g, '/');
    const content = SFC_EXTENSIONS.has(path.extname(file.path)) ? blankOutsideScriptBlocks(raw) : raw;
    const imports = file.isSrc ? scanSourceContent(rel, content) : [];
    const configLines = file.isCfg ? raw.split(/\r?\n/) : undefined;
    for (const [name, hits] of matches) {
      const fileHits = imports.filter((hit) => matchesPackageSpecifier(hit.specifier, name));
      hits.source.push(...fileHits);
      if (configLines) {
        const existing = new Set(fileHits.map((hit) => hit.line));
        hits.config.push(...scanConfigContent(rel, configLines, name, existing));
      }
    }
  }

  const manifest = await readPackageJson(cwd);
  const scannedFiles = files.filter((file) => file.isSrc).length;
  const scannedDirs = [...scannedDirsSet].sort();
  for (const [name, { source, config }] of matches) {
    const pkgHits = await scanPackageJson(cwd, manifest, name);
    results.set(name, {
      isUsedInSource: source.length > 0,
      isUsedInScripts: pkgHits.some((hit) => hit.kind === 'script'),
      isUsedInConfig: config.length > 0 || pkgHits.some((hit) => hit.kind === 'config'),
      hits: [...source, ...config, ...pkgHits],
      scannedFiles,
      scannedDirs,
    });
  }
  return results;
}
