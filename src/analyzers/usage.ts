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

function isConfigFile(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  if (/\.config\.[^.]+$/i.test(base)) return true;
  if (/^\.babelrc(?:\.[^.]+)?$/i.test(base)) return true;
  if (/^\.eslintrc(?:\.[^.]+)?$/i.test(base)) return true;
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

function classifyStaticImport(clause: string): 'import' | 'type-import' {
  const trimmed = clause.trim();
  // `import type ... from` / `export type ... from` (all bindings type-only).
  if (/^type(?=[\s{*])/.test(trimmed) && trimmed.slice(4).trim().length > 0) {
    return 'type-import';
  }
  // Inline type specifiers are type-only only when every named specifier is
  // marked `type`; any runtime specifier keeps the declaration a runtime import.
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return 'import';
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return 'import';
  const specifiers = inner
    .split(',')
    .map((specifier) => specifier.trim())
    .filter(Boolean);
  if (
    specifiers.length > 0 &&
    specifiers.every((specifier) => /^type\s+(?!as(?:\s|$))/.test(specifier))
  ) {
    return 'type-import';
  }
  return 'import';
}

function lineNumberAt(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

// Blank out JS/TS comments while preserving offsets, newlines, and string
// literals so import specifiers stay intact and reported line numbers match.
function maskComments(content: string): string {
  const chars = content.split('');
  type State = 'code' | 'single' | 'double' | 'template' | 'line-comment' | 'block-comment';
  let state: State = 'code';

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const next = chars[i + 1];

    if (state === 'code') {
      if (ch === '/' && next === '/') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        state = 'line-comment';
        i++;
      } else if (ch === '/' && next === '*') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        state = 'block-comment';
        i++;
      } else if (ch === "'") {
        state = 'single';
      } else if (ch === '"') {
        state = 'double';
      } else if (ch === '`') {
        state = 'template';
      }
      continue;
    }

    if (state === 'line-comment') {
      if (ch === '\n' || ch === '\r') {
        state = 'code';
      } else {
        chars[i] = ' ';
      }
      continue;
    }

    if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        state = 'code';
        i++;
      } else if (ch !== '\n' && ch !== '\r') {
        chars[i] = ' ';
      }
      continue;
    }

    if (ch === '\\') {
      i++;
    } else if (
      (state === 'single' && ch === "'") ||
      (state === 'double' && ch === '"') ||
      (state === 'template' && ch === '`')
    ) {
      state = 'code';
    }
  }

  return chars.join('');
}

function scanSourceContent(relFile: string, content: string): UsageHit[] {
  const hits: UsageHit[] = [];
  const source = maskComments(content);
  const lines = source.split(/\r?\n/);
  const staticHitsByLine = new Map<number, UsageHit[]>();

  const staticFromRe =
    /\b(import|export)\s+((?:[^\n'"`;{}]|\{[^{}]*\})*?)\s+from\s+['"`]([^'"`]+)['"`]/g;
  const sideEffectImportRe = /\bimport\s+['"`]([^'"`]+)['"`]/g;
  const requireRe = /\brequire(?:\.resolve)?\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
  const dynamicImportRe = /\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;

  const addStaticHit = (index: number, kind: 'import' | 'type-import', specifier: string) => {
    const line = lineNumberAt(source, index);
    const lineHits = staticHitsByLine.get(line) ?? [];
    lineHits.push({ file: relFile, line, kind, specifier });
    staticHitsByLine.set(line, lineHits);
  };

  for (const match of source.matchAll(staticFromRe)) {
    addStaticHit(match.index ?? 0, classifyStaticImport(match[2]), match[3]);
  }
  for (const match of source.matchAll(sideEffectImportRe)) {
    addStaticHit(match.index ?? 0, 'import', match[1]);
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    const staticHits = staticHitsByLine.get(lineNum);
    if (staticHits) hits.push(...staticHits);

    for (const match of line.matchAll(requireRe)) {
      hits.push({ file: relFile, line: lineNum, kind: 'require', specifier: match[1] });
    }
    for (const match of line.matchAll(dynamicImportRe)) {
      hits.push({ file: relFile, line: lineNum, kind: 'dynamic-import', specifier: match[1] });
    }
  }

  return hits;
}

function scanConfigContent(
  relFile: string,
  lines: string[],
  packageName: string,
  existingHitLines: Set<number>,
): UsageHit[] {
  const hits: UsageHit[] = [];
  const escaped = escapeRegExp(packageName);
  const quotedRe = new RegExp(`['"\`](${escaped}(?:/[^'"\`]*)?)['"\`]`);
  const unquotedRe = new RegExp(`(?:^|[\\s:'"\`/,])(${escaped})(?:$|[\\s:'"\`/,])`);
  const allowUnquoted =
    /^\.github\/workflows\//i.test(relFile) ||
    /^\.husky\//i.test(relFile) ||
    /^Dockerfile/i.test(path.posix.basename(relFile));

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    if (existingHitLines.has(lineNum)) continue;
    const line = lines[i];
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

const PKG_CONFIG_KEYS = ['jest', 'babel', 'eslintConfig', 'lint-staged', 'husky'] as const;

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
    if (key in parsed && containsPackageString(parsed[key], packageName)) {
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
      isUsedInSource: source.some(
        (hit) => hit.kind === 'import' || hit.kind === 'require' || hit.kind === 'dynamic-import',
      ),
      isUsedInScripts: pkgHits.some((hit) => hit.kind === 'script'),
      isUsedInConfig: config.length > 0 || pkgHits.some((hit) => hit.kind === 'config'),
      hits: [...source, ...config, ...pkgHits],
      scannedFiles,
      scannedDirs,
    });
  }
  return results;
}
