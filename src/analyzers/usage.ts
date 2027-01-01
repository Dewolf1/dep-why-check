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

function computeLineStarts(content: string): number[] {
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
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

function scanSourceContent(relFile: string, source: string): UsageHit[] {
  const hits: Array<{ offset: number; hit: UsageHit }> = [];
  const lineStarts = computeLineStarts(source);

  const staticFromRe =
    /\b(?:import|export)\s+((?:[^\r\n'"`;{}]|\{[^{}'"`]*\})*?)\s+from\s+['"`]([^'"`\r\n]+)['"`]/g;
  const sideEffectImportRe = /\bimport\s+['"`]([^'"`\r\n]+)['"`]/g;
  const requireRe = /\brequire(?:\.resolve)?\s*\(\s*['"`]([^'"`\r\n]+)['"`]\s*\)/g;
  const dynamicImportRe = /\bimport\s*\(\s*['"`]([^'"`\r\n]+)['"`]\s*\)/g;

  for (const match of source.matchAll(staticFromRe)) {
    const offset = match.index ?? 0;
    hits.push({
      offset,
      hit: {
        file: relFile,
        line: lineNumberAt(lineStarts, offset),
        kind: classifyStaticImport(match[1]),
        specifier: match[2],
      },
    });
  }
  for (const match of source.matchAll(sideEffectImportRe)) {
    const offset = match.index ?? 0;
    hits.push({
      offset,
      hit: { file: relFile, line: lineNumberAt(lineStarts, offset), kind: 'import', specifier: match[1] },
    });
  }
  for (const match of source.matchAll(requireRe)) {
    const offset = match.index ?? 0;
    hits.push({
      offset,
      hit: { file: relFile, line: lineNumberAt(lineStarts, offset), kind: 'require', specifier: match[1] },
    });
  }
  for (const match of source.matchAll(dynamicImportRe)) {
    const offset = match.index ?? 0;
    hits.push({
      offset,
      hit: { file: relFile, line: lineNumberAt(lineStarts, offset), kind: 'dynamic-import', specifier: match[1] },
    });
  }

  hits.sort((a, b) => a.offset - b.offset);
  return hits.map((entry) => entry.hit);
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

function configLinesFor(relFile: string, content: string): string[] {
  const base = path.posix.basename(relFile);
  const lines = content.split(/\r?\n/);
  // Docker treats a hash after an instruction as part of its arguments.
  if (/^Dockerfile(?:\.|$)/i.test(base)) {
    return lines.map((line) => (/^\s*#/.test(line) ? '' : line));
  }
  if (/\.(?:ya?ml|sh|bash)$/i.test(base) || YAML_RC_RE.test(base) || /^\.husky\//i.test(relFile)) {
    // A hash in a quoted string or a URL fragment does not start a comment.
    return lines.map((line) =>
      line.replace(/'(?:''|[^'])*'|"(?:\\.|[^"\\])*"|(?<!\S)#.*/g, (match) =>
        match.startsWith('#') ? '' : match,
      ),
    );
  }
  return lines;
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

/**
 * Every folder that may hold `packageName`: hoisted to the root, where the lockfile put it (npm), and
 * in pnpm's virtual store, whose folders are named `<name with + for />@<version>` plus any peers.
 */
async function findPackageDirs(
  cwd: string,
  packageName: string,
  nodeIds: string[],
): Promise<string[]> {
  const inModules = ['node_modules', ...packageName.split('/')];
  const dirs = [path.resolve(cwd, ...inModules)];

  for (const nodeId of nodeIds) {
    if (nodeId.includes('node_modules/')) {
      dirs.push(path.resolve(cwd, ...nodeId.split('/').filter(Boolean)));
    }
  }

  const store = path.resolve(cwd, 'node_modules', '.pnpm');
  try {
    const prefix = `${packageName.replace('/', '+')}@`;
    for (const entry of await readdir(store)) {
      if (entry.startsWith(prefix)) dirs.push(path.resolve(store, entry, ...inModules));
    }
  } catch {
    // Not a pnpm project
  }

  return [...new Set(dirs)];
}

async function getPackageBinNames(
  cwd: string,
  packageName: string,
  nodeIds: string[],
): Promise<string[]> {
  const baseName = packageName.includes('/') ? packageName.split('/').pop()! : packageName;
  const names = new Set<string>();

  for (const dir of await findPackageDirs(cwd, packageName, nodeIds)) {
    try {
      const raw = JSON.parse(await readFile(path.resolve(dir, 'package.json'), 'utf8')) as {
        bin?: string | Record<string, string>;
      };
      if (typeof raw.bin === 'string') {
        names.add(baseName);
      } else if (raw.bin && typeof raw.bin === 'object') {
        for (const name of Object.keys(raw.bin)) names.add(name);
      }
    } catch {
      // Not installed here
    }
  }

  // Fall back to the package base name
  return names.size > 0 ? [...names] : [baseName];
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
  nodeIds: string[],
): Promise<UsageHit[]> {
  const hits: UsageHit[] = [];
  const scripts = parsed.scripts as Record<string, unknown> | undefined;
  if (scripts && typeof scripts === 'object') {
    const binNames = await getPackageBinNames(cwd, packageName, nodeIds);
    const candidates = [...new Set([packageName, ...binNames])];
    const localBin = String.raw`(?:(?:\.[\\/])?node_modules[\\/]\.bin[\\/])?`;
    const names = candidates.map(escapeRegExp).join('|');
    // A bin alias (or a scoped package's fallback basename) is not a module specifier.
    const subpath = escapeRegExp(packageName) + '/';
    const pattern = new RegExp(
      String.raw`(?:^|[\s&|;('"])(?:npx\s+)?(?:${subpath}|${localBin}(?:${names})(?:$|[\s&|;)'"]))`,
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
 * `nodeIds` are the lockfile IDs of its installed instances, used to find its command names.
 */
export async function analyzeUsage(
  cwd: string,
  packageName: string,
  nodeIds: string[] = [],
): Promise<UsageAnalysis> {
  const results = await analyzeUsageForPackages(cwd, new Map([[packageName, nodeIds]]));
  return results.get(packageName)!;
}

/**
 * Read each project file once and keep each package's source and config matches separate.
 * `packages` maps each package name to the lockfile IDs of its installed instances.
 */
export async function analyzeUsageForPackages(
  cwd: string,
  packages: Map<string, string[]>,
): Promise<Map<string, UsageAnalysis>> {
  const results = new Map<string, UsageAnalysis>();
  if (packages.size === 0) return results;

  const files: ProjectFile[] = [];
  const scannedDirsSet = new Set<string>();
  const skipDirs = await loadSkipDirs(cwd);
  await collectFiles(cwd, cwd, files, scannedDirsSet, skipDirs);

  const matches = new Map<string, { source: UsageHit[]; config: UsageHit[] }>();
  for (const name of packages.keys()) {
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
    const isSfc = SFC_EXTENSIONS.has(path.extname(file.path));
    const content = file.isSrc ? blankComments(isSfc ? blankOutsideScriptBlocks(raw) : raw) : raw;
    const imports = file.isSrc ? scanSourceContent(rel, content) : [];
    const configLines = file.isCfg ? configLinesFor(rel, isSfc ? raw : content) : undefined;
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
    const pkgHits = await scanPackageJson(cwd, manifest, name, packages.get(name) ?? []);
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

/** Blank out line and block comments in JS/TS source, keeping string/template literals and every offset. */
function blankComments(content: string): string {
  const blank = (text: string) => text.replace(/[^\r\n]/g, ' ');
  return content.replace(
    /'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|`(?:\\.|[^`\\])*`|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match) => (match.startsWith('/') ? blank(match) : match),
  );
}
