import type { PackageReport } from '../types.js';

const badges = {
  yes: 'LIKELY SAFE',
  no: 'DO NOT REMOVE',
  caution: 'CAUTION',
  unknown: 'UNKNOWN',
};

// Keep project and advisory text from introducing new Markdown blocks or links.
function text(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/[\\`*_\[\]<>~&]/g, '\\$&');
}

function code(value: string): string {
  const line = value.replace(/[\r\n]+/g, ' ');
  if (!line.includes('`')) return `\`${line}\``;
  let fence = '``';
  while (line.includes(fence)) fence += '`';
  return `${fence} ${line} ${fence}`;
}

export function formatMarkdown(report: PackageReport): string {
  const { graph, size, verdict, usage, vulnerabilities, alternative } = report;
  const heading = `## ${code(report.packageName)}`;
  if (!graph.found) return `${heading}\n\n${text(verdict.headline)}`;

  const versions = [...new Set(graph.instances.map((instance) => text(instance.version)))];
  const lines = [
    `${heading} v${versions.join(', v')} · ${size.formatted}`,
    '',
    `**Verdict** · **${badges[verdict.safeToRemove]}** — ${text(verdict.headline)}`,
    '',
    '### Dependency chains',
    '',
    '```text',
  ];
  for (const instance of graph.instances) {
    const chains = instance.allChains?.length ? instance.allChains : [instance.shortestChain];
    for (const chain of chains) {
      const steps = chain.steps.map(({ name, version, alias }) => {
        const label = `${name}@${version}`;
        return alias ? `${alias} (alias of ${label})` : label;
      });
      const path = steps.join(' -> ') || '(unknown chain)';
      lines.push(`${path.replace(/[\r\n]+/g, ' ')} [${chain.rootKind}]`);
    }
  }
  lines.push('```', '', '### Usage', '');
  if (!usage.hits.length) lines.push('No usage references found.');
  for (const hit of usage.hits) {
    lines.push(`- ${code(`${hit.file}:${hit.line}`)} — ${hit.kind} ${code(hit.specifier)}`);
  }

  lines.push('', '### OSV advisories', '');
  if (vulnerabilities.skippedReason) {
    lines.push(`Check skipped: ${text(vulnerabilities.skippedReason)}`);
  } else if (!vulnerabilities.vulnerabilities.length) {
    lines.push('No known OSV vulnerabilities.');
  }
  for (const advisory of vulnerabilities.vulnerabilities) {
    const { id, url, affectedVersions } = advisory;
    const link = url && /^https?:\/\//i.test(url) && URL.canParse(url)
      ? new URL(url).href.replaceAll('(', '%28').replaceAll(')', '%29')
      : `https://osv.dev/vulnerability/${encodeURIComponent(id)}`;
    const affected = versions.length > 1 && affectedVersions?.length
      ? ` (v${affectedVersions.map(text).join(', v')})`
      : '';
    const severity = advisory.severity ? ` **${text(advisory.severity)}**` : '';
    const summary = advisory.summary ? ` — ${text(advisory.summary)}` : '';
    lines.push(`- [${text(id)}](${link})${affected}${severity}${summary}`);
  }

  if (alternative) {
    const node = alternative.minNodeVersion ? ` (Node ${alternative.minNodeVersion}+)` : '';
    lines.push('', '### Suggested alternative', '');
    lines.push(`**${alternative.alternative}**${node} — ${alternative.note}`);
  }
  return lines.join('\n');
}
