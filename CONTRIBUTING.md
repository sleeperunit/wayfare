# Contributing to Wayfare

Thank you for contributing to Wayfare.

## Engineering Standards

### Python Backend (`backend/`)
- Target CPython 3.13/3.14 with `uv` (`pyproject.toml` + `uv.lock`).
- Enforce layer boundaries: `transport` -> `domain` (pure, zero I/O) -> `infrastructure`.
- Complexity cap: cyclomatic/cognitive complexity <= 8 per function (`ruff` `C901`), max nesting depth 2, functions <= 40 lines, files <= 400 lines.
- Strict naming: avoid 1-character names (except `_`) and vague abbreviations (`res`, `val`, `obj`, `tmp`, `dt`, `tx`, `pts`, `data`, `info`, `item`, `ret`, `err`, `ctx`).
- Zero emojis in code, logs, docs, or commits.
- Run all backend checks before opening a PR:
  ```bash
  cd backend
  uv run ruff check src tests
  uv run ruff format --check src tests
  uv run mypy --strict src tests
  uv audit
  uv run pytest -v --tb=short
  ```

### Frontend PWA (`frontend/`)
- Follow accessible native semantics (`<dialog>`, `[popover]`, `:user-invalid`, `prefers-reduced-motion`, 44px touch targets on coarse pointers, `safe-area-inset-*`).
- Run checks before opening a PR:
  ```bash
  cd frontend
  npm run typecheck
  npm run test -- --run
  npm run build
  npx playwright test
  ```

### City Packs (`packs/`)
- Validate every new or modified JSON pack against `packs/schema/city_pack.schema.json`.
- Do not include private residential coordinates in sample GPX fixtures.

### Commit Messages
Use Conventional Commits: `<type>(<scope>): <description>` (imperative, lowercase, no trailing period, <= 72 chars), e.g.:
- `feat(domain): add MAD outlier filtering to fare analyzer`
- `fix(sw): drain offline submission outbox on sync event`
