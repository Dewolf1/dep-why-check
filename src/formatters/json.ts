import type { PackageReport } from '../types.js';

/**
 * Format one report or an ordered list of reports as pretty-printed JSON.
 */
export function formatJson(report: PackageReport | PackageReport[]): string {
  return JSON.stringify(report, null, 2);
}

