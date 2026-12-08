# Contributing to loadout-os

Thank you for contributing to `@mcptoolshop/loadout-os`!

## Development Setup

1. Clone the repository and install dependencies using the committed lockfile (Node >= 20 required):

   ```bash
   npm ci
   ```

2. Run the verification suite (ordered workspace build, TypeScript strict typecheck, unit tests, and `fast-check` property-based fuzz tests):

   ```bash
   npm run build
   npm run typecheck
   npm test
   ```

   Or run the combined verification gate:

   ```bash
   npm run verify
   ```

   > Note: `packages/kernel` must build before `packages/memories` and `packages/rules` because downstream workspaces import the built `dist/` outputs. Always use the root scripts rather than `--workspaces`.

3. Verify dependencies and architecture boundaries:

   ```bash
   npm audit --audit-level=moderate
   npm audit --audit-level=moderate --prefix site
   npx --yes @dogfood-lab/atlas@1.28.0 check
   ```

## Pull Request Guidelines

- Keep changes focused and ensure `npm run verify` passes with zero TypeScript errors and zero failing or skipped tests.
- Add or update unit and property-based fuzz tests under `packages/*/src/tests/` for any new or modified parser, validator, or routing behavior.
- Ensure public hygiene checks (`packages/cli/src/tests/public-hygiene.test.ts`) pass with zero personal names, local home paths, or secrets.
- If you add, remove, or reorganize modules across repository boundaries, update `atlas/boundaries.yaml` if needed and regenerate `atlas/` via `npx --yes @dogfood-lab/atlas@1.28.0 map`.
- Do not open security vulnerability reports as public issues; see [SECURITY.md](SECURITY.md) for private reporting.
