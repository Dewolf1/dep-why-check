import { access } from 'node:fs/promises';
import path from 'node:path';
import type { LockfileGraph } from '../types.js';
import { loadNpmLockfile } from './npm.js';
import { loadPnpmLockfile } from './pnpm.js';
import { loadYarnLockfile } from './yarn.js';

export { parseNpmLockfile, loadNpmLockfile, extractPackageNameFromPath, resolveNpmDependency } from './npm.js';
export {
  parsePnpmYaml,
  parsePnpmLockfile,
  loadPnpmLockfile,
  parsePnpmPackageKey,
  parsePnpmNpmAlias,
  stripPnpmPeerSuffix,
} from './pnpm.js';
export {
  parseYarnV1Text,
  parseYarnLockfile,
  loadYarnLockfile,
  splitYarnDescriptors,
  parseYarnDescriptor,
} from './yarn.js';

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Discover and load the project's lockfile.
 * Supports npm (`package-lock.json` v1/v2/v3), pnpm (`pnpm-lock.yaml` v5/v6/v9), and yarn (`yarn.lock` v1 & Berry).
 */
export async function loadLockfile(cwd: string): Promise<LockfileGraph> {
  if (await fileExists(path.join(cwd, 'package-lock.json'))) {
    return loadNpmLockfile(cwd);
  }
  if (await fileExists(path.join(cwd, 'pnpm-lock.yaml'))) {
    return loadPnpmLockfile(cwd);
  }
  if (await fileExists(path.join(cwd, 'yarn.lock'))) {
    return loadYarnLockfile(cwd);
  }
  throw new Error(
    `No supported lockfile (package-lock.json, pnpm-lock.yaml, or yarn.lock) found in ${cwd}.`,
  );
}

