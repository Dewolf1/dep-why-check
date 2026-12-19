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

async function collectFiles(
  rootDir: string,
  currentDir: string,
  sourceFiles: string[],
  configFiles: string[],
  scannedDirs: Set<string>,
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
      if (SKIP_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith('.') && !ALLOWED_DOT_DIRS.has(entry.name)) continue;
      await collectFiles(
        rootDir,
        path.resolve(currentDir, entry.name),
        sourceFiles,
        configFiles,
        scannedDirs,
      );
    } else if (entry.isFile()) {
      const fullPath = path.resolve(currentDir, entry.name);
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      const ext = path.extname(entry.name);
      const isSrc = SOURCE_EXTENSIONS.has(ext) || SFC_EXTENSIONS.has(ext);
      const isCfg = isConfigFile(rel);

      if (isSrc) {
        sourceFiles.push(fullPath);
        hasScannedFileInDir = true;
      }
      if (isCfg) {
        configFiles.push(fullPath);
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

function scanSourceContent(
  relFile: string,
  content: string,
  packageName: string,
): UsageHit[] {
  const hits: UsageHit[] = [];
  const lines = content.split(/\r?\n/);

  const staticImportRe = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"`]([^'"`]+)['"`]/g;
  const requireRe = /\brequire(?:\.resolve)?\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
  const dynamicImportRe = /\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    for (const match of line.matchAll(staticImportRe)) {
      if (matchesPackageSpecifier(match[1], packageName)) {
        hits.push({ file: relFile, line: lineNum, kind: 'import', specifier: match[1] });
      }
    }
    for (const match of line.matchAll(requireRe)) {
      if (matchesPackageSpecifier(match[1], packageName)) {
        hits.push({ file: relFile, line: lineNum, kind: 'require', specifier: match[1] });
      }
    }
    for (const match of line.matchAll(dynamicImportRe)) {
      if (matchesPackageSpecifier(match[1], packageName)) {
        hits.push({ file: relFile, line: lineNum, kind: 'dynamic-import', specifier: match[1] });
      }
    }
  }

  return hits;
}

function scanConfigContent(
  relFile: string,
  content: string,
  packageName: string,
  existingHitLines: Set<number>,
): UsageHit[] {
  const hits: UsageHit[] = [];
  const lines = content.split(/\r?\n/);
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

async function scanPackageJson(cwd: string, packageName: string): Promise<UsageHit[]> {
  const pkgPath = path.resolve(cwd, 'package.json');
  let pkgRaw: string;
  try {
    pkgRaw = await readFile(pkgPath, 'utf8');
  } catch {
    return [];
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(pkgRaw) as Record<string, unknown>;
  } catch {
    return [];
  }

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
  const sourceFiles: string[] = [];
  const configFiles: string[] = [];
  const scannedDirsSet = new Set<string>();

  await collectFiles(cwd, cwd, sourceFiles, configFiles, scannedDirsSet);

  const hits: UsageHit[] = [];
  const hitLinesByFile = new Map<string, Set<number>>();

  for (const file of sourceFiles) {
    try {
      const rawContent = await readFile(file, 'utf8');
      const content = SFC_EXTENSIONS.has(path.extname(file).toLowerCase())
        ? blankOutsideScriptBlocks(rawContent)
        : rawContent;
      const rel = path.relative(cwd, file).replace(/\\/g, '/');
      const fileHits = scanSourceContent(rel, content, packageName);
      hits.push(...fileHits);
      if (fileHits.length > 0) {
        hitLinesByFile.set(rel, new Set(fileHits.map((h) => h.line)));
      }
    } catch {
      // Ignore unreadable files
    }
  }

  for (const file of configFiles) {
    try {
      const content = await readFile(file, 'utf8');
      const rel = path.relative(cwd, file).replace(/\\/g, '/');
      const existing = hitLinesByFile.get(rel) ?? new Set<number>();
      hits.push(...scanConfigContent(rel, content, packageName, existing));
    } catch {
      // Ignore unreadable files
    }
  }

  const pkgHits = await scanPackageJson(cwd, packageName);
  hits.push(...pkgHits);

  const isUsedInSource = hits.some((h) => h.kind === 'import' || h.kind === 'require' || h.kind === 'dynamic-import');
  const isUsedInScripts = hits.some((h) => h.kind === 'script');
  const isUsedInConfig = hits.some((h) => h.kind === 'config');

  return {
    isUsedInSource,
    isUsedInScripts,
    isUsedInConfig,
    hits,
    scannedFiles: sourceFiles.length,
    scannedDirs: [...scannedDirsSet].sort(),
  };
}
