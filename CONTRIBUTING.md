# Contributing to `depwhy`

Thanks for contributing!

## Claiming an Issue (`/assign`)

1. Browse open issues—especially those labeled **`good first issue`**, **`bug`**, or **`enhancement`**.
2. Comment **`/assign`** on an unassigned issue to assign it to yourself.
3. If you can no longer work on it, comment **`/unassign`** so others can pick it up.

## Local Development

Requires **Node.js 20+**.

```bash
npm install
npm run typecheck
npm test
npm run build
```

You can test the CLI locally against the included fixtures:

```bash
node dist/cli.js ms --cwd test/fixtures/express-app --offline
```

## Project Layout

- `src/lockfile/` — Lockfile parsers (`package-lock.json` v1/v2/v3)
- `src/analyzers/` — Dependency graph, disk size, source/config usage, alternatives, and registry/OSV lookups
- `src/formatters/` — Plain-English verdict engine, terminal renderer, and JSON output
- `test/` — Vitest unit and fixture integration tests

