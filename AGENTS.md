# AGENTS.md

> Agent-agnostic project instructions for all AI coding tools.
> Claude Code users: see CLAUDE.md for the translation rules, hooks and workflow.

## Project

**Name**: geonicdb-docs
**Description**: The official GeonicDB documentation site, built with VitePress in English (`docs/en/`) and Japanese (`docs/ja/`).
**Owner**: group:geolonia/geonicdb
**License**: MIT

## Commands

```bash
pnpm install          # Install dependencies and the Lefthook Git hooks (lefthook.yml)
pnpm docs:dev         # VitePress dev server with hot reload
pnpm docs:build       # Build the site → docs/.vitepress/dist/ (alias: pnpm build)
pnpm run typecheck    # Type check scripts/ without emit
pnpm run lint         # Biome check (see "Gotchas" for its scope)
pnpm run lint:fix     # Biome check + auto-fix
pnpm run format       # Biome format
pnpm test:unit        # Vitest (includes a full docs build)
pnpm test:e2e         # Playwright; run pnpm docs:build first
```

## Architecture

```text
docs/en/         # English docs, synced from the docs/ directory of geolonia/geonicdb
docs/ja/         # Japanese docs, machine-translated from docs/en/ by yuuhitsu
docs/.vitepress/ # VitePress config and theme
scripts/         # Sync, translation and doc-quality scripts (TypeScript, run with tsx)
scripts/hooks/   # Agent guardrail hooks (tests: tests/unit/guard-hook.test.ts)
tests/unit/      # Vitest
tests/e2e/       # Playwright
glossary.yaml    # Terminology that translations must follow
```

Docs content flows one way: `geolonia/geonicdb` → `docs/en/` → `docs/ja/`. The `sync-and-translate` workflow does this and opens a PR.

## Conventions

### Branches

```text
feat/<description>    # New features
fix/<description>     # Bug fixes
chore/<description>   # Maintenance, deps
docs/<description>    # Documentation only
```

### Commits — Conventional Commits

```text
feat: add new export function
fix: correct edge case in parser
```

### Pull Requests

- Small PRs preferred (< 400 lines diff)
- Each PR links a GitHub Issue (`Closes #N`) when one exists
- All CI checks pass before merge

## Testing

- **Test-first**: Write tests before implementation
- **Tests are specs**: Tests define expected behavior based on requirements — not the current implementation. If a test fails, investigate the implementation first
- **Location**: unit tests for `scripts/foo.ts` go in `tests/unit/foo.test.ts`

## Gotchas

- Do not hand-edit `docs/en/` to change content: it is overwritten by the next sync. Change the source in `geolonia/geonicdb` instead.
- Translations must follow `glossary.yaml`. Terms with `type: brand` stay untranslated.
- Biome does not cover the existing code yet. `biome.json` excludes `scripts/*.ts`, `tests/`, `docs/.vitepress/`, `playwright.config.ts`, `vitest.config.ts` and `tsconfig.json`, which predate Biome. Do not reformat them as part of an unrelated change.

## Security

- This repository is public. Never embed internal infrastructure details (account IDs, internal hostnames, internal URLs).
- Never commit `.env` or secrets
- Style and lint rules are enforced by Biome (`biome.json`). Do not weaken rules to suppress errors — fix the code instead
