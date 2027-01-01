# depwhy

Explain why any package is in your JavaScript or TypeScript project's dependency tree, in plain English.

> Requires **Node.js 20+** · Licensed under **MIT**

## Why `depwhy`?

When a security scanner, bundle audit, or `node_modules` check flags a package you don't recognize, `depwhy` answers the practical questions in one screen:

- **Where did it come from?** Shortest dependency chain(s) back to your root app, including duplicate hoisted/nested versions, `npm:` aliases, and `peerDependencies`.
- **How much space does it take?** On-disk `node_modules` size per instance and total.
- **Do you actually use it?** Scans source files (`.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, `.cts`) and the `<script>` blocks of `.vue`/`.svelte` single-file components, `package.json` scripts & config keys, `*.config.*`, `.babelrc*`, `.eslintrc*`, `.prettierrc*`, `.stylelintrc*`, `tsconfig*.json` (`extends`, `plugins` and `types`), `.github/workflows/*`, `.husky/*`, `.storybook`/`.vitepress`, and `Dockerfile`.
- **Is it maintained or vulnerable?** Optional npm registry publish dates & deprecation status plus [OSV](https://osv.dev/) vulnerability checks with fixed-version upgrade targets.
- **What happens if I remove it?** Plain-English verdict (`LIKELY SAFE`, `DO NOT REMOVE`, `CAUTION`, or `UNKNOWN`) and blast radius across your direct dependencies.
- **Is there a lighter/native alternative?** Suggests built-in Node/Web APIs (e.g. `fetch()`, `crypto.randomUUID()`, `fs.rm()`, `fs.glob` on Node 22+) or smaller replacements when known.

Supported lockfiles: `package-lock.json` (v2/v3), `pnpm-lock.yaml` (v5/v6/v9), and `yarn.lock` (v1 & Berry).

---

## Quick Start

Run directly with `npx`:

```bash
npx depwhy <package> [package...]
```

Or install globally:

```bash
npm install -g depwhy
depwhy lodash
```

To inspect several packages with one lockfile read and one source scan, list their names together:

```bash
depwhy lodash express ms
depwhy lodash express ms --json
```

Reports follow the order of the arguments.
If any package is missing from the lockfile, `depwhy` still reports all requested packages and exits with code 1.

### Example Output

```text
depwhy ms  v2.0.0, 2.1.3  ·  19.2 KB total
────────────────────────────────────────────────────────
Verdict: CAUTION — ms is pulled in by debug, send; direct alias my-ms can be removed independently.
  • ms is installed both transitively (pulled in by debug, send) and as a direct npm alias (my-ms (alias of ms@2.1.3)), which you can remove independently in package.json.
  • Multiple versions are installed (2.0.0, 2.1.3) due to conflicting version ranges.
  • Affects 1 direct dependency.

Dependency Chain
  (node_modules/ms · 6.1 KB) express-app@1.0.0 -> express@4.22.3 -> debug@2.6.9 -> ms@2.0.0 [prod]
  Required by: debug
  (node_modules/my-ms · 6.6 KB) express-app@1.0.0 -> my-ms (alias of ms@2.1.3) [prod]
  Required by: express-app (via my-ms)
  (node_modules/send/node_modules/ms · 6.6 KB) express-app@1.0.0 -> express@4.22.3 -> send@0.19.2 -> ms@2.1.3 [prod]
  Required by: send

Source Usage
  ✓ Not imported in source code, scripts, or config (scanned 1 file across 1 directory)

Maintenance & Security
  Installed: v2.0.0 (2017-05-16), v2.1.3 (2020-12-08)  ·  Latest: v2.1.3 (2020-12-08)
  ✓ No known OSV vulnerabilities

What Would Break
  ! Directly depended on by: debug, send.
  ! Root alias in package.json: express-app (via my-ms) (removable independently of transitive dependents).

Checked: lockfile, 1 file, scripts, config, registry/OSV · Not checked: dynamic imports, runtime plugins (--verbose for details)
```

---

## CLI Options

| Option | Description |
| :--- | :--- |
| `--format <terminal\|json\|markdown>` | Choose the output format. Defaults to `terminal`. |
| `--json` | Alias for `--format json`. Outputs a `PackageReport` object for one package or an array of reports for multiple packages |
| `--offline` | Skip npm registry and OSV vulnerability lookups |
| `--color` | Use ANSI colors even when the output is piped or logged (also respects `FORCE_COLOR`; `FORCE_COLOR=0` turns colors off) |
| `--no-color` | Disable ANSI colors in terminal output (also respects `NO_COLOR`) |
| `--verbose` | Show full `Checked / Not checked` breakdown, affected dependency names, and scanned directories |
| `--all-paths` | Show every simple dependency chain to the package, not just the shortest (up to 100 per copy; also in `--json` output as `allChains`) |
| `--fail-on-vuln` | Exit with code 1 if OSV reports any known vulnerabilities, or cannot be checked. Cannot be combined with `--offline` |
| `--fail-on-unused` | Exit with code 1 if a direct dependency verdict is `LIKELY SAFE` |
| `--timeout <ms>` | Network timeout in milliseconds for registry/OSV lookups (default: `2500`) |
| `--cwd <dir>` | Project directory to inspect (defaults to current working directory) |
| `-h, --help` | Show help message |
| `-v, --version` | Show version number |

### Markdown reports

Save a report for a pull request comment or append it to a GitHub Actions job summary.

```bash
depwhy lodash --format markdown > report.md
depwhy express ms --format markdown --all-paths >> "$GITHUB_STEP_SUMMARY"
```

Each package gets a section with installed versions, disk size, removal verdict, dependency chains,
usage references, OSV advisory links, and a suggested alternative when available.
With `--offline`, the report marks the OSV check as skipped.
Use `--json` only on its own or with `--format json` when choosing a format.

---

## Programmatic API

```ts
import { inspectPackage } from 'depwhy';

const report = await inspectPackage('lodash', {
  cwd: process.cwd(),
  offline: false,
});

console.log(report.verdict.safeToRemove, report.verdict.headline);
```

---

## Roadmap

- `package-lock.json` v1 support
- Exclusive transitive size calculation

---

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) and [GOOD_FIRST_ISSUES.md](GOOD_FIRST_ISSUES.md). You can claim any open issue on GitHub by commenting `/assign`.

## License

[MIT](LICENSE)
