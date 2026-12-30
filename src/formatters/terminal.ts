import { formatBytes } from '../analyzers/size.js';
import type { DependencyChain, PackageReport } from '../types.js';

interface Colors {
  bold: (s: string) => string;
  dim: (s: string) => string;
  cyan: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
  magenta: (s: string) => string;
}

function makeColors(enabled: boolean): Colors {
  const wrap = (code: string) => (s: string) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    cyan: wrap('36'),
    green: wrap('32'),
    yellow: wrap('33'),
    red: wrap('31'),
    magenta: wrap('35'),
  };
}

const MAX_TERMINAL_DEPENDENTS = 5;

function formatListWithCap(
  items: string[],
  verbose: boolean | undefined,
  dimFn: (s: string) => string,
): string {
  if (verbose || items.length <= MAX_TERMINAL_DEPENDENTS) {
    return items.join(', ');
  }
  const rest = items.length - MAX_TERMINAL_DEPENDENTS;
  return `${items.slice(0, MAX_TERMINAL_DEPENDENTS).join(', ')} ${dimFn(`(+${rest} more; --verbose for all)`)}`;
}

function formatBreakLine(
  item: string,
  verbose: boolean | undefined,
  dimFn: (s: string) => string,
): string {
  for (const prefix of ['Directly depended on by: ', 'Required as a peer dependency by: ']) {
    if (item.startsWith(prefix)) {
      const body = item.slice(prefix.length).replace(/\.$/, '');
      const names = body.split(', ').filter(Boolean);
      return `${prefix}${formatListWithCap(names, verbose, dimFn)}.`;
    }
  }
  return item;
}

/** Without a flag, FORCE_COLOR decides before NO_COLOR, as in Node.js itself. */
function colorsByDefault(): boolean {
  const { FORCE_COLOR: force, NO_COLOR: noColor } = process.env;
  if (force) return force !== '0' && force !== 'false';
  return !noColor && Boolean(process.stdout.isTTY);
}

function formatChain(chain: DependencyChain, c: Colors): string {
  if (chain.steps.length === 0) return c.dim('(unknown chain)');
  const pathStr = chain.steps
    .map((step, idx) => {
      const label = step.alias
        ? `${step.alias} (alias of ${step.name}@${step.version})`
        : `${step.name}@${step.version}`;
      return idx === 0 ? c.bold(label) : label;
    })
    .join(c.dim(' -> '));
  return `${pathStr} ${c.dim(`[${chain.rootKind}]`)}`;
}

function formatDate(iso: string | undefined): string {
  if (!iso) return 'unknown';
  return iso.slice(0, 10);
}

/**
 * Render a colorized, screenshot-friendly terminal report for `why <pkg>`.
 */
export function formatTerminal(
  report: PackageReport,
  options: { color?: boolean; verbose?: boolean } = {},
): string {
  const c = makeColors(options.color ?? colorsByDefault());
  const lines: string[] = [];

  const versions = [...new Set(report.graph.instances.map((i) => i.version))];
  const versionLabel = versions.length > 0 ? versions.join(', ') : 'not installed';

  // Header
  lines.push('');
  if (!report.graph.found) {
    lines.push(c.bold(c.cyan(`depwhy ${report.packageName}`)));
    lines.push(c.dim('─'.repeat(56)));
    lines.push(`${c.yellow('!')} ${report.verdict.headline}`);
    lines.push('');
    return lines.join('\n');
  }

  const totalSizeLabel =
    report.size.byInstance.length > 1 && report.size.installedOnDisk
      ? `${report.size.formatted} total`
      : report.size.formatted;

  lines.push(
    `${c.bold(c.cyan(`depwhy ${report.packageName}`))}  ${c.dim(`v${versionLabel}`)}  ${c.dim('·')}  ${c.bold(totalSizeLabel)}`,
  );
  lines.push(c.dim('─'.repeat(56)));

  // Verdict badge
  const badge =
    report.verdict.safeToRemove === 'yes'
      ? c.green('LIKELY SAFE')
      : report.verdict.safeToRemove === 'no'
        ? c.red('DO NOT REMOVE')
        : report.verdict.safeToRemove === 'unknown'
          ? c.yellow('UNKNOWN')
          : c.yellow('CAUTION');

  lines.push(`${c.bold('Verdict:')} ${badge} — ${report.verdict.headline}`);
  for (const note of report.verdict.explanation) {
    lines.push(`  ${c.dim('•')} ${note}`);
  }
  if (report.graph.instances.length > 1) {
    const prodCount = report.graph.instances.filter(
      (i) => i.shortestChain.rootKind === 'prod',
    ).length;
    if (prodCount > 0 && prodCount < report.graph.instances.length) {
      const verb = prodCount === 1 ? 'ships' : 'ship';
      lines.push(
        `  ${c.dim('•')} ${prodCount} of ${report.graph.instances.length} copies ${verb} to production.`,
      );
    }
  }
  const affectedCount = report.graph.blastRadius.affectedRootDeps.length;
  if (affectedCount > 0) {
    const depWord = affectedCount === 1 ? 'dependency' : 'dependencies';
    const detail = options.verbose
      ? `: ${report.graph.blastRadius.affectedRootDeps.join(', ')}`
      : '';
    lines.push(
      `  ${c.dim('•')} Affects ${affectedCount} direct ${depWord}${detail}.`,
    );
  }
  const peerAffectedCount = report.graph.blastRadius.peerAffectedRootDeps.length;
  if (peerAffectedCount > 0) {
    const peerDepWord = peerAffectedCount === 1 ? 'dependency' : 'dependencies';
    const detail = options.verbose
      ? `: ${report.graph.blastRadius.peerAffectedRootDeps.join(', ')}`
      : '';
    lines.push(
      `  ${c.dim('•')} Also reached via peer edges by ${peerAffectedCount} direct ${peerDepWord}${detail}.`,
    );
  }

  // Dependency chains
  lines.push('');
  lines.push(c.bold('Dependency Chain'));
  const sizeByNode = new Map(report.size.byInstance.map((s) => [s.nodeId, s]));
  for (const inst of report.graph.instances) {
    const instSize = sizeByNode.get(inst.nodeId);
    const sizeText = instSize
      ? instSize.exists
        ? formatBytes(instSize.bytes)
        : 'not on disk'
      : undefined;
    const prefix =
      report.graph.instances.length > 1
        ? `${c.dim(`(${inst.nodeId}${sizeText ? ` · ${sizeText}` : ''})`)} `
        : '';
    const chainsToShow =
      inst.allChains && inst.allChains.length > 0 ? inst.allChains : [inst.shortestChain];
    for (const chain of chainsToShow) {
      lines.push(`  ${prefix}${formatChain(chain, c)}`);
    }
    const isAliasedRoot = Boolean(inst.alias && inst.alias !== report.packageName);
    if (inst.dependents.length > 0 || isAliasedRoot) {
      const uniqueDeps = new Map<string, boolean>();
      if (isAliasedRoot) {
        uniqueDeps.set(`${report.graph.rootName} (via ${inst.alias})`, false);
      }
      for (const d of inst.dependents) {
        uniqueDeps.set(d.name, (uniqueDeps.get(d.name) ?? false) || d.requiredByPeer);
      }
      const depLabels = [...uniqueDeps.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, isPeer]) => (isPeer ? `${name} ${c.magenta('(peer)')}` : name));
      lines.push(`  ${c.dim('Required by:')} ${formatListWithCap(depLabels, options.verbose, c.dim)}`);
    }
  }

  // Source usage
  lines.push('');
  lines.push(c.bold('Source Usage'));
  const fileWord = report.usage.scannedFiles === 1 ? 'file' : 'files';
  const dirCount = report.usage.scannedDirs.length;
  const dirWord = dirCount === 1 ? 'directory' : 'directories';
  const dirsText =
    dirCount > 0
      ? options.verbose
        ? ` across ${dirCount} ${dirWord} (${report.usage.scannedDirs.join(', ')})`
        : ` across ${dirCount} ${dirWord}`
      : '';
  if (report.usage.hits.length === 0) {
    if (report.usage.scannedFiles === 0) {
      lines.push(`  ${c.yellow('!')} No source files found to scan`);
    } else {
      lines.push(
        `  ${c.green('✓')} Not imported in source code, scripts, or config ${c.dim(`(scanned ${report.usage.scannedFiles} ${fileWord}${dirsText})`)}`,
      );
    }
  } else {
    const shown = report.usage.hits.slice(0, 5);
    for (const hit of shown) {
      const detail =
        hit.kind === 'config'
          ? `referenced in config: ${hit.specifier}`
          : `${hit.kind}: ${hit.specifier}`;
      lines.push(`  ${c.cyan('→')} ${hit.file}:${hit.line} ${c.dim(`(${detail})`)}`);
    }
    if (report.usage.hits.length > shown.length) {
      lines.push(`  ${c.dim(`...and ${report.usage.hits.length - shown.length} more reference(s)`)}`);
    }
  }

  // Maintenance & Vulnerabilities
  lines.push('');
  lines.push(c.bold('Maintenance & Security'));
  if (report.registry.skippedReason) {
    lines.push(`  ${c.dim(`registry check skipped: ${report.registry.skippedReason}`)}`);
  } else {
    const latest = report.registry.latestVersion ?? 'unknown';
    const latestDate = formatDate(report.registry.latestPublishDate);
    const depNote = report.registry.deprecated
      ? c.red(` [DEPRECATED: ${report.registry.deprecated}]`)
      : report.registry.maintenanceStatus === 'stale'
        ? c.yellow(' [STALE]')
        : '';
    if (versions.length > 1) {
      const perVer = versions
        .map((v) => `v${v} (${formatDate(report.registry.versionPublishDates?.[v])})`)
        .join(', ');
      lines.push(
        `  Installed: ${perVer}  ${c.dim('·')}  Latest: v${latest} (${latestDate})${depNote}`,
      );
    } else {
      const primaryVersion = versions[0] ?? 'unknown';
      const installedDate = formatDate(
        report.registry.installedPublishDate ?? report.registry.lastPublishDate,
      );
      lines.push(
        `  Installed v${primaryVersion} published: ${installedDate}  ${c.dim('·')}  Latest: v${latest} (${latestDate})${depNote}`,
      );
    }
  }

  if (report.vulnerabilities.skippedReason) {
    if (report.vulnerabilities.skippedReason !== report.registry.skippedReason) {
      lines.push(`  ${c.dim(`vulnerability check skipped: ${report.vulnerabilities.skippedReason}`)}`);
    }
  } else if (report.vulnerabilities.vulnerabilities.length === 0) {
    lines.push(`  ${c.green('✓')} No known OSV vulnerabilities`);
  }
  const isDuplicated = new Set(report.graph.instances.map((i) => i.version)).size > 1;
  for (const vuln of report.vulnerabilities.vulnerabilities.slice(0, 5)) {
    const versions =
      isDuplicated && vuln.affectedVersions
        ? `(${vuln.affectedVersions.map((version) => `v${version}`).join(', ')}) `
        : '';
    const sev = vuln.severity ? `[${vuln.severity}] ` : '';
    lines.push(`  ${c.red('✗')} ${c.bold(vuln.id)} ${versions}${c.red(sev)}${vuln.summary ?? ''}`);
  }

  // What would break
  if (report.verdict.whatWouldBreak.length > 0) {
    lines.push('');
    lines.push(c.bold('What Would Break'));
    for (const item of report.verdict.whatWouldBreak) {
      lines.push(`  ${c.yellow('!')} ${formatBreakLine(item, options.verbose, c.dim)}`);
    }
  }

  // Suggested alternative
  if (report.alternative) {
    lines.push('');
    lines.push(c.bold('Suggested Alternative'));
    const nodeNote = report.alternative.minNodeVersion
      ? c.dim(` (Node ${report.alternative.minNodeVersion}+)`)
      : '';
    lines.push(`  ${c.green('★')} ${c.bold(report.alternative.alternative)}${nodeNote}`);
    lines.push(`    ${c.dim(report.alternative.note)}`);
  }

  // Checked / Not checked
  if (report.verdict.checked.length > 0 || report.verdict.notChecked.length > 0) {
    lines.push('');
    if (options.verbose) {
      lines.push(c.bold('Checked / Not checked'));
      if (report.verdict.checked.length > 0) {
        lines.push(`  ${c.green('✓')} Checked: ${report.verdict.checked.join(', ')}`);
      }
      if (report.verdict.notChecked.length > 0) {
        lines.push(`  ${c.dim('–')} Not checked: ${report.verdict.notChecked.join(', ')}`);
      }
    } else {
      const checked: string[] = [];
      const skipped: string[] = [];
      (report.registry.skippedReason ? skipped : checked).push('registry');
      (report.vulnerabilities.skippedReason ? skipped : checked).push('OSV');
      const onlineOk = checked.length ? ', ' + checked.join('/') : '';
      const regNote = skipped.length ? ', ' + skipped.join('/') : '';
      lines.push(
        c.dim(
          `Checked: lockfile, ${report.usage.scannedFiles} ${fileWord}, scripts, config${onlineOk} · Not checked: dynamic imports, runtime plugins${regNote} (--verbose for details)`,
        ),
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

