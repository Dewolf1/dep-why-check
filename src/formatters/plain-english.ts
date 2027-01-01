import type {
  GraphAnalysis,
  RegistryInfo,
  UsageAnalysis,
  Verdict,
  VulnerabilityResult,
} from '../types.js';

function parseSemver(value: string): { core: number[]; pre: string[] | null } {
  // Ignore build metadata per SemVer 2.0.0.
  const withoutBuild = value.split('+', 1)[0] ?? value;
  const hyphen = withoutBuild.indexOf('-');
  const coreStr = hyphen === -1 ? withoutBuild : withoutBuild.slice(0, hyphen);
  const preStr = hyphen === -1 ? null : withoutBuild.slice(hyphen + 1);
  const core = coreStr.split('.').map((n) => {
    const parsed = Number.parseInt(n, 10);
    return Number.isNaN(parsed) ? 0 : parsed;
  });
  const pre = preStr === null || preStr === '' ? null : preStr.split('.');
  return { core, pre };
}

function isNumericIdentifier(id: string): boolean {
  return /^[0-9]+$/.test(id);
}

function comparePrerelease(a: string[], b: string[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ai = a[i];
    const bi = b[i];
    // A smaller set of pre-release fields has lower precedence than a larger
    // set, if all preceding identifiers are equal.
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;

    const aNum = isNumericIdentifier(ai);
    const bNum = isNumericIdentifier(bi);
    // Numeric identifiers always have lower precedence than non-numeric.
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
      if (diff !== 0) return diff < 0 ? -1 : 1;
      continue;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;

    // Alphanumeric identifiers compared lexically in ASCII sort order.
    if (ai < bi) return -1;
    if (ai > bi) return 1;
  }
  return 0;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  for (let i = 0; i < 3; i++) {
    const av = pa.core[i] ?? 0;
    const bv = pb.core[i] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }

  // Same core: a pre-release version has lower precedence than the normal version.
  if (pa.pre === null && pb.pre === null) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  return comparePrerelease(pa.pre, pb.pre);
}

/**
 * Synthesize graph, usage, registry, and vulnerability data into a plain-English
 * verdict explaining why the package is present and whether it is likely safe to remove.
 */
export function buildVerdict(
  graph: GraphAnalysis,
  usage: UsageAnalysis,
  registry: RegistryInfo,
  vulnerabilities: VulnerabilityResult,
): Verdict {
  const { packageName, rootName, instances, blastRadius } = graph;
  const lockfileName = {
    npm: 'package-lock.json',
    pnpm: 'pnpm-lock.yaml',
    yarn: 'yarn.lock',
  }[graph.lockfileType ?? 'npm'];
  const lockfileTree = `${lockfileName} dependency tree`;
  const explanation: string[] = [];
  const whatWouldBreak: string[] = [];

  const checked: string[] = [
    lockfileTree,
    usage.scannedFiles > 0
      ? `source files (${usage.scannedFiles} ${usage.scannedFiles === 1 ? 'file' : 'files'})`
      : 'source files (0 found)',
    'package.json scripts',
    'config files (*.config.*, .babelrc, .eslintrc*, .github/workflows/*, .husky/*, Dockerfile, package.json config keys)',
  ];
  const notChecked: string[] = [
    'dynamic require(variable) / string-constructed imports',
    'runtime or build-plugin resolution',
  ];

  if (!registry.skippedReason) {
    checked.push('npm registry metadata');
  } else {
    notChecked.push(`npm registry (${registry.skippedReason})`);
  }

  if (!vulnerabilities.skippedReason) {
    checked.push('OSV vulnerability database');
  } else {
    notChecked.push(`OSV vulnerabilities (${vulnerabilities.skippedReason})`);
  }

  if (!graph.found || instances.length === 0) {
    return {
      safeToRemove: 'yes',
      headline: `${packageName} is not in your lockfile.`,
      explanation: [`No installed instances of ${packageName} were found in ${lockfileName}.`],
      whatWouldBreak: [],
      checked: [lockfileTree],
      notChecked: [],
    };
  }

  const isOptional =
    blastRadius.directKinds.includes('optional') ||
    instances.some((i) => i.optional || i.shortestChain.rootKind === 'optional');
  const isDev =
    !blastRadius.directKinds.includes('prod') &&
    (blastRadius.directKinds.includes('dev') ||
      instances.every((i) => i.shortestChain.rootKind === 'dev'));

  const aliasedInstances = instances.filter((i) => i.alias && i.alias !== packageName);

  // 1. Explain why it is in the tree
  if (blastRadius.isDirectDependency) {
    const kindsLabel = blastRadius.directKinds.join(', ');
    explanation.push(
      `${packageName} is a direct dependency (${kindsLabel}) in your project's package.json.`,
    );
  } else {
    const directDeps = blastRadius.directDependents;
    const depSummary =
      directDeps.length > 3
        ? `${directDeps.slice(0, 3).join(', ')} (+${directDeps.length - 3} more)`
        : directDeps.join(', ');

    if (depSummary && aliasedInstances.length > 0) {
      const aliases = aliasedInstances
        .map((i) => `${i.alias} (alias of ${i.name}@${i.version})`)
        .join(', ');
      explanation.push(
        `${packageName} is installed both transitively (pulled in by ${depSummary}) and as a direct npm alias (${aliases}), which you can remove independently in package.json.`,
      );
    } else if (depSummary) {
      explanation.push(
        `${packageName} is a transitive dependency pulled in by ${depSummary}.`,
      );
    } else if (aliasedInstances.length > 0) {
      const aliases = aliasedInstances
        .map((i) => `${i.alias} (alias of ${i.name}@${i.version})`)
        .join(', ');
      explanation.push(
        `${packageName} is installed via direct npm alias: ${aliases}.`,
      );
    } else {
      explanation.push(`${packageName} is a transitive dependency.`);
    }
  }

  if (instances.length > 1) {
    const versions = [...new Set(instances.map((i) => i.version))].join(', ');
    explanation.push(
      `Multiple versions are installed (${versions}) due to conflicting version ranges.`,
    );
  }

  if (isOptional) {
    explanation.push(
      'Optional/platform-specific dependency — may be required at runtime on supported platforms even if not directly imported.',
    );
  }

  if (isDev) {
    explanation.push(
      usage.isUsedInScripts
        ? 'Checked against package.json scripts: matching script reference(s) found.'
        : 'Checked against package.json scripts: no matching script references found.',
    );
  }

  if (usage.scannedFiles === 0) {
    explanation.push('No source files found to scan for imports.');
  }

  // 2. Source, script, & config usage
  if (usage.isUsedInSource) {
    const sourceHits = usage.hits.filter(
      (h) => h.kind === 'import' || h.kind === 'require' || h.kind === 'dynamic-import',
    );
    const sample = sourceHits
      .slice(0, 3)
      .map((h) => `${h.file}:${h.line}`)
      .join(', ');
    whatWouldBreak.push(
      `Source code imports ${packageName} (${sourceHits.length} reference${sourceHits.length === 1 ? '' : 's'}, e.g. ${sample}).`,
    );
    if (!blastRadius.isDirectDependency) {
      explanation.push(
        `Warning: ${packageName} is a phantom dependency—your source code imports it directly even though it is not listed in package.json.`,
      );
    }
  } else if (usage.hits.some((h) => h.kind === 'type-import')) {
    explanation.push(
      'Referenced only via TypeScript type-only imports (not needed at runtime, but still required for typechecking).',
    );
  }

  if (usage.isUsedInScripts) {
    const scriptHits = usage.hits
      .filter((h) => h.kind === 'script')
      .map((h) => h.specifier)
      .join(', ');
    whatWouldBreak.push(`package.json scripts reference it (${scriptHits}).`);
  }

  if (usage.isUsedInConfig) {
    const configHits = usage.hits.filter((h) => h.kind === 'config');
    const sample = configHits
      .slice(0, 3)
      .map((h) => `${h.file}:${h.line}`)
      .join(', ');
    whatWouldBreak.push(`Referenced in config (${sample}).`);
  }

  // 3. Peer, transitive, & alias dependents
  if (blastRadius.requiredByPeer.length > 0) {
    whatWouldBreak.push(
      `Required as a peer dependency by: ${blastRadius.requiredByPeer.join(', ')}.`,
    );
  }

  const nonPeerDependents = blastRadius.directDependents.filter(
    (d) => !blastRadius.requiredByPeer.includes(d),
  );
  if (nonPeerDependents.length > 0) {
    whatWouldBreak.push(
      `Directly depended on by: ${nonPeerDependents.join(', ')}.`,
    );
  }

  if (aliasedInstances.length > 0) {
    const aliasRoots = aliasedInstances.map((i) => `${rootName} (via ${i.alias})`).join(', ');
    whatWouldBreak.push(
      `Root alias in package.json: ${aliasRoots} (removable independently of transitive dependents).`,
    );
  }

  // 4. Maintenance / security notes
  if (registry.deprecated) {
    explanation.push(`Deprecated on npm: "${registry.deprecated}".`);
  } else if (registry.maintenanceStatus === 'stale') {
    const pubDate = (registry.latestPublishDate ?? registry.lastPublishDate ?? '').slice(0, 10);
    explanation.push(
      `No new npm release in 2+ years${pubDate ? ` (latest published ${pubDate})` : ''} — package may be unmaintained.`,
    );
  }
  if (vulnerabilities.vulnerabilities.length > 0) {
    const affected = [
      ...new Set(vulnerabilities.vulnerabilities.flatMap((v) => v.affectedVersions ?? [])),
    ];
    const isDuplicated = new Set(graph.instances.map((i) => i.version)).size > 1;
    const where =
      isDuplicated && affected.length > 0
        ? `in installed ${affected.map((version) => `v${version}`).join(', ')}`
        : 'for the installed version';
    explanation.push(
      `${vulnerabilities.vulnerabilities.length} known OSV vulnerabilit${vulnerabilities.vulnerabilities.length === 1 ? 'y' : 'ies'} found ${where}.`,
    );
  }

  // 5. Determine overall verdict
  let safeToRemove: Verdict['safeToRemove'];
  let headline: string;

  if (usage.isUsedInSource) {
    safeToRemove = 'no';
    const firstHit = usage.hits.find(
      (h) => h.kind === 'import' || h.kind === 'require' || h.kind === 'dynamic-import',
    )!;
    headline = `imported in ${firstHit.file}:${firstHit.line}`;
  } else if (usage.isUsedInScripts) {
    safeToRemove = 'no';
    const firstScript = usage.hits.find((h) => h.kind === 'script')!;
    headline = `referenced in ${firstScript.specifier}`;
  } else if (usage.isUsedInConfig) {
    safeToRemove = 'no';
    const firstCfg = usage.hits.find((h) => h.kind === 'config')!;
    headline = `referenced in ${firstCfg.file}:${firstCfg.line}`;
  } else if (blastRadius.requiredByPeer.length > 0) {
    safeToRemove = 'no';
    headline = `required as a peer dependency by ${blastRadius.requiredByPeer.join(', ')}`;
  } else if (isOptional) {
    safeToRemove = 'caution';
    headline = `${packageName} is an optional/platform-specific dependency — verify platform requirements before removing.`;
  } else if (usage.scannedFiles === 0 && blastRadius.isDirectDependency && nonPeerDependents.length === 0) {
    safeToRemove = 'unknown';
    headline = `Cannot verify if ${packageName} is likely safe to remove — no source files found to scan.`;
  } else if (blastRadius.isDirectDependency && nonPeerDependents.length === 0) {
    safeToRemove = 'yes';
    headline = `${packageName} appears unused and is likely safe to remove.`;
  } else if (!blastRadius.isDirectDependency) {
    safeToRemove = 'caution';
    const directDeps = blastRadius.directDependents;
    const depSummary =
      directDeps.length > 3
        ? `${directDeps.slice(0, 3).join(', ')} (+${directDeps.length - 3} more)`
        : directDeps.join(', ') || 'parent packages';
    if (aliasedInstances.length > 0) {
      const aliasNames = aliasedInstances.map((i) => i.alias).join(', ');
      headline = `${packageName} is pulled in by ${depSummary}; direct alias ${aliasNames} can be removed independently.`;
    } else {
      headline = `${packageName} is pulled in by ${depSummary}.`;
    }
  } else {
    safeToRemove = 'caution';
    headline = `${packageName} is unused in source, but other installed packages depend on it.`;
  }

  const vulnCount = vulnerabilities.vulnerabilities.length;
  if (vulnCount > 0) {
    const fixedVersions = vulnerabilities.vulnerabilities
      .map((v) => v.fixedVersion)
      .filter((v): v is string => Boolean(v))
      .sort(compareSemver);
    const unfixedCount = vulnCount - fixedVersions.length;
    const upgradeTarget = fixedVersions[fixedVersions.length - 1];
    const vulnLabel = `${vulnCount} known ${vulnCount === 1 ? 'vulnerability' : 'vulnerabilities'}`;

    let action = '';
    if (upgradeTarget && unfixedCount > 0) {
      action = `upgrade to ${upgradeTarget} (${unfixedCount} with no fix available)`;
    } else if (upgradeTarget) {
      action = `upgrade to ${upgradeTarget}`;
    } else {
      action = 'no fix available';
    }

    headline = `${headline}; ${action} (${vulnLabel})`;
  }

  return {
    safeToRemove,
    headline,
    explanation,
    whatWouldBreak,
    checked,
    notChecked,
  };
}
