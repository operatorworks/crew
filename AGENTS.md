# Agent instructions

## Run before pushing (local-first CI)

CI minutes are a budget. Run checks locally, and push only when they pass. Heavy runs belong on the Spark (`ssh spark`), not the shared box.

- Fast gate, mirrors the always-on CI checks: `npm ci --ignore-scripts && npm run check`.
- Touching a qualification area? Also run the matching script from `package.json` (the workflow under `.github/workflows/` lists the exact commands). Examples: `npm run test:trusted`, `npm run test:proxy`, `npm run test:recovery`, `npm run test:rollover`, `npm run test:api`, `npm run test:provider-managed` (Docker and the pinned Temporal CLI).
- Apple code needs Xcode 26.2 or later on a Mac: `scripts/verify-apple macos`. Do not use CI as the first run.

## CI triggers

- Workflows run on pull requests, and on pushes to `main`. Plain branch pushes do not start CI, so open a draft PR when you want CI on a branch.
- A new push to a PR cancels that PR's in-flight run.
